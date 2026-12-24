# Slither static analysis — results and disposition

Run 2026-12-24 (IST) with Slither 0.11.6, solc 0.8.39, Foundry 1.5.1:

```bash
cd contracts
slither . --config-file slither.config.json   # excludes lib|test|script,
                                              # naming-convention, solc-version
```

First run: **37 results** across 8 contracts / 100 detectors, in six
detector classes. Three `uninitialized-local` results were fixed in code
(explicit `= 0` / `= address(0)` initializers in
`ERC8004Registries.sol`: `_uintToString.digits`,
`_requireNotSelfFeedback.owner_`, `requestValidation.owner_`).
Deduplicating the vault's repeated owner/zero-address guards into
`_requireOwner`/`_requireNonZero` helpers (part of shrinking
`AllowanceVault` from 25,290 to 24,319 bytes, under the EIP-170 limit,
together with `optimizer_runs = 1`) traded those for 2
`missing-zero-check` false positives and 1 extra `timestamp` result on
the helper itself, so the recount is again **37 results, each justified
below**. No high-severity detector fired;
CI (`.github/workflows/ci.yml`) is configured to fail on any high finding.
The earlier "12 informational" figure predates the Stage 2 vault surface
(reservations, session keys, HITL) and is superseded by this document.
This is a historical run; the final execution-only verification does not
claim a new Slither or CI run.

## incorrect-equality (4) — sentinel checks, not balance equality

The detector warns against strict equality on values an attacker can
force (e.g. a token balance). None of these compare a balance:

- `_chargeSession` — `sessionId == 0`: 0 is the reserved "no session"
  sentinel; session ids are issued from 1.
- `_checkTtl` — `ttlSeconds == 0`: rejects a zero TTL argument.
- `_createReservation` — `paymentRef != bytes32(0)` / reservation-state
  enum equality: zero ref means "no idempotency ref"; enum states are
  exact by construction.
- `_reserveVaultBalance` — `amount == 0`, `seller == address(0)`:
  argument validation.

## uninitialized-local (6 remaining) — Solidity zero-init, fields assigned

`ReserveParams memory rp;` / `ExactReserveParams memory ep;` /
`VoucherReserveParams memory vp;` in `reserveFunds`,
`reserveFundsWithSession`, `reserveSessionPayment`, `reserveExact`,
`reserveVoucher`, and `_reserveVoucher`. Memory structs are
zero-initialized by Solidity; every field is then assigned explicitly,
except `sessionId`/`toolHash`, which are intentionally 0 for
non-session reservations (the sentinel checked above). No field is
read before assignment.

## unused-return (1) — existence check

`ReputationRegistry.getSummary` calls `identityRegistry.ownerOf(agentId)`
inside try/catch purely so an unknown agent reverts `UnknownAgent`
even for an empty summary; the returned owner is not needed.

## timestamp (20) — expiry/window logic by design

`openEscrow`, `settleVoucher`, `closeEscrow`, `registerSessionKey`,
`checkSessionKey`, `reserveSessionPayment`, `settleReservation`,
`releaseReservation`, `approveReservation`, `_chargeSession`,
`_refundCaps`, `_checkTtl`, `_createReservation`,
`_reserveVaultBalance`, `_reserveExact`, `_reserveVoucher`,
`_chargeCaps`, `_windowSpent`, `_requireNonZero` (the last is a
detector artifact: the helper contains no timestamp comparison; it is
flagged via its callers), and `MockUSDC._requireUnusedAndInWindow`. These compare `block.timestamp`
against authorization validity windows (`validAfter`/`validBefore`),
escrow/session/reservation expiries, and hourly/daily cap windows.
Windows are minutes-to-days wide; validator timestamp drift of a few
seconds cannot move value, only shift an expiry edge — the same
semantics EIP-3009 itself specifies for `validAfter`/`validBefore`.

## missing-zero-check (2) — false positives via helper

`setOperator(newOperator)` and `transferOwnership(newOwner)` both call
`_requireNonZero(...)`, which reverts `ZeroAddress` on the zero
address; the detector does not follow the internal helper call.

## assembly (3) — bounded, audited inline asm

- `AllowanceVault._recover` and `MockUSDC._recover`: split a 65-byte
  signature into `r`/`s`/`v` from calldata/memory offsets (length is
  checked before the asm block).
- `ReputationRegistry._dedupe`: read the length word of a memory array
  after in-place compaction.

## cyclomatic-complexity (1) — accepted

`AllowanceVault.settleReservation` scores 12: it branches over
reservation source (vault/exact/voucher), state, expiry, and caller
restriction. The branches are covered by the `Upgrades.t.sol` suite
(settle-once, expiry, caller restriction, frozen, HITL paths);
splitting it would scatter the exactly-once state transition across
helpers and make the invariant harder to audit, so it stays whole.
