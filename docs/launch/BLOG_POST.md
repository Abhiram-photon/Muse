# Title options

1. Your Agent Has a Wallet. Who Checks Its Payments?
2. x402 Settles Payments. It Does Not Decide Whether to Pay.
3. Building a Guardrail Firewall for Autonomous Agent Payments

Subtitle: x402 v2 settlement, ERC-8004 identity, and a knowledge graph that
tightens on-chain caps when policy and contract state drift apart.

## The concrete problem

x402 v2 gives an API a clean way to charge per request. The server answers
`402 Payment Required` with a Base64 `PAYMENT-REQUIRED` header describing the
scheme, network, amount, asset, and `payTo` address. The client retries with
`PAYMENT-SIGNATURE`. A facilitator verifies and settles, and the server
returns `PAYMENT-RESPONSE`. That handshake is well specified, and it solves
exactly one problem: moving money for a single request.

It does not solve the problem that appears the moment the payer is an
autonomous agent. An agent reads untrusted text, calls tools, retries on
failure, and loops. Give that agent a funded wallet and four failure modes
show up immediately, all of which we reproduced as simulators in
`gateway/src/simulators.ts`:

- **Infinite-loop drain.** A buggy retry loop hammers a paid endpoint.
  Each call is individually valid and correctly signed. The wallet empties
  at machine speed while every signature verifies.
- **Prompt-injection `payTo` hijacking.** Poisoned API output tells the
  agent to pay an attacker address instead of the seller. The payment is
  well-formed; the destination is wrong.
- **Price-spike trap.** A seller quotes $0.002, then mutates the
  `PAYMENT-REQUIRED` amount to $45.00 on the retry. An agent that does not
  pin the quoted price pays the new one.
- **ERC-8004 Sybil reputation rings.** Six colluding wallets register
  agent identities, cross-submit inflated feedback to the
  `ReputationRegistry`, and wash-trade micropayments. Any trust score that
  reads raw feedback counts will rank the ring as reputable.

ERC-8004 supplies identity, reputation, and validation registries, but a
registry entry is not a spending decision. Between "this payment verifies"
and "this payment should happen" sits a gap: Is the price the quoted price?
Is this the ten-thousandth call this hour? Does the seller's reputation come
from independent agents or from itself? AegisGraph answers those questions
before money moves.

## Architecture walkthrough

**On-chain: `AllowanceVault` and the ERC-8004 registries**
(`contracts/src/AllowanceVault.sol`, `contracts/src/ERC8004Registries.sol`,
Solidity 0.8.39, Foundry). The vault holds agent funds and enforces
per-transaction, hourly, and daily caps, seller allow/deny lists, and a
human kill switch (`freezeAgent` / `unfreezeAgent`). It settles x402 `exact`
payments through EIP-3009 `transferWithAuthorization` against a mock USDC
with 6 decimals, and supports `upto` batch settlement: the agent deposits
into escrow once, signs sequential cumulative vouchers off-chain, and the
seller settles the accumulated delta in one transaction. The identity
registry is an ERC-721 minting incremental `agentId`s linked to off-chain
agent-card URIs; reputation feedback reverts when the submitter is the agent
owner or an approved operator, so the cheapest self-dealing path is closed
in the contract rather than in a dashboard. Crucially, the vault stores
owner-set cap ceilings that off-chain systems may only tighten, never raise.

[EMBED: Diagram 1 from README.md — end-to-end system topology]

**Gateway: x402 v2 facilitator, MCP server, guardrail firewall**
(`gateway/src/`, TypeScript and Express, port 4021). It serves three paid
APIs (`/api/market-alpha`, `/api/contract-audit`, `/api/deep-scrape`),
exposes them as MCP tools, and implements `/supported`, `/verify`, and
`/settle` for `exact` and `upto` on `eip155:31337`. Before any
`PAYMENT-SIGNATURE` is forwarded, a pre-flight check asks the graph engine
for trust scores, Sybil flags, velocity anomalies, and unresolved policy
contradictions, failing closed if it is unreachable. Spend accounting is
serialized per agent: 100 concurrent requests against a tight hourly cap
settle exactly 10 and block 90 with `HOURLY_CAP_EXCEEDED`.

[EMBED: Diagram 2 from README.md — x402 v2 handshake and guardrail flow]

**Graph engine: self-healing knowledge graph**
(`graph-engine/app/`, Python 3.12, FastAPI, SQLite, port 8000). It ingests
Markdown policies, vault state, ERC-8004 cards and reputation events, and
the x402 payment stream into a typed graph in SQLite (WAL, FTS5).
Personalized PageRank anchored to human-verified seeds produces trust
scores; a from-scratch Louvain flags insular, dense, low-trust clusters as
Sybil rings; Dijkstra measures distance to denied sellers. A contradiction
detector cross-checks policy against contract state — seeded demo data has
a policy capping spend at $0.50 while the vault allows $1.00 — and
remediation can apply the fix on-chain. The React/D3 dashboard (5173)
renders on Canvas with the force simulation in a Web Worker.

[EMBED: Diagram 3 from README.md — self-healing contradiction loop]

## Under the hood

**1. `upto` voucher settlement is monotonic or it reverts**
(`contracts/src/AllowanceVault.sol`, `settleVoucher`):

```solidity
        if (esc.closed) revert EscrowAlreadyClosed(escrowId);
        if (esc.pendingReservationId != 0) {
            revert EscrowReservationPending(escrowId, esc.pendingReservationId);
        }
        if (block.timestamp >= esc.validBefore) revert EscrowExpired(escrowId, esc.validBefore);
        if (validBefore > esc.validBefore || block.timestamp >= validBefore) {
            revert InvalidValidBefore(validBefore);
        }
        if (sequence != esc.lastSequence + 1) revert InvalidSequence(esc.lastSequence + 1, sequence);
        if (cumulativeAmount <= esc.settledAmount) {
            revert CumulativeNotIncreasing(esc.settledAmount, cumulativeAmount);
        }
        if (cumulativeAmount > esc.maxAmount) revert CumulativeExceedsMax(cumulativeAmount, esc.maxAmount);
```

Vouchers carry a cumulative amount, not a per-call amount, and settlement
pays only the delta. Sequence must advance by exactly one and the cumulative
total must strictly increase and stay under the escrow maximum. That makes
replay a no-op at best: resubmitting an old voucher reverts on sequence,
skipping ahead reverts, and over-claiming reverts. Front-running is harmless
by construction because funds can only go to the escrow's seller. The
`pendingReservationId` check is a Stage 2 addition: while a verify-to-settle
fund lock is held against this escrow, direct settlement cannot race it.

**2. One verified member does not shield a Sybil ring**
(`graph-engine/app/algorithms.py`, cluster scoring):

```python
        conductance = (cut[cid] / vol) if vol > 0 else 1.0
        possible = size * (size - 1) / 2
        density = (internal_edges[cid] / possible) if possible > 0 else 0.0
        avg_trust = sum(trust[i] for i in mem) / size if size else 0.0
        verified_count = sum(1 for i in mem if node_ids[i] in verified_ids)
        has_verified = verified_count > 0
        # A single verified member does not shield a large insular ring:
        # the exemption only holds when verified members are a meaningful
        # fraction (>=20%) of the cluster, or trust is not low.
        shielded = has_verified and (verified_count / size >= 0.2
                                     or avg_trust >= 0.2)
        sybil = (size >= 3 and not shielded and conductance <= 0.25
                 and density >= 0.25 and avg_trust < 0.35)
```

The naive rule "a cluster containing a verified agent is legitimate" is an
invitation: park one verified identity in the ring and the cluster is
exempt. The audit caught that (SEC-10); the fix requires verified members
to be at least 20% of the cluster, or average trust to be non-trivial.
Conductance at or below 0.25 means the ring mostly talks to itself. In the
stress seed, injected rings flag at conductance 0.035–0.037 and mean trust
0.007–0.009, so thresholds have margin on synthetic data. They are still
heuristics, which the audit says plainly.

**3. Spend caps are charged at reservation time, inside a per-agent queue**
(`gateway/src/guardrail.ts`, `SpendAccountant.reserve`):

```typescript
      this.prune(s, now);
      if (s.frozen) return { ok: false, reasons: ["AGENT_FROZEN"] };
      // Velocity circuit breaker: >limit paid calls/min trips a cooldown.
      if (now < s.cooldownUntil) return { ok: false, reasons: ["VELOCITY_CIRCUIT_BREAKER"] };
      if (s.attempts.length >= this.cfg.velocityLimitPerMin) {
        s.cooldownUntil = now + this.cfg.velocityCooldownMs;
        return { ok: false, reasons: ["VELOCITY_CIRCUIT_BREAKER"] };
      }
      s.attempts.push(now);
      const reasons: string[] = [];
      if (amountAtomic > this.cfg.perTxCapAtomic) reasons.push("PER_TX_CAP_EXCEEDED");
      if (this.windowSum(s, now, HOUR) + amountAtomic > this.cfg.hourlyCapAtomic)
        reasons.push("HOURLY_CAP_EXCEEDED");
      if (this.windowSum(s, now, DAY) + amountAtomic > this.cfg.dailyCapAtomic)
        reasons.push("DAILY_CAP_EXCEEDED");
      if (reasons.length) return { ok: false, reasons };
      const id = `rsv-${++this.seq}`;
      s.entries.push({ ts: now, amount: amountAtomic, state: "reserved", id });
      return { ok: true, reservation: { id, agent: getAddress(agent), amountAtomic } };
    });
  }
```

The check-then-charge sequence runs inside a serialized per-agent queue, and
the reservation counts against the windows immediately, before settlement.
That ordering is the whole point: if caps were charged at settle time, 100
concurrent requests could each observe the same headroom and all pass. The
velocity breaker lives in the same critical section, so a loop drain trips
the cooldown deterministically instead of racing it. Stage 2 extended the
same idea across the verify/settle boundary: `/verify` now locks funds in
the vault and gateway ledger, `/settle` consumes the lock exactly once, and
idempotency keys make client retries replay the stored response instead of
charging twice.

## War stories: benchmarks and security hardening

The stress seed builds 1,005 nodes, roughly 9,650 edges, and 5,000 events
with 4 injected Sybil rings, then fires guardrail checks at concurrency 10,
50, and 100. The first runs were bad in an instructive way. Client-observed
p95 latency at concurrency 50–100 was roughly 5–15 seconds. Profiling showed
`cached_adjacency` consuming about 25 seconds of a 25-second profile: every
concurrent check that arrived before the first adjacency build finished
rebuilt the full 9,650-edge adjacency itself — a textbook cache stampede.
Building the adjacency eagerly during recompute, with double-checked locking
on the lazy path, dropped p95 at concurrency 100 from about 10,012 ms to
973 ms and raised throughput from roughly 68 to 285 checks per second.
Three more fixes mattered: guardrail checks stopped writing to SQLite
synchronously (in-memory velocity, events flushed every 50 ms),
loop-detection BFS got a 2,000-visited cap, and unexhausted SELECT cursors
that had pinned WAL snapshots — the WAL reached 41 MB and checkpoints
stalled writers — were replaced with auto-closing cursors.

Latest measured numbers, on a shared 1.5-core VM with the load client on the
same box: p50 19.4 ms and p95 70.0 ms at concurrency 10, throughput
411.6 checks per second. Server-side mean was 0.096 ms per check across
3,000 checks. At concurrency 50 and 100, client-observed p95 was 491.8 ms and
935.5 ms respectively — queueing on a saturated box, not service time. We
report that as unverified for the 100-concurrent sub-100 ms target rather
than rounding it into a claim. Full methodology is in
[`docs/BENCHMARKS.md`](../BENCHMARKS.md).

The security audit (`docs/SECURITY_AUDIT.md`, 29 findings) found worse
things than slow queries. The critical one, SEC-01: the graph engine's
ingest endpoints were unauthenticated, so anyone could POST an agent-card
event with `humanVerified: true`, forge reputation summaries, and poison
the trust graph the guardrail depends on. The firewall was only as honest
as its inputs, and its inputs were open. SEC-03: the vault let an agent
edit its own seller allow/deny lists, so a rogue agent could undo an
operator quarantine on-chain. SEC-02: escrow creation was unauthenticated,
letting anyone lock any agent's vault balance into escrows for arbitrary
sellers. All three are fixed with regression tests — admin-token auth and
path confinement on ingest, owner/operator-only seller lists, and an agent
EIP-712 `OpenEscrow` signature with a single-use nonce. Slither reported 12
informational results and no high, medium, or low findings; it also found
none of the authorization bugs above, which is worth remembering the next
time a clean static-analysis run feels like assurance.

## What I'd change next

Three limitations are documented rather than hidden. First, gateway state —
locks, idempotency records, session keys, the human-approval queue — is
in-memory per instance. A restart loses the approval queue, and horizontal
scaling needs a shared store; the vault mirrors locks on-chain in chain
mode, but the queue does not. Second, exact-scheme reservations are an
accounting lock on the agent wallet, not a hard lock, because EIP-3009 binds
`payTo` to the seller; an agent that moves its wallet funds away starves
settlement, which fails closed but is weaker than the vault-balance locks.
Third, the Sybil thresholds are heuristics with known evasion paths: a ring
that buys enough honest edges to push conductance above 0.25, splits below
size 3, or earns real seed-anchored trust will not flag. Caps and low-trust
blocking bound the damage, but the detector is a speed bump with good
telemetry, not a proof.

The stack boots locally with `make up` (Docker Compose: Anvil on 8545,
graph engine on 8000, gateway on 4021, dashboard on 5173) or `make dev`
without Docker, with no API keys and no mainnet funds. Local execution-only
verification on 2026-12-24: contracts 70/70 (temporary Forge 1.7.1/solc
0.8.39), gateway Vitest 85/85, graph-engine pytest 79/79, dashboard Vitest
55/55 (289 total). GitHub Actions run `51662574153` passed on commit
`6343826`, including Foundry v1.11.0 formatting/build/tests + Slither,
Docker/Compose live smoke, and the live implicit-session chain smoke. A
non-Docker live stack and browser/nginx checks also passed; the fitted
1,092-node browser benchmark measured 60.00 FPS with no browser errors.

Repo: [REPO_URL]
Demo: [DEMO_URL] (3-minute script in `docs/DEMO_SCRIPT.md`)
