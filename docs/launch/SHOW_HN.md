# Show HN launch kit

## Title options

1. Show HN: AegisGraph – guardrail firewall for x402 agent payments
2. Show HN: Trust graph and spend caps for autonomous x402 agents
3. Show HN: Catching Sybil rings and policy drift in agent payments

## Author's opening comment

I built AegisGraph because x402 v2 and ERC-8004 each solve half of the
agent-payment problem and neither decides whether a payment should happen.
x402 gives a clean 402 handshake with `PAYMENT-REQUIRED`,
`PAYMENT-SIGNATURE`, and `PAYMENT-RESPONSE` headers and a facilitator that
verifies and settles. ERC-8004 gives agent identity, reputation, and
validation registries. What is missing between them: an agent that loops
on a paid endpoint, follows poisoned output to an attacker `payTo`, accepts
a price spike from $0.002 to $45.00, or buys reputation from six colluding
wallets will pass every signature check while doing the wrong thing.

AegisGraph puts a pre-flight guardrail in front of settlement. A TypeScript
gateway (facilitator, MCP tools, three paid APIs) asks a Python graph engine
for trust scores, Sybil flags, velocity anomalies, and policy contradictions
before forwarding a payment, failing closed if the engine is down. The graph
engine ingests Markdown policies, on-chain vault state, ERC-8004 cards and
events, and the payment stream into SQLite. I chose SQLite in WAL mode with
FTS5 and sparse CSR adjacency over Neo4j because the graph is single-writer,
read-heavy, and about 1,000 nodes in tests; a separate graph database would
add an operational dependency for queries that run in milliseconds locally.
The dashboard renders with Canvas and a Web Worker force layout instead of
DOM SVG for the same reason: thousands of nodes should not mean thousands of
DOM elements. On-chain, `AllowanceVault` holds hard cap ceilings set by the
owner; off-chain systems may only tighten below them, so a compromised
guardrail cannot raise its own limits. Everything boots with
`docker compose up` against local Anvil — no API keys, no mainnet funds.

Limitations, stated plainly: gateway locks, idempotency records, and the
human-approval queue are in-memory per instance, so restarts lose queue
state and scaling out needs a shared store. Sybil detection is heuristic;
a ring that buys enough honest edges or splits below size 3 evades flagging.

Two questions for this crowd: where would you set the conductance and trust
thresholds before calling a cluster a Sybil ring, and does the
verify-then-lock-then-settle ordering cover the double-spend cases you would
test first?

## Anticipated pushback and replies

**"Why use a blockchain / stablecoins for API micropayments instead of
Stripe or prepaid API keys?"**

For a known customer paying a known API, prepaid keys are simpler and
cheaper, and nothing here argues otherwise. The case x402 addresses is
agents paying services they have no account with, at per-request prices
($0.002–$0.010 in our demo APIs) where card fees and account creation are
the friction. AegisGraph is agnostic about whether that market materializes;
it assumes agent-initiated payments exist and asks what checks belong in
front of them. The guardrail design — caps, allowlists, velocity breakers,
trust checks — transfers to prepaid balances with the settlement layer
swapped out.

**"Isn't Personalized PageRank / Louvain still gameable by a sophisticated
Sybil attacker?"**

Yes, and the audit document says so. Thresholds are conductance at or below
0.25, density at or above 0.25, average trust below 0.35, cluster size at
least 3, with the verified-member exemption requiring at least 20% verified
membership. An attacker who buys enough honest edges to raise conductance,
splits into pairs, or earns real seed-anchored trust evades the flag. What
the detector buys is cost: cheap rings — the kind that cross-submit feedback
and wash-trade, which is what our simulator does — flag with conductance
around 0.035 and mean trust under 0.01. Caps, allowlists, and low-trust
blocking bound the damage when detection misses. It is a heuristic with
telemetry, not a proof of identity.

**"Why build a graph engine on SQLite instead of using Neo4j or
PostgreSQL?"**

The workload is single-writer ingestion, read-heavy guardrail checks, and
periodic full recomputes over roughly 1,000 nodes and 9,650 edges in the
stress seed. SQLite in WAL mode with FTS5, sparse CSR adjacency in Python,
and batched event flushing measured p95 70.0 ms client-observed at
concurrency 10 on a shared 1.5-core VM, with server-side mean 0.096 ms per
check. Neo4j would add a service to operate for traversal queries we run as
bounded BFS and Dijkstra over cached adjacency. PostgreSQL is the more
serious alternative once multiple writers or replicas appear; the schema is
plain tables (`nodes`, `edges`, `events`, `contradictions`, `trust_scores`,
`clusters`, `timeline_log`), so that migration is mechanical.

**"How does an off-chain Python guardrail prevent a compromised agent key
from calling the chain directly?"**

It does not, and the design does not pretend otherwise. The defense is
layered: funds sit in `AllowanceVault`, which enforces caps, seller
allow/deny lists, freeze state, and escrow rules on-chain regardless of who
calls it. A compromised agent key can spend only within those caps, only to
allowed sellers, and the operator can freeze the agent. Stage 2 session keys
narrow this further — scoped to specific tools and sellers, with call and
spend budgets and expiry, enforced in the vault. The Python guardrail adds
trust and policy checks for payments routed through the gateway; the vault
is the floor when the gateway is bypassed. Exact-scheme reservations are an
accounting lock on the agent wallet rather than a hard lock, which is a
documented residual weakness.

**"What actually breaks when you scale past 100k nodes or move off local
Anvil to L2 latency?"**

Three things, in expected order. First, full analytics recompute: PageRank
plus Louvain plus contradiction scan takes 0.86–1.08 s at about 1,000 nodes;
at 100k nodes that becomes a batch job needing incremental updates, and
cold time-travel snapshots already cost about 0.5 s at stress scale.
Second, gateway state: locks, idempotency, session, and approval stores are
in-memory per instance, so multiple replicas need a shared store with the
same atomicity guarantees. Third, settlement latency: locally, exact and
voucher settlement mine in one Anvil block and the full normal-agent
scenario finishes in well under a second. On an L2, verify-to-settle lock
expiry windows, approval timeouts, and voucher batching intervals all need
retuning against real block times and reorg assumptions, none of which we
have measured. The sub-100 ms guardrail target is also only verified at
concurrency 10 on shared hardware; at 100 concurrent it was queueing-bound
at 973 ms p95 on that box.
