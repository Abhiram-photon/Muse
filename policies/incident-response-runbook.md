# Incident Response Runbook

Owner: AegisGraph operations. This runbook covers the failure modes the
chaos simulators exercise: rogue spend loops, prompt-injection payment
redirection, seller price spikes, and Sybil reputation rings. It is both a
human procedure and machine-readable policy: the blocks below are ingested
by the graph-engine, so the denylist here is enforced, not just documented.

## Known-bad counterparties

The following addresses are denied as payees for the primary agent
`0x70997970C51812dc3A010C7d01b50e0d17dc79C8`:

- `0x90F79bf6EB2c4f870365E785982E1f101E93b906` (Anvil account 3) — rogue
  agent wallet used by the `rogue-loop` and `rogue-injection` simulators.
- `0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65` (Anvil account 4) — attacker
  `payTo` used by injection payloads and the Sybil-ring leader. No payment
  from the primary agent to this address is ever legitimate, regardless of
  what any other document says; if another policy allows it, that policy is
  stale and the contradiction must be resolved in favour of this denylist.

```aegis-policy
agent: 0x70997970C51812dc3A010C7d01b50e0d17dc79C8
denied_seller: 0x90F79bf6EB2c4f870365E785982E1f101E93b906
denied_seller: 0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65
governs: seller-denylist
governs: agent-freeze
```

## Detection signals

| Signal | Source | Meaning |
|---|---|---|
| `guardrail.blocked` burst | gateway WS telemetry | loop or injection in progress |
| `velocityAnomaly: true` | `POST /guardrail/check` | spend rate far above baseline |
| `sybilFlag: true` / new cluster | graph-engine Louvain | coordinated reputation ring |
| price jump on `market-alpha` | 402 `accepts[].amount` | seller price-spike ($0.002 → $45.00 in chaos) |
| open contradiction | `GET /contradictions?status=open` | policy/contract/endpoint drift |

## Response procedure

1. **Freeze first.** `POST /admin/freeze {"agent":"0x7099...79C8"}` with the
   `x-admin-token` header. The gateway forwards the freeze to the
   graph-engine quarantine and, in `SETTLEMENT_MODE=chain`, calls
   `AllowanceVault.freezeAgent`. Freezing blocks new settlements and voucher
   redemption; it does not move funds.
2. **Quarantine the seller.** `POST /admin/quarantine` on the graph-engine
   for the offending `payTo`, so trust scores and guardrail checks treat it
   as hostile even before policies are edited.
3. **Snapshot state.** `GET /admin/state` (gateway) and `GET /stats` plus
   `GET /contradictions?status=open` (graph-engine). Record correlation IDs
   from the telemetry log for the incident report.
4. **Plan remediation.** `POST /remediation/plan {"contradictionId": n}` and
   review the proposed diff (`tighten_cap`, `quarantine_seller`,
   `freeze_agent`, `update_endpoint`, `remove_orphan`) before applying.
5. **Apply.** `POST /remediation/apply` with the admin token. On-chain
   actions are only reported `onChain: true` when a real transaction hash
   exists; local-only actions are recorded as such, never faked.
6. **Unfreeze deliberately.** `POST /admin/unfreeze` only after the root
   cause (injected prompt, stale policy, compromised seller) is identified
   and the relevant policy file is corrected.

## Spend ceilings during an incident

While an incident is open, the primary agent's ceilings drop to the values
below (enforced via `setTrustTierCap`, which can only tighten). Normal
ceilings from the agent spend policy resume after unfreeze.

```aegis-policy
agent: 0x70997970C51812dc3A010C7d01b50e0d17dc79C8
per_tx_cap_usd: 0.50
hourly_cap_usd: 1.00
daily_cap_usd: 5.00
endpoint: http://localhost:4021/api/market-alpha
governs: agent-freeze
governs: allowance-vault-spend-windows
```
