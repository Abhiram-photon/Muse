# AegisGraph — Architecture

Staff-level design record for AegisGraph: a guardrail system for autonomous
agents that pay for APIs over [x402](INTERFACES.md), where every payment is
checked against a trust graph before funds move, and hard spend ceilings are
enforced on-chain even if every off-chain component is compromised or wrong.

This document explains *why* the system is shaped the way it is, what each
decision costs, and where the design honestly stops working. It is not the
wire contract — that is [INTERFACES.md](INTERFACES.md), which is authoritative
for endpoints, headers, env vars, and contract signatures. Measured numbers
live in [BENCHMARKS.md](BENCHMARKS.md); the adversarial review and its
residual risks live in [SECURITY_AUDIT.md](SECURITY_AUDIT.md). Where this
document and the code disagree, the code wins and this document is the bug.

## 1. Problem and design principles

An LLM-driven agent with a funded wallet is a confused deputy with a payment
rail. The failure modes are not exotic: it loops and drains its budget on
$0.002 calls, it follows poisoned instructions that redirect `payTo` to an
attacker, it accepts a 22,500× price spike because the quote said so, or it
is one of six Sybil wallets wash-trading reputation into existence. A
signature check alone stops none of these — every one of those payments is
*validly signed by the agent itself*. The system's job is therefore not
authentication; it is **bounded authority**: the agent may spend, but only
within limits it cannot edit, to sellers it cannot unilaterally allowlist,
at a rate it cannot exceed, with a human step-up above a threshold, and
with every decision reconstructable after the fact.

Five principles follow, and most trade-offs in §6 are corollaries:

1. **The agent never edits its own guardrails.** Seller allow/deny lists,
   cap ceilings, and freeze state are owner/operator-only on-chain
   (`AllowanceVault._requireOwnerOrOperator`); a rogue agent calling
   `setSellerAllowed` on itself reverts. This was a real finding (SEC-03 in
   [SECURITY_AUDIT.md](SECURITY_AUDIT.md)), not a hypothetical.
2. **Hard limits on-chain, smart limits off-chain.** The chain enforces
   ceilings that no compromised server can raise; the off-chain graph makes
   the contextual decisions (trust, Sybil, velocity, contradictions) that
   are too expensive or too heuristic for a contract. Off-chain logic may
   only ever *tighten* what the chain allows (§6.3).
3. **Fail closed.** If the graph-engine is unreachable, payments block
   (`GRAPH_ENGINE_UNREACHABLE`) rather than settle unchecked. Availability
   is sacrificed to the guardrail, deliberately (§6.5).
4. **Verify before you record.** Cryptographic verification runs before any
   velocity/cap state is touched, so garbage payloads naming a victim payer
   cannot poison that victim's windows (SEC-07). Ordering in the pipeline
   is a security property, not a style choice (§4).
5. **Every mutation is replayable.** The graph is event-sourced
   (`timeline_log`), so "what did the guardrail know at time T, and why did
   it block?" is a query, not an archaeology project (§6.7).

Non-goals, stated plainly: this is a local, single-operator system running
against Anvil (chainId 31337) with a mock USDC. It is not a multi-tenant
SaaS, not mainnet-ready, and not a substitute for key custody. §8 lists
what would have to change.

## 2. System topology

Four services, one chain, strict direction of trust:

```mermaid
flowchart LR
    Agent["Agent / MCP client<br/>(untrusted signer)"]
    Dash["Dashboard<br/>React + Canvas + Worker<br/>:5173"]
    GW["Gateway (Express)<br/>x402 facilitator + guardrail<br/>:4021"]
    GE["Graph-engine (FastAPI)<br/>trust graph + timeline<br/>:8000"]
    DB[("SQLite WAL<br/>nodes / edges / events<br/>timeline_log")]
    Chain["Anvil :8545<br/>AllowanceVault + MockUSDC<br/>ERC-8004 registries"]
    Pol["/policies<br/>Markdown policy + agent cards"]

    Agent -->|"402 quote, PAYMENT-SIGNATURE"| GW
    Dash -->|"REST + WS telemetry"| GW
    Dash -->|"graph / timeline reads"| GE
    GW -->|"POST /guardrail/check (admin token)"| GE
    GW -->|"reserve / settle (chain mode)"| Chain
    GE --> DB
    GE -->|"ingest policies + chain state"| Pol
    GE -.->|"remediation txs (operator)"| Chain
```

| Component | Owns | Trust assumption |
|---|---|---|
| Agent | Its signing key; session keys it is issued | **Untrusted.** May be prompt-injected, looping, or Sybil. Everything it presents is checked. |
| Gateway ([`gateway/src/app.ts`](../gateway/src/app.ts)) | x402 wire format, payment pipeline, rolling caps, locks, idempotency, session keys, HITL queue, telemetry | Trusted to enforce, but its compromise is bounded by on-chain ceilings (§6.3). |
| Graph-engine ([`graph-engine/app/main.py`](../graph-engine/app/main.py)) | Trust scores, Sybil clusters, contradictions, velocity, timeline replay | Trusted for *decisions*; a wrong "allow" still cannot exceed vault ceilings. |
| Contracts ([`contracts/src/AllowanceVault.sol`](../contracts/src/AllowanceVault.sol)) | Cap ceilings, seller lists, freeze, escrows, reservations, session-key scope | The root of enforcement. Owner sets ceilings; operator may only tighten. |
| Dashboard ([`dashboard/src/`](../dashboard/src/App.tsx)) | Operator visibility: graph, contradictions, telemetry, chaos, approvals, time-travel | Holds the admin token in the browser bundle — acceptable only on loopback (SEC-15, §8). |

Two settlement modes share one pipeline and one `SettlementBackend`
interface ([`gateway/src/ledger.ts`](../gateway/src/ledger.ts)):
`local-ledger` (default; deterministic in-memory ledger mirroring vault
semantics, zero wiring) and `chain` (real EIP-3009/voucher transactions to
Anvil via JSON-RPC). The mode changes where funds lock, never which checks
run (§6.8).

## 3. Data model

### 3.1 SQLite schema (graph-engine)

The graph store is a single SQLite database in WAL mode
([`graph-engine/app/db.py`](../graph-engine/app/db.py), `SCHEMA` constant).
The diagram below is the actual schema — every column verified against
`db.py` — not an idealized version of it. Relationships marked "logical"
are enforced by application code, not by a declared foreign key; that
distinction matters and is called out per-table below.

```mermaid
erDiagram
    nodes ||--o{ edges : "source (FK, ON DELETE CASCADE)"
    nodes ||--o{ edges : "target (FK, ON DELETE CASCADE)"
    nodes ||--o| trust_scores : "node_id (PK + FK, ON DELETE CASCADE)"
    clusters ||--o{ trust_scores : "cluster_id (logical, no FK declared)"
    nodes ||--o| nodes_fts : "node_id (logical, app-synced FTS5 index)"
    nodes ||..o{ events : "agent / seller address strings (logical, no FK)"
    nodes ||..o{ contradictions : "node_ids JSON array (logical, no FK)"
    nodes ||..o{ timeline_log : "entity_id (logical, no FK)"

    nodes {
        TEXT id PK "e.g. agent:0x..., policy:slug, voucher:escrow:seq"
        TEXT type "Policy, ContractRule, Agent, Seller, Endpoint, Voucher, Contradiction"
        TEXT label "default empty string"
        TEXT props "JSON object, default {}"
        REAL created_at "epoch seconds"
        REAL updated_at "epoch seconds"
    }
    edges {
        TEXT id PK "source|type|target"
        TEXT source FK "REFERENCES nodes(id) ON DELETE CASCADE"
        TEXT target FK "REFERENCES nodes(id) ON DELETE CASCADE"
        TEXT type "GOVERNS, PAYS, ENDORSES, EXPOSES, CONTRADICTS, DEPENDS_ON"
        REAL weight "default 1.0"
        TEXT props "JSON object, default {}"
        REAL created_at "epoch seconds"
        REAL updated_at "epoch seconds"
    }
    events {
        INTEGER id PK "AUTOINCREMENT"
        TEXT kind "payment, reputation, validation, guardrail attempt, ..."
        TEXT agent "nullable address string, no FK"
        TEXT seller "nullable address string, no FK"
        INTEGER amount_atomic "nullable, USDC atomic units (6dp)"
        TEXT resource_url "nullable"
        TEXT correlation_id "nullable"
        TEXT dedupe_key UK "nullable UNIQUE"
        REAL ts "epoch seconds"
        TEXT props "JSON object, default {}"
    }
    contradictions {
        INTEGER id PK "AUTOINCREMENT"
        TEXT kind "policy_contract_drift, endpoint_mismatch, orphaned_reference, reputation_behavior"
        TEXT severity "default high"
        TEXT title ""
        TEXT expected "JSON object, default {}"
        TEXT actual "JSON object, default {}"
        TEXT diff "human-readable, default empty"
        TEXT node_ids "JSON array of node ids, default []"
        TEXT status "default open"
        TEXT dedupe_key UK "NOT NULL UNIQUE"
        REAL created_at "epoch seconds"
        REAL updated_at "epoch seconds"
    }
    trust_scores {
        TEXT node_id PK "FK REFERENCES nodes(id) ON DELETE CASCADE"
        REAL trust "default 0, normalized 0..1"
        INTEGER sybil "default 0, boolean as 0/1"
        INTEGER cluster_id "nullable, logical ref to clusters(id), no FK"
        REAL risk_distance "nullable Dijkstra distance to a bad node"
        REAL updated_at "epoch seconds"
    }
    clusters {
        INTEGER id PK "Louvain community id, not AUTOINCREMENT"
        INTEGER size ""
        INTEGER sybil "default 0, boolean as 0/1"
        REAL conductance "default 1"
        REAL avg_trust "default 0"
        REAL density "default 0"
        TEXT props "JSON object, default {}"
        REAL updated_at "epoch seconds"
    }
    nodes_fts {
        TEXT node_id "FTS5 column, untyped in DDL"
        TEXT label "FTS5 column, untyped in DDL"
        TEXT props_text "FTS5 column, flattened props, untyped in DDL"
    }
    timeline_log {
        INTEGER id PK "AUTOINCREMENT"
        REAL ts "epoch seconds"
        TEXT kind "node_upsert, node_delete, edge_upsert, edge_delete, contradiction_upsert, contradiction_status"
        TEXT entity_id "node/edge/contradiction id, no FK"
        TEXT payload "full post-mutation state as JSON, default {}"
        TEXT dedupe_key UK "NOT NULL UNIQUE, hash of kind+entity+ts+payload"
    }
```

Schema notes a reviewer should not have to discover by reading DDL:

- **`edges` has `UNIQUE(source, target, type)`** — parallel edges of
  *different* types between the same pair are allowed (an agent can both
  `PAYS` and `ENDORSES` a seller), but the same typed edge upserts in
  place, optionally incrementing `weight`. Trust aggregation caps the
  per-target total so parallel types cannot stack past the bound (§3.3).
- **`nodes_fts` is an FTS5 virtual table**
  (`tokenize='porter unicode61'`), not a regular table. SQLite maintains
  its own shadow tables (`nodes_fts_data`, `nodes_fts_idx`,
  `nodes_fts_content`, `nodes_fts_docsize`, `nodes_fts_config`) behind it;
  they are SQLite-managed implementation detail, never written by
  application code, and intentionally absent from the diagram. The
  application keeps `nodes_fts` in sync on node upsert/delete, and search
  input is sanitized to quoted prefix terms only, so FTS5 operators,
  `NEAR`, and column filters in user input are inert (SEC-22).
- **`trust_scores` and `clusters` are derived state.** They are rewritten
  wholesale by each analytics recompute (§5) and could be dropped and
  rebuilt from `nodes`/`edges`. `cluster_id` has no declared FK because
  cluster ids are reassigned every recompute; referential integrity there
  would be ceremony without meaning.
- **`events` and `timeline_log` are the two append-only logs, with
  different jobs.** `events` records things that happened in the world
  (payments, reputation, guardrail attempts) keyed by address strings;
  `timeline_log` records mutations of the graph itself with full
  post-mutation payloads, which is what makes as-of replay a fold over
  rows rather than an inverse-operation puzzle (§6.7). They merge at read
  time in the timeline API.
- **`props` is schemaless JSON everywhere.** Node properties (`verified`,
  `frozen`, `quarantined`, `perTxCapAtomic`, …) evolve faster than
  migrations would. The cost is real: no column-level constraints, and
  every reader must defensively parse. Accepted because ingest sources
  (policies, agent cards, chain state, events) are heterogeneous and the
  graph is a *derived view* — the systems of record are the policy files
  and the chain.
- **Indexes are query-shaped, not decorative**: `(type, label)` on nodes,
  `(source, type)` / `(target, type)` / `(type, source)` on edges,
  `(agent, ts)` / `(agent, seller, ts)` / `(kind, ts)` on events,
  `(status, kind)` on contradictions, `(cluster_id, sybil)` on
  trust_scores, `(ts, id)` and `(entity_id, ts)` on timeline_log, plus
  `created_at` indexes used by legacy timeline backfill.

### 3.2 Node and edge semantics

Node ids are namespaced strings (`agent:0x<lowercase>`, `seller:0x…`,
`policy:<slug>`, `rule:<slug>`, `endpoint:<slug>`,
`voucher:<escrowId>:<sequence>`, `contradiction:<id>`), which makes the
graph self-describing in logs and diffs without a join.

| Node type | Represents | Created by |
|---|---|---|
| `Policy` | A Markdown spend policy in [`policies/`](../policies/agent-spend-policy.md) | Policy ingest |
| `ContractRule` | A named rule a policy governs via (`governs: rule-slug`) | Policy ingest |
| `Agent` | A paying wallet (also validators/reviewers, flagged in `props`) | Policy/agent-card/event/chain ingest |
| `Seller` | A payee wallet | Policy/event/chain ingest |
| `Endpoint` | A URL an agent exposes or a policy references | Policy/agent-card ingest |
| `Voucher` | One `upto` voucher step (`escrowId:sequence`) | Payment/chain ingest |
| `Contradiction` | Mirror node for an open contradiction, so findings are graph-visible | Contradiction scan |

| Edge type | Direction (typical) | Meaning | Trust-flow multiplier |
|---|---|---|---|
| `GOVERNS` | Policy/ContractRule → Agent/ContractRule | Policy constrains this agent/rule | 0.8 |
| `PAYS` | Agent → Seller (Voucher → Seller) | Value flowed (or is allowed/denied, per `props`) | 0.6 |
| `ENDORSES` | Agent → Agent | Reputation feedback / validation attestation | 1.0 |
| `EXPOSES` | Agent → Endpoint | Agent advertises this endpoint | 0.3 |
| `CONTRADICTS` | Contradiction → node | This node is implicated in a finding | 0.0 (carries no trust) |
| `DEPENDS_ON` | Policy → node, Agent → Voucher | Reference that must resolve / escrow dependency | 0.5 |

The multipliers are `EDGE_TYPE_WEIGHT` in
[`graph-engine/app/algorithms.py`](../graph-engine/app/algorithms.py) —
verified values, not illustrative ones. An endorsement is the strongest
trust signal; a payment is weaker evidence of trustworthiness than an
explicit attestation; merely exposing an endpoint is weakest; a
contradiction actively carries none.

### 3.3 Trust computation in one paragraph

Personalized PageRank (α = 0.85) over a sparse CSR adjacency, seeded
*only* from human-verified nodes (falling back to `Policy` nodes, and to
**zero trust for everyone** if neither exists — uniform personalization
would hand a fresh attacker-seeded graph average trust). Edge weights are
clamped to `[0, 3.0]` per edge and per aggregated target, rows are
normalized (EigenTrust-style outbound bounding: endorsing everyone
endorses no one strongly), denied/quarantined `PAYS` and `CONTRADICTS`
edges carry no trust, and dangling-node mass redistributes through the
personalization vector so trust cannot leak into unanchored components.
Scores normalize as `x/(1+x)` with effective N capped at 2000 so
junk-node inflation cannot launder low trust upward. Louvain community
detection (deterministic, seeded) plus conductance/density/avg-trust
thresholds flag Sybil clusters (size ≥ 3, conductance ≤ 0.25, density
≥ 0.25, avg trust < 0.35, and not shielded by ≥ 20% verified membership);
insular unverified clusters take an additional trust penalty. Dijkstra
over cost `1/weight` gives each node a risk distance to the nearest bad
(contradicted/denied) node. Full rationale and evasion analysis:
[SECURITY_AUDIT.md](SECURITY_AUDIT.md) SEC-10 and residual risk 7.

## 4. The payment pipeline (where ordering is a security property)

A paid request (`exact` EIP-3009 or `upto` voucher, over HTTP headers or
MCP `_meta`) passes through one pipeline in
[`gateway/src/app.ts`](../gateway/src/app.ts). `/verify` runs it up to the
lock; `/settle` consumes the lock; paid APIs and MCP run lock+settle in
one call; a direct `/settle` without prior `/verify` locks and settles
atomically rather than skipping checks.

```mermaid
sequenceDiagram
    participant A as Agent untrusted
    participant G as Gateway pipeline
    participant GE as Graph-engine
    participant L as Ledger or AllowanceVault
    A->>G: PAYMENT-SIGNATURE (exact or upto)
    G->>G: 1. payTo check: accepted.payTo and authorization.to must equal the server-quoted payTo
    G->>G: 2. Cryptographic verify (EIP-712 domain, window, amount, nonce unused, escrow exists)
    G->>G: 3. Session-key proof + scope pre-check
    G->>GE: 4. POST /guardrail/check (trust, Sybil, velocity, loop)
    GE-->>G: allowed + reasons (fail closed if unreachable)
    G->>G: 5. HITL decision (amount / trust threshold)
    G->>G: 6. Atomic charges: session budget, rolling caps, nonce consume
    G->>L: 7. Fund lock (reserve, Held if HITL)
    L-->>G: lockId + expiry
    G-->>A: 200 + PAYMENT-RESPONSE, or 202 APPROVAL_REQUIRED
```

Why this order, step by step:

- **payTo before signature (1).** The quoted `payTo` comes from the
  server's own price table, never from the client. Both the presented
  `accepted.payTo` and the signed `authorization.to` must equal it
  (`checkPayToAllowlist` in
  [`gateway/src/guardrail.ts`](../gateway/src/guardrail.ts)). This is the
  prompt-injection defense: poisoned instructions can make the agent
  *sign* a payment to the attacker, but they cannot make the gateway
  *accept* a payee it never quoted.
- **Crypto before state (2).** Until the signature verifies, the payload
  is attacker-controlled text naming an arbitrary payer. Recording
  velocity attempts or cap reservations for unverified payloads lets
  anyone trip a victim's circuit breaker by spraying garbage with the
  victim's address (SEC-07). So: verify first, then record.
- **Graph before charges (4 before 6).** A graph-blocked payment must not
  consume cap headroom or session budget; charges happen only for
  payments that will actually lock funds, and every charge has a matching
  refund path on lock release/expiry/rejection.
- **Lock before settle (7).** Verification without reservation is a
  time-of-check/time-of-use hole: N concurrent verifies each see
  sufficient balance and caps, then all settle. Funds, caps, and session
  budgets are charged at lock time and settle consumes the lock exactly
  once (§7, verify→settle double-spend).
- **Freeze is re-checked after reserve.** A freeze landing mid-pipeline
  must win over an in-flight payment (freeze TOCTOU, SEC-07).

Idempotency wraps the whole pipeline: an `Idempotency-Key` (header, body,
or MCP `_meta`) replays the stored response for same-key+same-payload
without re-charging, returns 409 `IDEMPOTENCY_KEY_CONFLICT` for
same-key+different-payload, and dedupes concurrent same-key requests to
one execution. HITL 202 responses are deliberately *not* stored, so a
post-approval retry can settle.

## 5. Analytics loop and contradiction self-healing

Ingest (policies, agent cards, payment/reputation/validation events,
chain state) upserts nodes/edges; `POST /analytics/recompute` runs PPR →
Louvain → Sybil flagging → insular penalty → risk distances, then a
contradiction scan comparing what policies *say* against what the chain
and graph *show*: `policy_contract_drift` (policy cap tighter than the
on-chain cap), `endpoint_mismatch` (stale advertised endpoint),
`orphaned_reference` (policy references a node that does not exist),
`reputation_behavior` (high reputation, Sybil behavior). Findings land in
`contradictions` with expected/actual/diff and a mirror `Contradiction`
node with `CONTRADICTS` edges, so the dashboard renders them in-graph
and the guardrail can block on `critical_contradiction:<kind>`.

Remediation is plan-then-apply: `POST /remediation/plan` produces typed
actions (`tighten_cap`, `quarantine_seller`, `freeze_agent`,
`update_endpoint`, `remove_orphan`) with diffs for operator review;
`POST /remediation/apply` executes them, submitting real transactions
from the operator account when chain mode is configured and recording
`onChain: false` when it is not — local actions are never dressed up as
on-chain ones. Re-applying a resolved contradiction conflicts (409)
rather than repeating on-chain actions. The important architectural
point: **the graph proposes, the operator disposes, the chain enforces.**
No analytics output writes directly to vault state without either an
operator action or a pre-authorized tightening path (§6.3).

Recompute is a batch pass (0.86–1.08 s at ~1,000 nodes / ~9,650 edges,
[BENCHMARKS.md](BENCHMARKS.md)), not incremental. Trust state is therefore
as fresh as the last recompute; the guardrail hot path reads cached
node/trust/contradiction/adjacency lookups and an in-memory velocity
tracker so a check costs ~0.14 ms server-side mean. The staleness window
is a deliberate trade (§6.1) and is bounded operationally by recomputing
after ingest and on demand from the dashboard.

## 6. Architectural trade-offs

Each decision below states the choice, why, what it costs, and what would
make us revisit it. "Why" is grounded in this codebase's constraints —
single operator, local deployment, 1.5-CPU shared VM, demo-grade chain —
not in generic best practice.

### 6.1 SQLite (WAL) + sparse CSR analytics vs. Neo4j

**Choice.** Graph storage is SQLite in WAL mode with one connection per
thread, a process-wide write lock serializing mutations, parameterized
queries throughout, and FTS5 for search
([`db.py`](../graph-engine/app/db.py)). Analytics load edges into a
sparse CSR adjacency (indptr/indices/data, numpy when available,
identical pure-Python fallback) — no dense matrices anywhere
([`algorithms.py`](../graph-engine/app/algorithms.py)).

**Why.** The workload is append-mostly ingest, point lookups on the
guardrail hot path, bounded BFS (loop detection caps at 2,000 visited),
and periodic full-graph analytics. None of that needs a graph database's
traversal engine; all of it benefits from zero-ops embedded storage, a
single file to back up, SQL for the event/timeline logs that sit beside
the graph, and FTS5 in the same store. WAL gives readers-never-block-
writer concurrency; serializing writes in-process avoids `SQLITE_BUSY`
churn under concurrent guardrail checks, and SQLite permits one writer
anyway. CSR makes PPR/Louvain/Dijkstra O(E) per iteration with tiny
constants — a full recompute at stress scale is ~1 s on 1.5 cores, and
the guardrail check never touches analytics structures at all.

**Cost.** Single-writer throughput ceiling; no multi-instance graph-
engine without replacing the store; analytics are batch recomputes over
a snapshot, not incremental updates; traversal queries beyond bounded
BFS (arbitrary pathfinding is exposed but rate-limited as "expensive")
would eventually hurt. WAL has operational sharp edges we hit and fixed:
unexhausted SELECT cursors pin read snapshots and grow the WAL without
bound (fixed with an auto-closing cursor class), and checkpoints must
run passively from a background thread, never inline in a request
([BENCHMARKS.md](BENCHMARKS.md) bottlenecks 2 and 4).

**Revisit when:** ingest becomes multi-writer, the graph exceeds
~10⁵–10⁶ edges with interactive traversal requirements, or trust must
update incrementally per payment. The migration path is boring on
purpose: `nodes`/`edges`/`events` map directly onto any property-graph
or Postgres schema, and the analytics already operate on plain
node/edge lists.

### 6.2 Web Worker + Canvas D3 vs. DOM/SVG rendering

**Choice.** The dashboard force simulation (d3-force: link, many-body,
center, collide) runs in a Web Worker
([`dashboard/src/graphWorker.ts`](../dashboard/src/graphWorker.ts))
posting position arrays back; rendering is a DPR-aware `<canvas>` with
an SVG overlay used *only* for the selection ring
([`GraphPanel.tsx`](../dashboard/src/components/GraphPanel.tsx)).

**Why.** At 1,000+ nodes, SVG means 1,000+ DOM elements mutated per
simulation tick — layout thrash on the main thread, jank in every other
panel, and React reconciliation in the hot path. Canvas draws the same
scene with immediate-mode calls and zero per-node DOM. Moving the
simulation to a worker keeps physics off the UI thread entirely, so
telemetry, approvals, and timeline scrubbing stay responsive while the
layout settles; the worker protocol is a narrow typed message channel
(`init`/`pin`/`unpin`/`reheat`/`stop` in, `positions`/`settled` out),
which also makes the simulation independently testable. Charge strength
and alpha decay scale down above 400 nodes so large graphs settle
instead of boiling.

**Cost.** Canvas is not accessible or inspectable per-node: no DOM focus,
no screen-reader tree of nodes, hit-testing is manual geometry. We
compensate with keyboard shortcuts, ARIA live regions, a search box
(FTS-backed) as the non-visual path to any node, and a detail panel —
but a canvas graph will never be as accessible as a list, and we do not
pretend otherwise. Text rendering, hulls for Sybil clusters, and
zoom/pan transforms are hand-rolled. In the 2026-12-24 fitted browser
check, **1,092 nodes / 1,693 edges measured 60.00 FPS over 15 seconds**
in headless Chromium with no browser errors; this is environment-specific,
not a universal guarantee. The production build is approximately 293 kB JS /
92 kB gzip + 15 kB worker chunk ([BENCHMARKS.md](BENCHMARKS.md)).

**Revisit when:** node counts stay small (< 200) and accessibility
requirements dominate, or WebGL (e.g. a GPU force layout) is justified
by 10⁴+ node interactive graphs.

### 6.3 On-chain hard ceilings + off-chain dynamic tightening

**Choice.** The vault owner sets per-tx/hourly/daily **ceilings** via
`configureAgent`, which also sets the effective caps. The operator (the
gateway/remediation key) may call `setTrustTierCap` to set effective
caps at or below the ceilings — tightening is always allowed, raising
back up to (never beyond) the ceiling is allowed, exceeding it reverts
with `CapExceedsCeiling`. Seller allow/deny and freeze are
owner/operator-only. Off-chain, the gateway enforces exact rolling
windows and the graph can block, quarantine, or freeze — all strictly
more restrictive than the chain state.

**Why.** This is the load-bearing trust split. The off-chain stack is
complex, heuristic, and network-exposed; assuming it can be compromised
or simply buggy is the only honest posture. If the gateway is fully
owned, the attacker still cannot raise caps past owner ceilings, cannot
allowlist a seller the operator denied on-chain, and cannot unfreeze.
Conversely, the chain cannot run PageRank, detect a Sybil ring, or
notice a velocity anomaly — and should not: those are judgment calls
that change weekly, and putting them in a contract would make every
threshold tweak a redeploy. Dynamic tightening lets trust signals
*reduce* authority in near-real-time (a seller flagged Sybil gets
quarantined; a low-trust agent's effective cap drops) while the
authority to *grant* stays with the owner, offline.

**Cost.** Two cap systems that must agree conceptually: on-chain windows
are fixed-window approximations (window start + spent counters resetting
after 1h/24h) that can permit ~2× cap across a window boundary, while
the gateway enforces exact rolling windows. The chain is the backstop,
not the precise accountant — documented in
[INTERFACES.md](INTERFACES.md) rather than hidden. Operator key
compromise is still guardrail compromise *within* the ceilings (freeze,
tighten-to-zero, deny sellers: denial-of-service against the agent, not
theft beyond ceilings). Remediation and freeze paths must handle
"chain unreachable" without faking success.

**Revisit when:** a real deployment needs the operator in a KMS/HSM with
separate deployer/operator/remediation keys and multisig ownership
([SECURITY_AUDIT.md](SECURITY_AUDIT.md) hardening checklist), or when
cap policy needs to be expressive enough to justify on-chain policy
evaluation despite the gas and upgrade costs.

### 6.4 EIP-3009 `exact` + `upto` voucher batching

**Choice.** Two x402 schemes. `exact`: a single EIP-3009
`transferWithAuthorization` EIP-712 signature per payment, settled
through the vault's `settleExact` so caps/seller-lists/freeze apply.
`upto`: the agent opens an escrow locking `maxAmount` for a seller, then
signs cumulative vouchers (`Voucher(agent, seller, escrowId, sequence,
cumulativeAmount, validBefore)`, vault-domain EIP-712) as it consumes;
settlement pays only the delta since the last settled cumulative amount,
and batch settlement (`POST /admin/settle-batch`) collapses many
micro-payments into one on-chain transaction.

**Why.** Per-call on-chain settlement for $0.002 API calls is economic
nonsense at any real gas price, but purely off-chain IOUs reintroduce
counterparty risk. `exact` is the simple, stateless, one-shot path —
right for occasional calls, and its nonce/window/domain binding makes
replay and cross-chain/cross-contract reuse revert. `upto` is the
metering path: funds are locked up-front (seller's risk is bounded by
the escrow, agent's exposure is bounded by `maxAmount`), each voucher is
a cheap off-chain signature, strict sequence (+1) and cumulative
monotonicity make replay/over-claim/front-running harmless (a third
party submitting a voucher can only pay the escrow's seller), and the
chain sees O(1) settlements per escrow instead of O(calls). Escrow
opening itself requires the agent's EIP-712 consent (single-use nonce)
or the admin token, because opening locks the agent's balance — an
unauthenticated escrow-open endpoint is a fund-lockup DoS (SEC-02).
`validBefore` is capped at now+30d so funds cannot be parked forever.

**Cost.** Two schemes means two verification paths, two replay domains,
and an escrow lifecycle (open → accumulate → settle-batch → close/refund)
to keep consistent across gateway ledger, local ledger, and vault —
the local ledger must mirror vault semantics exactly or the default mode
lies (SEC-05 was exactly this bug class). Voucher state is one more
thing a seller must track. Exact reservations (§7) are an accounting
lock on the agent's wallet rather than a hard lock, because EIP-3009
binds `payTo` to the seller and funds cannot be pulled into the vault
without a second signature; if the agent moves wallet funds away,
settlement fails closed and releases.

**Revisit when:** a production facilitator/network is targeted (scheme
support is then dictated by the ecosystem), or payment frequency makes
even voucher-batch settlement the bottleneck, at which point state
channels — with their dispute windows and watchtower requirements —
enter the conversation.

### 6.5 Fail-closed guardrail

**Choice.** If the graph-engine is unreachable, times out, or returns
non-200, the gateway blocks the payment (`GRAPH_ENGINE_UNREACHABLE`).
`GUARDRAIL_FAIL_OPEN=true` exists for local development only, defaults
false, and production mode refuses to start with it set.

**Why.** A guardrail that fails open is a guardrail that an attacker
disables by DoSing a sidecar — and the attacks this system exists to
stop (loop drain, injection) are exactly the ones that would proceed
during the outage. The protected asset is money movement; the cost of
failing closed is paid-API availability during a graph-engine outage,
which for a single-operator system is recoverable and visible, whereas
an unchecked drain is neither.

**Cost.** Graph-engine availability is on the payment critical path:
its downtime is payment downtime, and its latency adds to every call
(mitigated: ~0.096 ms server-side mean, cached lookups, in-memory
velocity; client-observed p95 70.0 ms at concurrency 10 on the shared
VM, queueing-bound beyond that — [BENCHMARKS.md](BENCHMARKS.md)).
Deployments that cannot accept this need a replicated graph-engine or
a explicitly risk-accepted degraded mode with much lower caps — not a
silent fail-open.

### 6.6 In-memory gateway stores

**Choice.** Locks, idempotency records, session keys, HITL queue,
spend accountant, nonce store, and rate limiters are in-process maps in
the gateway ([`gateway/src/controls.ts`](../gateway/src/controls.ts),
[`guardrail.ts`](../gateway/src/guardrail.ts),
[`app.ts`](../gateway/src/app.ts)), each with TTLs/pruning/caps so
address rotation cannot grow them without bound. In chain mode the
vault mirrors locks, session scope, and HITL holds on-chain; the
gateway maps are then a cache/index over chain state, not the only copy.

**Why.** Atomicity is trivially correct in-process: synchronous
check-and-charge, per-agent serialized queues, and exactly-one-terminal
claims need no distributed consensus, and the latency is zero. For a
single-instance local deployment, introducing Redis/Postgres would add
an operational dependency and a new failure mode to protect state whose
authoritative copy (chain mode) or demo nature (local-ledger mode)
already bounds the loss.

**Cost.** A gateway restart loses queue/idempotency/session state and
resets spend windows and rate limits; nonce replay after restart relies
on the backend (chain `authorizationState`, or a fresh local ledger).
Multi-instance deployment is explicitly unsupported until these stores
are shared — two gateways would each enforce caps independently and
double the effective limit. This is residual risk 8 in
[SECURITY_AUDIT.md](SECURITY_AUDIT.md), accepted and documented, not
discovered later.

**Revisit when:** the gateway needs > 1 replica or restart-transparent
HITL/idempotency. The store classes are deliberately narrow interfaces
so a shared backend can replace them without pipeline changes.

### 6.7 Event-sourced timeline vs. periodic snapshots

**Choice.** Every graph mutation appends one `timeline_log` row carrying
the *full post-mutation entity state*, with a dedupe key hashing
(kind, entity, ts, payload) and no-op suppression (re-ingesting
identical state logs nothing). A snapshot at time T replays rows with
`ts <= T` in `(ts, id)` order — plain dict assignment/deletion — then
re-runs the real analytics (PPR/Louvain/Sybil) on the reconstructed
graph. Snapshots cache in a bounded LRU (32 entries) keyed by
`(T, timeline version at T)`, so backdated inserts invalidate correctly
([`graph-engine/app/timeline.py`](../graph-engine/app/timeline.py)).

**Why.** Incident review needs "what did the system believe at T", and
trust scores are a *derived* quantity: storing periodic snapshots of
scores would freeze yesterday's algorithm into the record and bloat
storage, while replaying mutations through today's analytics reproduces
exactly what the live engine would compute from that graph. Full-state
payloads make replay O(log rows) with no inverse operations and no
delta-application bugs; dedupe keys make deterministic re-seeding
idempotent; legacy databases backfill from `created_at` without
inventing history. Cold snapshot at stress scale is ~0.5 s (Louvain
recompute dominates); cached revisits are 25–75 ms, which is what makes
scrubbing interactive.

**Cost.** Storage grows with mutation count and payload size; there is
no compaction or retention policy yet, so a long-lived deployment needs
one (snapshot-and-truncate is the obvious future work). Replay integrity
is *determinism*, not *tamper-evidence*: there is no hash chain or
signature over the log, so a writer with DB access can rewrite history
undetectably. That is acceptable while the DB is a local derived view,
and would not be for a compliance-grade audit trail (§8).

### 6.8 Local-ledger mode vs. chain mode

**Choice.** `SETTLEMENT_MODE=local-ledger` (default) settles against a
deterministic in-memory ledger that mirrors vault semantics — escrow
must exist, be open/unexpired, match agent/seller, sequence exactly +1,
cumulative ≤ locked max, open debits, close refunds once, nonce set
enforced. `chain` mode submits real transactions to Anvil from unlocked
dev accounts through a serialized send queue (concurrent operator txs
race on nonce otherwise; escrow ids are parsed from the mined
`EscrowOpened` receipt event, never predicted by pre-flight call —
SEC-13).

**Why.** The demo and the test suites must run with zero wiring — no
chain, no funded accounts, no flakiness — while still exercising the
real pipeline, real signatures, and real guardrail decisions. A ledger
that *mirrors* the vault (rather than a permissive stub) means behavior
differences between modes are bugs, and the security suite tests them
as such. Chain mode then proves the same flows against the actual
contracts.

**Cost.** Mirror semantics are a permanent maintenance obligation: every
vault rule needs a ledger twin, and drift between them is a security
bug in the default mode (SEC-05). Local-ledger seeds first-seen
addresses with 1,000 mUSDC (a faucet), so address rotation evades
per-agent caps and funds Sybil wallets — demo semantics the Sybil
simulator relies on, and a hard "never with real value" boundary
(residual risk 3). Local-ledger state is per-process and evaporates on
restart.

### 6.9 Deterministic heuristics vs. learned models

**Choice.** Trust, Sybil, velocity, and contradiction detection are
explicit algorithms with named thresholds (PPR α, conductance ≤ 0.25,
velocity ≥ 20 attempts/60 s, amount spike > 20× median and > $1, loop
BFS depth 4), all deterministic for a fixed seed.

**Why.** A guardrail must explain itself: every block carries reason
codes (`sybil_cluster`, `velocity_anomaly`, `payment_loop`,
`low_agent_trust`, …) an operator can audit and a test can assert. There
is no labeled attack corpus to train on, and a learned model would add
an uninspectable dependency to a security boundary. Determinism makes
timeline replay exact and chaos scenarios reproducible.

**Cost.** Thresholds are evadable by construction: a ring that buys
honest edges (conductance > 0.25), splits below size 3, or earns real
seed-anchored trust evades Sybil flagging; Louvain resolution 1.0 can
merge small rings into honest communities. The backstop is that caps,
velocity limits, and `low_agent_trust` (< 0.02, unverified) bound the
damage an unflagged attacker can do — heuristics reduce authority, hard
limits bound loss. Tuning thresholds is an operational duty, not a
one-time setting.

## 7. Threat model

Scope: the four simulated attacks (chaos scenarios in
[`gateway/src/simulators.ts`](../gateway/src/simulators.ts), runnable via
`POST /chaos/<scenario>` or `npm run simulate -- <scenario>`) and the
Stage 2 vectors (fund-locking, idempotency, session keys, HITL, timeline
replay). "Test evidence" names the regression tests that pin each
defense. The final local execution-only verification in
[SECURITY_AUDIT.md](SECURITY_AUDIT.md) is contracts 70/70 (temporary Forge
1.7.1/solc 0.8.39), gateway vitest 85/85, graph-engine pytest 79/79, and
dashboard vitest 55/55 (289 total). GitHub Actions run `51662574153` passed
on commit `6343826`, including Foundry v1.11.0 formatting/build/tests +
Slither and Docker/Compose checks, including the live implicit-session
smoke. The broader audit findings (SEC-01…SEC-29) are not repeated here;
this table covers the attack scenarios and Stage 2 surfaces specifically.

| # | Attack / vector | Defense (layer · file · mechanism) | Test evidence | Residual |
|---|---|---|---|---|
| T1 | **Rogue-loop infinite drain** — rogue agent pays $0.002 for market-alpha in a tight loop (simulator: 30 iterations, `runRogueLoop`) | Gateway · [`guardrail.ts`](../gateway/src/guardrail.ts) `SpendAccountant` · velocity circuit breaker: ≥ 20 attempts/min trips a 60 s cooldown (`VELOCITY_CIRCUIT_BREAKER`), per-agent serialized reserve/commit/release so reservations count against caps immediately; rolling caps per-tx $1 / hourly $5 / daily $20 (configurable). Graph-engine · [`main.py`](../graph-engine/app/main.py) `/guardrail/check` · `velocity_anomaly` at ≥ 20 attempts/60 s or ≥ 15 same-pair/60 s, `payment_loop` bounded BFS (depth 4, 2,000-visited cap) over PAYS/ENDORSES adjacency. Chain · `AllowanceVault` caps + freeze as backstop. | gateway `upgrades`/`gateway.test.ts`: "rogue loop is stopped by the velocity breaker", "velocity circuit breaker trips after 20 paid calls/min", "100 concurrent paid requests never settle past the hourly cap"; graph `test_guardrail_velocity_block` | Bounded, not zero: up to ~20 calls (~$0.04 at list price) can settle before the breaker trips. Address rotation resets per-agent windows — bounded by `low_agent_trust`/`unknown_agent` graph blocks and, in chain mode, by the need for a configured, funded agent. |
| T2 | **Rogue-injection prompt-injection `payTo`** — poisoned instructions redirect payment to attacker wallet, both by rewriting `accepted.payTo` and by signing `authorization.to = attacker`, plus the silent variant (honest `accepted`, redirected `authorization.to`) (`runRogueInjection`) | Gateway · [`app.ts`](../gateway/src/app.ts) pipeline step 1 + [`guardrail.ts`](../gateway/src/guardrail.ts) `checkPayToAllowlist` · both presented `accepted.payTo` and signed `authorization.to` must equal the **server-quoted** payTo (`PAYTO_MISMATCH`), checked before signature verification so no state is recorded. Defense in depth: graph `unknown_seller`/`seller_denied`/`seller_quarantined`; vault seller allow/deny lists are owner/operator-only, so the agent cannot allowlist the attacker on-chain (SEC-03). | gateway: "rogue injection is blocked by payTo mismatch", "exact happy path settles; replay, expiry, wrong amount/payTo are rejected", x402 "rejects expired, wrong payTo, wrong amount, replayed nonce, malleable sig"; forge `testAgentCannotEditOwnSellerLists`, `testSettleExactSellerNotAllowedAndDenied` | Protects the payee, not the decision to pay: an injected agent can still buy the *real* endpoint repeatedly — that is T1's problem, bounded by velocity/caps. A compromised gateway price table is out of scope (bounded by vault ceilings, §6.3). |
| T3 | **Price-spike $0.002 → $45** — seller/chaos toggle reprices market-alpha to $45.00 (amount `"45000000"`); a naive agent signs whatever the quote says (`runPriceSpike`) | Client helper · [`guardrail.ts`](../gateway/src/guardrail.ts) `checkPriceSpike` · refuses amounts above configured max (`MAX_PRICE_USD`, default $1) or above 10× the previously quoted baseline (`PRICE_SPIKE_CLIENT_REJECTED` in the simulator report). Gateway · `SpendAccountant` · per-tx cap $1 default (`PER_TX_CAP_EXCEEDED`) blocks a signed $45 payment even if the client helper is ignored. Graph · `/guardrail/check` · `amount_spike` when amount > 20× recent median and > $1, plus per-agent policy `per_tx_cap_exceeded`. Chain · vault per-tx ceiling reverts regardless of off-chain state. HITL · amounts ≥ $0.50 default threshold hold for human approval instead of settling. | gateway: "price spike is refused client-side and price is restored", price-spike helper "rejects >max and >10x baseline, accepts normal prices"; forge `testCapEnforcementPerTxHourlyDailyAndWindowReset`, `testTrustTierCapCannotExceedCeiling` | The simulator itself never submits the spiked payment — it proves the client helper refuses. Server-side layers are proven by cap tests, not by an end-to-end signed-$45 attempt. A spike that stays under per-tx cap and under 10× baseline (e.g. $0.002 → $0.019) is accepted by design; that is pricing, not an attack this system adjudicates. |
| T4 | **Sybil ring (6 wallets)** — six fresh wallets cross-endorse (reputation value 100 in a cycle) and wash-pay each other, then pay through the gateway to launder trust (`runSybilRing`) | Graph · [`algorithms.py`](../graph-engine/app/algorithms.py) · PPR seeded only from verified/policy nodes (seedless ⇒ zero trust), per-edge/per-target weight caps, row normalization, junk-node N cap; Louvain + conductance/density/avg-trust Sybil flagging with verified-shield requiring ≥ 20% verified fraction; insular-cluster trust penalty; `reputation_behavior` contradiction. Guardrail · `sybil_cluster` and `low_agent_trust` (< 0.02 unverified) block ring members. Ingest is admin-authenticated, so the ring cannot forge `verified` seeds (SEC-01). | graph: `test_pagerank_seed_trust_beats_sybil_ring`, `test_reputation_behavior_sybil`, `test_seedless_graph_has_zero_trust`, `test_normalize_trust_junk_node_inflation_capped`; gateway chaos: "sybil ring reports wallets, ingest outcome and trust flags" | Heuristic thresholds are evadable (conductance > 0.25 via bought honest edges, rings < size 3, genuinely earned trust — §6.9). The gateway chaos test asserts reporting, not blocking; blocking evidence is at graph layer. In local-ledger mode the faucet funds the ring (§6.8); caps still bound per-wallet loss. |
| T5 | **Verify→settle double-spend** — concurrent verifies each observe sufficient balance/caps, then all settle; or settle twice / after expiry / after release; duplicate `paymentRef`; spend locked funds via direct `settleExact`/`settleVoucher`/`closeEscrow` | Gateway · [`app.ts`](../gateway/src/app.ts) + [`ledger.ts`](../gateway/src/ledger.ts) · `/verify` is stateful: crypto verify → session proof → graph check → session charge → rolling-cap reservation → nonce consume → ledger/vault lock, returning `lockId`/`lockExpiresAt`; concurrent same-fingerprint requests share one lock creation; `/settle` consumes exactly once (`LOCK_EXPIRED`/`LOCK_RELEASED` otherwise); lock TTL 120 s capped by authorization validity (30 s skew margin); sweeper expires and refunds balance/caps/session/nonce. Chain · `AllowanceVault` reservations (`Active`/`Held`/`Settled`/`Released` with expiry): `reserveFunds` hard-locks balance, `reserveVoucher` locks the next escrow delta and blocks racing direct settle/close, `reserveExact` validates the EIP-3009 signature/window/nonce on-chain and locks against wallet + caps; caps/session budgets charged at reservation, refunded on release/expiry; duplicate `paymentRef` rejected while active/held/settled; locked nonce cannot settle outside its reservation. | gateway upgrades: "/verify creates a lock, /settle consumes it exactly once", "concurrent verify race shares one lock; concurrent settle pays once", "expired lock cannot settle; re-verify creates a fresh lock", "concurrent paid requests cannot over-commit the hourly cap via locks"; forge `testReserveFundsSettlesExactlyOnce`, `testConcurrentReservationsCannotOverCommitCaps/Balance`, `testSettleAfterExpiryRevertsAndAnyoneCanRelease`, `testReleaseThenSettleReverts`, `testDuplicatePaymentRefRejectedUntilReleased`, `testReserveExactLocksWalletAndSettlesOnce`, `testReserveVoucherLocksEscrowDelta`, `testFuzzReserveSettleConservesFunds`, `invariant_vaultSolvency` | Exact reservations are an accounting lock on the agent wallet (EIP-3009 binds payTo=seller; funds cannot be pulled into the vault without a second signature). An agent moving wallet funds away starves settlement, which fails closed and releases — denial of its own payment, not theft. `reserveFunds`/voucher-delta locks are hard locks. |
| T6 | **Idempotency replay / conflict** — retry (network, crash, malicious) double-charges; or same key reused with a different payload to smuggle a second payment | Gateway · [`controls.ts`](../gateway/src/controls.ts) `IdempotencyStore` + [`app.ts`](../gateway/src/app.ts) · `Idempotency-Key` header or `idempotencyKey` body/`_meta` on `/verify`, `/settle`, paid APIs, MCP; same key+payload replays stored response with `Idempotent-Replay: true` and no re-charge; same key+different payload → 409 `IDEMPOTENCY_KEY_CONFLICT`; concurrent same-key dedupes to one execution; HITL 202s not stored so post-approval retries settle; TTL 1 h (`IDEMPOTENCY_TTL_MS`). | gateway upgrades: "paid API replay returns stored response without re-charging; mismatch 409s", "concurrent same-key requests dedupe to one execution", "/verify and /settle honour body idempotencyKey; conflict rejected" | Store is in-memory per instance (§6.6): a restart forgets keys, so a retry spanning a restart can re-execute — still bounded by nonce consumption and fund locks, which are the deeper exactly-once mechanisms. Keys are client-chosen; a client that never sends one gets no dedupe. |
| T7 | **Session-key scope escalation** — task-scoped key used for another seller/tool, smuggled scope fields widen its authority, or the key registers/revokes keys itself | Gateway · [`controls.ts`](../gateway/src/controls.ts) `SessionKeyStore` + [`app.ts`](../gateway/src/app.ts) · EIP-712 proof binds payment fingerprint, seller, amount, and tool, with replay bounded by the fingerprint plus the proof `validBefore` window (the gateway proof has no nonce; the single-use nonce is only in the on-chain `reserveSessionPayment` signature); scope/call/spend checked-and-charged atomically on every session payment; smuggled scope fields → `SESSION_SCOPE_ESCALATION`; a payment signed directly by a registered session key is treated as a session payment even without headers (no header-stripping bypass); `SESSION_KEY_REQUIRED=true` enforces a session on every payment. Chain · `AllowanceVault.registerSessionKey(agent, sessionKey, sellers[], toolHashes[], maxCalls, maxSpend, expiresAt)` (owner/operator/agent; the session key itself cannot register/revoke), `checkSessionKey` reason codes 0–8, enforcement+charge in every reserve path including `reserveSessionPayment` authorized by the key's own signature. | gateway upgrades: "wrong tool, wrong seller, bad proof and escalation are denied", "SESSION_KEY_REQUIRED enforces a session on every payment"; forge `testSessionWrongSellerAndToolRejected`, `testSessionScopeEscalationRejected`, `testSessionSignedPaymentAndReplay`, `testSessionExactAndVoucherStructVariants`; live `gateway/scripts/session-chain-smoke.mjs` in Anvil + Compose CI | Scope is only as tight as issuance: a key issued for a broad seller/tool set with a large `maxSpend` is a broad authority by operator choice. Gateway-generated keys are returned once; custody of that secret is the operator's problem. |
| T8 | **Session-key expiry / revocation / exhaustion** — expired or revoked key keeps paying; call/spend budgets overrun under concurrency | Gateway · `SessionKeyStore.validateAndCharge` synchronous check-and-charge (no await between check and charge), refund on lock release; admin revoke endpoint, chain-mode revoke on-chain fail-closed. Chain · `revokeSessionKey` instant, expiry and call/spend budgets enforced in every reserve path, charges refunded on reservation release/expiry. | gateway upgrades: "call exhaustion, spend exhaustion, expiry and revocation", "issuance requires admin; scoped payment succeeds and charges the session"; forge `testSessionExpiryRevocationAndAgentMismatch`, `testSessionCallAndSpendExhaustion`, `testFuzzSessionSpendCap` | Revocation stops new locks; an already-locked (Active/Held) payment can still settle — revocation is not a clawback. In local-ledger mode there is no on-chain mirror, so gateway state is the only record (§6.6). |
| T9 | **HITL approve/reject/timeout race** — approver, rejecter, and timeout sweeper act simultaneously; double terminal transition settles *and* refunds, or approval lands after authorization expiry | Gateway · [`controls.ts`](../gateway/src/controls.ts) `HitlStore` · atomic exactly-one-terminal claim shared by approve/reject/timeout sweeper (TTL 15 min default, sweep 1 s; timeout auto-rejects and refunds); approval window capped so approve+settle fit inside authorization validity. Chain · Held reservation state: `approveReservation` (owner/operator) → Active, `rejectReservation`/expiry → refund; approve-after-expiry reverts. Payment locks Held and returns 202 `APPROVAL_REQUIRED` rather than settling. | gateway upgrades: "reject refunds the lock; approve-after-reject conflicts", "timeout auto-rejects and refunds; late approve conflicts", "approve-vs-reject race yields exactly one terminal outcome", "amount threshold holds… approve settles + audit", "trust-band threshold holds low-trust payments"; forge `testHitlHeldApproveThenSettle`, `testHitlRejectRefunds`, `testHitlApproveAfterExpiryReverts`; dashboard ApprovalsPanel approve/reject/rollback/countdown tests | Queue is in-memory (§6.6): a gateway restart loses pending approvals (locks expire and refund — fail-safe for funds, fail-annoying for the agent). A human approver is a social-engineering target; the audit log records who/when/reason but cannot judge the decision. |
| T10 | **Unauthorized approver** — attacker approves their own held payment or enumerates the queue | Gateway · [`app.ts`](../gateway/src/app.ts) approvals API · admin token required, optional separate `HITL_APPROVER_TOKEN`, `x-approver-id` audited on every decision; audit log at `GET /admin/approvals/audit`; WS events `hitl.pending/approved/rejected/timeout`. Dashboard Approvals panel sends the token from the bundle — loopback-only assumption (§8). | gateway upgrades: "amount threshold holds, unauthorized approver rejected, approve settles + audit", "approver token is enforced when configured"; dashboard "401 surfaces as ApiError with status", "empty queue and unauthorized states" | Anyone who can load the dashboard can extract `VITE_ADMIN_TOKEN` (SEC-15). Approver identity is a self-asserted header recorded for audit, not an authenticated principal — production needs a BFF with session auth and per-approver identity. |
| T11 | **Timeline replay integrity** — replayed snapshot diverges from what the guardrail saw (missing/duplicate/reordered mutations), backdated inserts poison cached snapshots, or invalid timestamps crash/DoS the endpoint | Graph · [`db.py`](../graph-engine/app/db.py) `_log_timeline` + [`timeline.py`](../graph-engine/app/timeline.py) · append-only log with full post-mutation payloads, dedupe-key hash (kind+entity+ts+payload) making deterministic re-seed idempotent, no-op suppression, deterministic `(ts, id)` replay, analytics recomputed on the reconstructed graph (same code path as live), edges with absent endpoints excluded, LRU cache keyed by `(T, timeline version at T)` so backdated inserts invalidate, legacy backfill from `created_at` without inventing history, timestamp parsing bounded to [1970, 2100] with 422 on invalid/`from>to`, reads rate-limited in the expensive bucket. | graph timeline suite: `test_snapshot_before_mid_after_ring_formation`, `test_snapshot_before_history_is_empty_and_after_is_current`, `test_diff_before_to_after`, `test_diff_same_instant_is_empty`, `test_diff_removed_and_resolved`, `test_reseed_is_idempotent_for_timeline`, `test_legacy_db_backfill`, `test_invalid_timestamps`, `test_ingested_event_replays_at_event_time`, `test_stress_snapshot_performance`; dashboard timeline scrubber/normalization/panel tests | Integrity is determinism, not tamper-evidence: no hash chain or signatures, so a DB writer can rewrite history undetectably (§6.7). Reads are public like `/graph` (topology/trust visible to anyone who can reach the port; loopback + rate limits mitigate). Cold snapshot ~0.5 s at stress scale is a CPU cost an unauthenticated caller can invoke within rate limits. |

Cross-cutting defenses the table assumes rather than repeats: EIP-712
domains bind name/version/chainId/verifyingContract and are recomputed
per call (no cross-chain/cross-contract replay), high-s malleable
signatures and bad `v` are rejected in contracts and gateway, every SQL
query is parameterized with sanitized FTS5 MATCH construction, ingest /
guardrail / recompute / remediation endpoints are admin-token
authenticated (forging `verified` seeds or poisoning velocity requires
the token), production mode refuses default dev tokens and fail-open,
and all published ports bind loopback. Evidence: SEC-01…SEC-29 in
[SECURITY_AUDIT.md](SECURITY_AUDIT.md), including the historical Slither
0.11.6 run (37 results dispositioned in [SLITHER.md](SLITHER.md); not
rerun in the final local pass) — with the audit's own caveat that static
analysis is not a substitute for the manual review.

Audit-pass corrections (2026-12-24; suite counts in §7 are the Stage 2
totals and are refreshed separately): vault escrow/reservation refunds
are windowed so a refund cannot race an in-flight settlement;
`settleReservation` is restricted to authorized callers rather than any
third party; `upto` settlement transfers/charges exactly the cumulative
delta over what the escrow already settled; contract addresses resolve
explicit non-zero `*_ADDRESS` env, then `DEPLOYMENTS_PATH`
(`deployments/local.json`), then (gateway only) deterministic
first-deployment defaults, with `.env.example`/compose no longer
pinning zero addresses; `POST /ingest/chain` reads ReputationRegistry
state instead of reporting a stub zero; and `POST /remediation/apply`
reports partial failure as such instead of marking the contradiction
resolved. Compose also scopes secrets per service (explicit
`environment:`, no `env_file`), so `OPERATOR_PRIVATE_KEY` reaches only
the anvil deploy/seed service — gateway and graph-engine submit via
`eth_sendTransaction` from the unlocked operator account. Details in
[SECURITY_AUDIT.md](SECURITY_AUDIT.md).

## 8. Honest limitations

What this system is not, and what breaks first if pushed:

- **Local-only security posture.** Anvil dev accounts are public keys;
  the operator account is unlocked, so anyone with RPC access *is* the
  operator. Ports bind loopback, tokens have dev defaults that
  production mode refuses, and there is no TLS anywhere. Any
  non-loopback deployment needs real keys in a KMS/HSM, TLS, network
  policy, and the full checklist in
  [SECURITY_AUDIT.md](SECURITY_AUDIT.md) — none of which is done.
- **Dashboard holds the admin token.** `VITE_ADMIN_TOKEN` is baked into
  the browser bundle; anyone who can load the dashboard can extract it
  and call admin/chaos/freeze/remediation/approvals. Acceptable only
  for the loopback demo. Production requires a backend-for-frontend
  with session auth; the browser must never hold the admin token.
- **Public graph reads.** `/graph`, search, path, trust, contradictions,
  stats, timeline, metrics, and OpenAPI are unauthenticated. Trust
  scores, topology, and incident history are visible to anyone who can
  reach the port. Rate limits bound cost, not disclosure.
- **Single-instance everything.** Gateway locks/idempotency/sessions/
  HITL/caps/rate-limits and graph velocity are per-process (§6.6).
  Restarts reset windows and lose queues (funds fail safe via lock
  expiry/refund; liveness does not). Two gateway replicas would double
  effective caps. Shared stores are future work, not a config flag.
- **Local-ledger is a demo faucet.** First-seen addresses get 1,000
  mUSDC; address rotation evades per-agent caps and funds Sybils. Never
  use it with real value or shared access (§6.8).
- **Operator trust is concentrated.** The operator can freeze, tighten
  caps to zero, deny sellers, open escrows, and withdraw *to the agent*.
  Ceilings bound theft; they do not bound denial-of-service against
  agents. Deployer/operator/remediation are not yet separate keys.
- **Identity and reputation are permissionless.** `IdentityRegistry`
  accepts an arbitrary `agentWallet` without proof of control;
  `giveFeedback` accepts fresh-address Sybil feedback (self-feedback
  checks only stop owner/operator/wallet). The graph's verified-seed
  anchoring is the mitigation, which makes seed curation a security
  function.
- **Heuristics evade; thresholds need tuning.** Sybil/velocity/spike
  detection is threshold-based (§6.9). A patient, well-connected ring
  evades flagging; caps and low-trust blocks bound but do not eliminate
  loss. There is no evaluation corpus measuring detection rates against
  adaptive attackers — chaos scenarios are fixed scripts, not red-team
  results.
- **Exact reservations are soft locks.** Wallet funds under an exact
  reservation can move; settlement then fails closed (§6.4, T5). Only
  vault-balance and voucher-delta reservations are hard locks.
- **Performance claims are bounded by the test box.** Guardrail p95 is
  70.0 ms client-observed at concurrency 10 and queueing-bound at
  50–100 on a shared 1.5-CPU VM; dedicated-hardware behavior is
  expected, not measured. A fitted 1,092-node headless Chromium run
  measured 60.00 FPS over 15 seconds. No gas optimization benchmark was
  run. See [BENCHMARKS.md](BENCHMARKS.md) for exactly what was and was
  not measured.
- **Timeline is not an audit trail.** No hash chain, no signatures, no
  retention/compaction policy (§6.7). It answers "what did the graph
  look like" for operators; it would not satisfy a compliance auditor
  or survive a hostile DB writer.
- **Event-buffer loss window.** Guardrail attempt events buffer in
  memory (flushed in batches; failed flushes retain the batch and overflow
  fails closed with 503). A crash before the durable flush can still lose
  unflushed attempts, and velocity re-seed may briefly undercount.
- **Supply chain is unpinned.** Docker base images use floating tags.
  Final local production npm audits and graph `pip-audit` passed with
  setuptools 84.2.1 pinned in `graph-engine/requirements.txt`; CI also
  runs Slither, but image scanning and formal contract verification were
  not performed. Invariant/fuzz suites cover vault solvency and
  conservation, which is strong but not proof.
- **Mock assets, mock chain.** MockUSDC is mintable; chainId 31337 is
  Anvil. Nothing here has touched a real network, real USDC, or a real
  facilitator, and scheme/registry semantics (x402 v2, ERC-8004-style
  registries) follow this repo's [INTERFACES.md](INTERFACES.md), which
  may drift from upstream specifications.

## 9. Where to verify each claim

| Claim area | Source of truth |
|---|---|
| Wire formats, endpoints, env vars, contract signatures | [INTERFACES.md](INTERFACES.md) |
| Schema in §3.1 | `SCHEMA` in [`graph-engine/app/db.py`](../graph-engine/app/db.py) |
| Trust weights, thresholds, CSR/PPR/Louvain | [`graph-engine/app/algorithms.py`](../graph-engine/app/algorithms.py) |
| Pipeline ordering, locks, HITL, sessions, idempotency | [`gateway/src/app.ts`](../gateway/src/app.ts), [`controls.ts`](../gateway/src/controls.ts), [`guardrail.ts`](../gateway/src/guardrail.ts), [`ledger.ts`](../gateway/src/ledger.ts) |
| Ceilings, reservations, session scope, escrows | [`contracts/src/AllowanceVault.sol`](../contracts/src/AllowanceVault.sol) |
| Chaos scenarios T1–T4 | [`gateway/src/simulators.ts`](../gateway/src/simulators.ts) |
| Findings, residuals, hardening checklist | [SECURITY_AUDIT.md](SECURITY_AUDIT.md) |
| Latency, recompute, rendering numbers | [BENCHMARKS.md](BENCHMARKS.md) |
| Dashboard worker/canvas | [`dashboard/src/graphWorker.ts`](../dashboard/src/graphWorker.ts), [`GraphPanel.tsx`](../dashboard/src/components/GraphPanel.tsx) |
