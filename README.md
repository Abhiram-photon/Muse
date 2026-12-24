# AegisGraph

> **A self-healing firewall and trust graph for autonomous agents that pay
> for APIs — every micropayment checked against identity, reputation,
> policy, and network behaviour before funds move.**

[![Solidity / Foundry](https://img.shields.io/badge/Solidity%20%2F%20Foundry-0.8.39-363636?logo=ethereum&logoColor=white)](contracts/)
[![x402 v2](https://img.shields.io/badge/x402-v2-6C3CE9)](gateway/)
[![ERC-8004](https://img.shields.io/badge/ERC--8004-registries-2F80ED)](contracts/src/ERC8004Registries.sol)
[![TypeScript](https://img.shields.io/badge/TypeScript-Node%2024-3178C6?logo=typescript&logoColor=white)](gateway/package.json)
[![Python / FastAPI](https://img.shields.io/badge/Python%20%2F%20FastAPI-3.12-009688?logo=fastapi&logoColor=white)](graph-engine/)
[![React / D3](https://img.shields.io/badge/React%20%2F%20D3-18%20%2F%207-61DAFB?logo=react&logoColor=black)](dashboard/package.json)
[![CI](https://img.shields.io/badge/CI-GitHub%20Actions-2088FF?logo=githubactions&logoColor=white)](.github/workflows/ci.yml)

**Contents:** [Executive pitch](#executive-pitch) ·
[Screenshots](#screenshots) ·
[Why AegisGraph?](#why-aegisgraph) · [Architecture](#architecture) ·
[The x402 handshake](#the-x402-handshake) ·
[Self-healing loop](#self-healing-loop) · [Highlights](#highlights) ·
[Stage 2 top four](#stage-2-the-top-four-upgrades) ·
[Benchmarks](#benchmarks) · [Security](#security) ·
[60-second quickstart](#60-second-quickstart) · [Testing](#testing) ·
[Make targets](#make-targets) · [API surface](#api-surface) ·
[Monorepo tree](#monorepo-tree) · [Documentation](#documentation)

> ⚠️ **Local demo stack.** AegisGraph runs against a local Anvil chain with
> public dev accounts and well-known dev tokens, and every published port
> binds `127.0.0.1` only. Do not expose it on a shared host or point it at
> real value without working through the production checklist in
> [docs/SECURITY_AUDIT.md](docs/SECURITY_AUDIT.md).

## Executive pitch

AegisGraph is a self-healing firewall and trust graph for autonomous agents that pay for APIs with x402 micropayments on a local EVM chain. It couples an x402 v2 gateway and ERC-8004 identity, reputation, and validation registries with PageRank trust, Sybil detection, contradiction scanning, and on-chain spend controls, so a payment is checked against who the agent and seller are, what policy allows, and how the network behaves before funds settle. When policy, endpoints, reputation, or contract state drift apart, AegisGraph surfaces the diff, plans a remediation, and can tighten caps, quarantine sellers, or freeze agents, while fund-locking, session keys, human approval, and time-travel replay make the whole flow auditable under adversarial and concurrent load.

## Screenshots

Live local stack (Anvil chain settlement), captured 2026-12-24 with
`scripts/e2e-screenshots.py` — full set (desktop 1440×900 + mobile
390×844, all five panels and chaos reports) in
[docs/screenshots/](docs/screenshots/).

| Trust graph + time-travel replay | Normal MCP agent flow (3/3 allowed) |
|---|---|
| ![Trust graph](docs/screenshots/01-graph-desktop.png) | ![Chaos normal report](docs/screenshots/02-chaos-normal-desktop.png) |
| **Rogue loop blocked (0/30)** | **Policy drift diff + remediation plan** |
| ![Rogue loop report](docs/screenshots/04-chaos-rogue-loop-desktop.png) | ![Contradiction diff](docs/screenshots/10-contradiction-diff-desktop.png) |
| **Self-heal applied on-chain** | **Mobile graph (390×844)** |
| ![Self-heal applied](docs/screenshots/11-self-heal-applied-desktop.png) | ![Mobile graph](docs/screenshots/13-graph-mobile.png) |

## Why AegisGraph?

A wallet that can sign payments is not a spending control system. Prompt
injection can talk an agent into paying the wrong seller, a Sybil ring can
manufacture reputation, a price spike can drain a budget one "small"
payment at a time, and the written policy can quietly stop matching the
on-chain configuration. AegisGraph treats each payment as a decision that
must pass protocol, identity, trust, policy, and concurrency checks — and
treats drift between those layers as a defect to detect and repair.

| Capability | Bare x402 Gateway | Basic Agent Wallet | AegisGraph |
|---|---|---|---|
| **Protocol compliance** | ✅ x402 v2 `exact`/`upto`, facilitator `/verify` + `/settle` | ⚠️ Signs authorizations; discovery, quoting, and settlement are someone else's problem | ✅ x402 v2 `exact` + `upto`, `/supported`, `/verify`, `/settle`, paid APIs, and MCP tools with payment metadata |
| **Sybil resistance** | ❌ Accepts any payer/seller pair that signs correctly | ❌ Address rotation is free; no counterparty view | ✅ ERC-8004 identity/reputation/validation, personalized PageRank trust seeded from verified anchors, Louvain communities, and conductance-based Sybil-ring flagging |
| **Policy-drift self-healing** | ❌ No notion of written policy vs. deployed state | ❌ Caps, if any, are static and silently stale | ✅ Policies, chain state, endpoints, and reputation are ingested into one graph; contradictions are diffed, planned, and remediated (tighten cap, quarantine seller, freeze agent, fix endpoint, remove orphan) |
| **Concurrency safety** | ⚠️ Verify-then-settle races can over-commit balance and caps | ❌ Parallel calls race the same balance and budget | ✅ Atomic verify→settle fund-locking, serialized per-agent cap accounting, nonce consumption, idempotency keys, and exactly-once settlement |
| **Adversarial resilience** | ⚠️ Signature checks only; rogue loops and price spikes settle happily | ❌ A manipulated agent spends until the wallet is empty | ✅ Fail-closed guardrail pre-flight, velocity/circuit-breaker checks, seller allow/deny lists the agent cannot edit, task-scoped session keys, HITL step-up approval, and chaos simulators that prove the blocks |

## Architecture

Four cooperating layers run as one local stack: Solidity contracts on
Anvil, a Python/FastAPI trust-graph engine, a TypeScript x402 gateway, and
a React/D3 command-center dashboard. The authoritative cross-layer
contract — ports, wire formats, endpoints, and signatures — is
[docs/INTERFACES.md](docs/INTERFACES.md).

```mermaid
flowchart TB
    subgraph Browser["Browser"]
        AGENT["Autonomous agent (x402 client)"]
        DASH["Dashboard: React and D3 (port 5173)"]
    end
    subgraph Services["Local services (loopback only)"]
        GW["Gateway: TypeScript and Express (port 4021)"]
        GE["Graph engine: Python and FastAPI (port 8000)"]
    end
    subgraph Chain["Local chain"]
        ANVIL["Anvil (chainId 31337, eip155:31337, port 8545)"]
        CONTRACTS["Solidity contracts: MockUSDC, ERC-8004 registries, AllowanceVault"]
    end
    POL["Policies: Markdown rules and agent cards (policies/)"]
    AGENT -->|"paid API and MCP calls"| GW
    DASH -->|"REST: approvals, chaos, freeze, state"| GW
    DASH -->|"REST: graph, trust, contradictions, timeline"| GE
    DASH -->|"WebSocket telemetry: /ws/telemetry"| GW
    GW -->|"guardrail pre-flight: POST /guardrail/check"| GE
    GE -->|"allow or block with trust, Sybil, and contradiction signals"| GW
    GW -->|"settlement, reservations, escrows: JSON-RPC"| ANVIL
    GE -->|"chain ingest and remediation: JSON-RPC"| ANVIL
    ANVIL -->|"deploys and seeds"| CONTRACTS
    POL -->|"policy ingest"| GE
```

| Service | Port | Surface |
|---|---|---|
| Anvil chain | `8545` | chainId `31337`, CAIP-2 `eip155:31337`; contracts deployed and seeded on start |
| graph-engine (FastAPI) | `8000` | REST, Swagger UI at `/docs`, `/openapi.json`, `/metrics`, `/health` |
| gateway (Express) | `4021` | REST, `/openapi.json`, `/metrics`, `/health`, `/supported`, `/verify`, `/settle`, `/mcp`, WebSocket `/ws/telemetry` |
| dashboard (Vite / nginx) | `5173` | Graph, Contradictions, Telemetry, Chaos, and Approvals panels |

## The x402 handshake

Unpaid requests get HTTP `402` with a Base64-JSON `PAYMENT-REQUIRED`
header quoting both settlement schemes. The client retries with a
`PAYMENT-SIGNATURE` header — an EIP-3009 authorization for `exact`, or an
EIP-712 cumulative voucher against a funded escrow for `upto`. Signature
verification runs **before** the guardrail, so garbage payloads cannot
poison velocity state; the guardrail then checks PageRank trust, Sybil
flags, velocity, and open contradictions, and fails **closed** if the
graph engine is unreachable.

```mermaid
sequenceDiagram
    autonumber
    participant Agent
    participant Gateway
    participant Graph as Graph Engine
    participant Chain as Anvil and Vault
    Agent->>Gateway: "GET /api/market-alpha (unpaid)"
    Gateway-->>Agent: "402 PAYMENT-REQUIRED (exact and upto accepts)"
    Note over Agent,Gateway: "PAYMENT-REQUIRED is Base64 JSON: x402Version 2, network eip155:31337"
    Agent->>Gateway: "Retry with PAYMENT-SIGNATURE (exact EIP-3009 or upto voucher)"
    Gateway->>Gateway: "Verify signature, payTo, amount, nonce, and session scope"
    Gateway->>Graph: "POST /guardrail/check (agent, seller, amount, resource)"
    Graph-->>Gateway: "PageRank trust, Sybil flag, velocity, and contradiction check"
    alt "Guardrail blocks"
        Gateway-->>Agent: "403 GUARDRAIL_BLOCKED (reasons and correlationId)"
    else "Guardrail allows"
        Gateway->>Gateway: "Reserve caps and funds, consume nonce, apply idempotency"
        opt "Amount or trust crosses the HITL threshold"
            Gateway-->>Agent: "202 APPROVAL_REQUIRED (funds held for a human)"
        end
        alt "Paid API or MCP path (lock and settle in one call)"
            Gateway->>Chain: "Settle exact transfer or upto voucher delta"
            Chain-->>Gateway: "Transaction mined on eip155:31337"
            Gateway-->>Agent: "200 with data and PAYMENT-RESPONSE header"
        else "Facilitator path"
            Agent->>Gateway: "POST /verify (paymentPayload and paymentRequirements)"
            Gateway-->>Agent: "isValid with lockId and lockExpiresAt"
            Agent->>Gateway: "POST /settle (consume the lock exactly once)"
            Gateway->>Chain: "Settle the locked reservation"
            Chain-->>Gateway: "Transaction mined on eip155:31337"
            Gateway-->>Agent: "Settlement result: success, transaction, amount, payer"
        end
    end
```

### Paid APIs

All three APIs quote both `exact` and `upto` accepts on `eip155:31337`,
and are also exposed as MCP tools (`market_alpha`, `contract_audit`,
`deep_scrape`) via `POST /mcp` on the gateway.

| Endpoint | Price | Schemes |
|---|---|---|
| `GET /api/market-alpha` | $0.002 | `exact` + `upto` |
| `GET /api/contract-audit` | $0.010 | `exact` + `upto` |
| `GET /api/deep-scrape` | $0.005 | `exact` + `upto` |

Guardrail-blocked payments return `403` with
`{"error":"GUARDRAIL_BLOCKED","reasons":[...],"correlationId":"..."}`;
payments held for human approval return `202 APPROVAL_REQUIRED`. A
price-spike chaos toggle can re-quote `market-alpha` at $45.00 to prove
the caps bite (see [Highlights](#highlights)).

## Self-healing loop

Written policy is only useful while it matches deployed reality.
AegisGraph ingests the Markdown policies in [policies/](policies/), agent
cards, payment/reputation/validation events, and on-chain registry and
vault state into one trust graph, then scans for four contradiction
kinds: `policy_contract_drift`, `endpoint_mismatch`,
`orphaned_reference`, and `reputation_behavior`. The seed data ships
deliberate examples of each — a policy cap tighter than the on-chain cap,
a stale endpoint, an orphaned reference, and a high-reputation Sybil
agent — so the loop is demonstrable from first boot.

```mermaid
flowchart LR
    POL["Written policy (policies/)"] --> INGEST["Ingest policies, events, and chain state"]
    CHAINSTATE["On-chain caps, registries, and vault state"] --> INGEST
    INGEST --> GRAPH["Trust graph (agents, sellers, endpoints, rules)"]
    GRAPH --> RECOMPUTE["Recompute: PageRank, Louvain, Sybil scan, contradiction scan"]
    RECOMPUTE --> DETECT{"Contradiction or drift found?"}
    DETECT -->|"No"| MONITOR["Monitor payments, velocity, and telemetry"]
    MONITOR --> INGEST
    DETECT -->|"Yes: policy_contract_drift / endpoint_mismatch / orphaned_reference / reputation_behavior"| PLAN["Remediation plan (expected vs. actual diff, actions)"]
    PLAN --> DASH["Dashboard diff inspector (Apply Self-Heal)"]
    DASH --> APPLY["Apply: tighten cap / quarantine seller / freeze agent / update endpoint / remove orphan"]
    APPLY --> ONCHAIN["On-chain action when RPC and addresses are configured (never faked)"]
    ONCHAIN --> VERIFY["Recompute and verify the contradiction is resolved"]
    VERIFY --> MONITOR
```

Remediation is explicit, not magical: `POST /remediation/plan` returns
the actions and diff for a contradiction, `POST /remediation/apply`
executes them, and the response states honestly whether each action
landed on-chain (`onChain`, `txHashes`) or was recorded locally. The
engine implementation lives in
[graph-engine/app/contradictions.py](graph-engine/app/contradictions.py)
and [graph-engine/app/remediation.py](graph-engine/app/remediation.py);
the operator UI is
[dashboard/src/components/ContradictionsPanel.tsx](dashboard/src/components/ContradictionsPanel.tsx).

## Highlights

- **x402 v2, both schemes, plus MCP.** `exact` settles an EIP-3009
  `transferWithAuthorization`; `upto` accumulates EIP-712 vouchers
  against an escrow and settles only the cumulative delta. Facilitator
  endpoints (`/supported`, `/verify`, `/settle`) and MCP `tools/call`
  share the same guardrail, locking, and idempotency path.
  ([gateway/src/x402.ts](gateway/src/x402.ts),
  [gateway/src/app.ts](gateway/src/app.ts))
- **ERC-8004 registries.** Identity (ERC-721 agent registry),
  Reputation (feedback with self-feedback rejection), and Validation
  registries give agents portable, checkable identity instead of bare
  addresses. ([contracts/src/ERC8004Registries.sol](contracts/src/ERC8004Registries.sol))
- **AllowanceVault spend controls.** Per-transaction, hourly, and daily
  caps, seller allow/deny lists the agent itself cannot edit, freeze/
  unfreeze, escrows, and trust-tier cap tightening that can only move
  down from owner-set ceilings.
  ([contracts/src/AllowanceVault.sol](contracts/src/AllowanceVault.sol),
  [contracts/src/MockUSDC.sol](contracts/src/MockUSDC.sol))
- **Trust graph analytics.** Personalized PageRank seeded from verified
  anchors (seedless graphs get zero trust, not average trust), Louvain
  communities, conductance-based Sybil detection, FTS5 search, and
  shortest-path risk distance over agents, sellers, policies, rules,
  endpoints, vouchers, and contradictions.
  ([graph-engine/app/algorithms.py](graph-engine/app/algorithms.py),
  [graph-engine/app/db.py](graph-engine/app/db.py))
- **Fail-closed guardrail.** Every payment is pre-flighted against
  trust, Sybil, velocity, and contradiction signals after signature
  verification; an unreachable graph engine blocks rather than waves
  payments through, and gateway rolling caps are accounted atomically
  per agent. ([gateway/src/guardrail.ts](gateway/src/guardrail.ts),
  [graph-engine/app/main.py](graph-engine/app/main.py))
- **Chaos simulators as proof.** Five scenarios — `normal`,
  `rogue-loop`, `rogue-injection`, `price-spike`, `sybil-ring` — run
  against the gateway's own APIs from the dashboard, the CLI
  (`npm run simulate -- <scenario>` in [gateway/](gateway/)), or
  [scripts/smoke.sh](scripts/smoke.sh), and report attempts, allows,
  blocks, and block reasons.
  ([gateway/src/simulators.ts](gateway/src/simulators.ts),
  [dashboard/src/components/ChaosPanel.tsx](dashboard/src/components/ChaosPanel.tsx))
- **Command-center dashboard.** Canvas force-layout graph with a Web
  Worker simulation, Sybil hulls, FTS search, node detail and path
  highlight, live decoded x402 wire log over WebSocket telemetry,
  budget bars, voucher progress, contradiction diffs, and the HITL
  approvals queue — with keyboard shortcuts (`/`, `f`, `Esc`, `1`–`5`)
  and ARIA live regions throughout.
  ([dashboard/src/components/GraphPanel.tsx](dashboard/src/components/GraphPanel.tsx),
  [dashboard/src/components/TelemetryPanel.tsx](dashboard/src/components/TelemetryPanel.tsx),
  [dashboard/README.md](dashboard/README.md))
- **Observability everywhere.** Prometheus `/metrics` on both services
  (settlements, guardrail latency and blocks, locks, idempotency,
  session denials, HITL decisions, timeline requests), structured logs
  with correlation IDs, and exported OpenAPI documents in
  [docs/gateway-openapi.json](docs/gateway-openapi.json) and
  [docs/graph-engine-openapi.json](docs/graph-engine-openapi.json).
  ([gateway/src/metrics.ts](gateway/src/metrics.ts),
  [gateway/src/openapi.ts](gateway/src/openapi.ts))

## Stage 2: the top four upgrades

Stage 2 hardened the paths an attacker or an unlucky retry would
actually hit. Each upgrade is enforced in both the gateway and, in chain
mode, the vault — and each shipped with adversarial regression tests.

1. **Atomic verify→settle fund-locking + idempotency.** `/verify` now
   reserves balance, caps, and session budget at lock time
   (`Active`/`Held`/`Settled`/`Released` reservations in the vault);
   `/settle` consumes the lock exactly once, expiry refunds, and a
   locked nonce cannot settle outside its reservation.
   `Idempotency-Key` replays stored responses without re-charging,
   returns `409 IDEMPOTENCY_KEY_CONFLICT` on key reuse with a different
   payload, and dedupes concurrent duplicates to one execution.
   ([contracts/src/AllowanceVault.sol](contracts/src/AllowanceVault.sol),
   [gateway/src/controls.ts](gateway/src/controls.ts),
   [gateway/src/ledger.ts](gateway/src/ledger.ts),
   [gateway/test/upgrades.test.ts](gateway/test/upgrades.test.ts),
   [contracts/test/Upgrades.t.sol](contracts/test/Upgrades.t.sol))
2. **Ephemeral task-scoped session keys.** Keys are scoped to sellers
   and tools with call, spend, and expiry budgets, enforced atomically
   on every session payment on-chain and in the gateway; a key cannot
   register or revoke itself, smuggled scope fields are rejected as
   `SESSION_SCOPE_ESCALATION`, and revocation is instant.
   ([gateway/src/controls.ts](gateway/src/controls.ts),
   [contracts/src/AllowanceVault.sol](contracts/src/AllowanceVault.sol),
   [gateway/src/app.ts](gateway/src/app.ts))
3. **HITL step-up approval queue.** Payments over an amount threshold
   (default $0.50) or under a trust band lock as `Held` and return
   `202 APPROVAL_REQUIRED`; approve, reject, and timeout share an
   atomic exactly-one-terminal claim, timeouts auto-refund, and every
   decision is audit-logged with actor and reason in the dashboard
   Approvals panel.
   ([gateway/src/controls.ts](gateway/src/controls.ts),
   [dashboard/src/components/ApprovalsPanel.tsx](dashboard/src/components/ApprovalsPanel.tsx),
   [dashboard/src/approvals.ts](dashboard/src/approvals.ts),
   [dashboard/tests/upgrades.test.tsx](dashboard/tests/upgrades.test.tsx))
4. **Time-travel incident replay.** An append-only timeline log records
   every node, edge, and contradiction mutation, so the graph at any
   past instant is a deterministic replay plus analytics recompute —
   trust, Sybil clusters, and open contradictions as of that moment.
   The dashboard scrubber plays, steps, and diffs snapshots against
   previous or live state.
   ([graph-engine/app/timeline.py](graph-engine/app/timeline.py),
   [graph-engine/tests/test_timeline.py](graph-engine/tests/test_timeline.py),
   [dashboard/src/components/TimelinePanel.tsx](dashboard/src/components/TimelinePanel.tsx),
   [dashboard/src/timeline.ts](dashboard/src/timeline.ts))

## Benchmarks

Measured, not estimated — full methodology, environment, and bottleneck
post-mortems are in [docs/BENCHMARKS.md](docs/BENCHMARKS.md). The seed
graph is 1,005–1,040 nodes, ~9,540 edges, and 5,000 events (including 4
injected Sybil rings and 35 open contradictions), loaded with 1,000
guardrail checks per run.

| Guardrail concurrency | Throughput | p50 | p95 | p99 |
|---|---|---|---|---|
| 10 | 411.6/s | 19.4 ms | **70.0 ms** | 84.1 ms |
| 50 | 299.1/s | 110.0 ms | 491.8 ms | 787.2 ms |
| 100 | 309.8/s | 224.9 ms | 935.5 ms | 1,357.8 ms |

- **Server-side, the check itself is cheap:** mean **0.096 ms** per
  guardrail check across the same 3,000 checks
  (`aegis_guardrail_latency_seconds`), and ~1.5 ms client-observed for a
  single warm sequential check. Sub-100 ms p95 pre-flight is met
  client-observed at concurrency 10.
- **Honest caveat:** at concurrency 50–100, client-observed p95
  (491.8 ms / 935.5 ms) is queueing-bound — the load client and every
  service shared one **1.5-CPU** VM cell with other workers, so the
  box, not the service, was saturated. Holding p95 on
  dedicated hardware with an off-box client is expected but was **not**
  measured here and is not claimed.
- **Analytics recompute** (PageRank + Louvain + contradiction scan) at
  1,005–1,040 nodes / ~9,540 edges: **0.81–0.99 s** per full recompute,
  with injected Sybil rings flagged as 4 clusters / 36 nodes.
- **Dashboard rendering:** a fitted 1,092-node / 1,693-edge production
  browser run measured **60.00 FPS over 15 seconds** in headless Chromium,
  with no browser errors. See [the benchmark method](docs/BENCHMARKS.md)
  for the environment and reproduction command.
- **Concurrency correctness:** 100 concurrent paid requests against a
  tight hourly cap settle exactly up to the cap (10 settled, 90 blocked
  `HOURLY_CAP_EXCEEDED`) — serialized reserve/commit/release accounting
  per agent.

Reproduce the stress seed with `make stress` (needs the graph engine
up), or see [docs/BENCHMARKS.md](docs/BENCHMARKS.md) for the load-runner
commands.

## Security

The full audit — methodology, findings table, residual risks, and the
production hardening checklist — is
[docs/SECURITY_AUDIT.md](docs/SECURITY_AUDIT.md). Headlines:

- **Exploit-first manual review** of contracts, gateway, graph engine,
  dashboard, and infra, covering EIP-712 replay/malleability, voucher
  front-running, SQLi/FTS5, TOCTOU races, Sybil/trust bypass, privilege
  escalation, XSS/token handling, secrets, and rate/body limits. Every
  Critical/High and feasible Medium finding was fixed with a regression
  test in the owning suite (1 Critical, 6 High, 10 Medium, 7 Low, 5
  verified-good Info items), plus a Stage 2 addendum closing
  verify→settle double-spend, retry double-charge, session-key scope
  escalation, and HITL approval races.
- **Static analysis (historical run, not rerun in the final local pass):**
  Slither 0.11.6 over the contracts reports 37 results, each fixed or
  justified in [docs/SLITHER.md](docs/SLITHER.md) — no high-severity
  detector findings. Slither is treated as a complement to, not a
  substitute for, the manual review.
- **Fail-closed defaults:** guardrail unreachable ⇒ blocked; production
  mode refuses well-known dev tokens (and fail-open) unless explicitly
  opted in for the loopback demo; compose publishes every port on
  `127.0.0.1` only; admin, ingest, chaos, freeze, and remediation
  endpoints require the admin token; telemetry WebSocket auth uses a
  subprotocol token, never the URL.
- **Honest residuals:** the dashboard admin token is baked into the
  browser bundle (loopback demo only — production needs an
  authenticated backend-for-frontend), graph reads are public to
  anyone who can reach the port, local-ledger mode faucet-seeds
  first-seen addresses, gateway lock/idempotency/HITL state is
  in-memory per instance, and there is no TLS anywhere. Each is
  documented with its mitigation in
  [docs/SECURITY_AUDIT.md](docs/SECURITY_AUDIT.md) — read it before
  deploying anywhere shared.

## 60-second quickstart

Prerequisites: Docker with Compose for the full stack, or Foundry +
Node 24 + Python 3.12 for local development. Configuration defaults are
in [.env.example](.env.example); the stack definition is
[docker-compose.yml](docker-compose.yml).

```bash
# Full stack with chain settlement (Anvil deploy/seed → graph → gateway → dashboard)
make up
# equivalent: docker compose up --build
```

Then, in a second terminal, prove it end to end — health, policy and
chain ingest, open contradictions, all five chaos scenarios (normal must
allow, rogues must block), metrics, timeline, approvals, and session
keys:

```bash
./scripts/smoke.sh
```

Open the stack:

| URL | What |
|---|---|
| <http://localhost:5173> | Dashboard — graph, contradictions, telemetry, chaos, approvals |
| <http://localhost:8000/docs> | Graph-engine Swagger UI |
| <http://localhost:8000/openapi.json> | Graph-engine OpenAPI document |
| <http://localhost:4021/openapi.json> | Gateway OpenAPI document (the gateway has no Swagger UI route) |
| <http://localhost:4021/supported> | x402 facilitator capabilities (`exact` + `upto` on `eip155:31337`) |
| <http://localhost:4021/health> · <http://localhost:8000/health> | Service health |
| <http://127.0.0.1:8545> | Anvil JSON-RPC (chainId `31337`) |

Prefer no Docker? Install dependencies once, then run every layer
locally (Ctrl-C stops all of it):

```bash
make install && make build
make dev
```

Seed the deterministic stress graph (1,000 nodes / 5,000 events) and
recompute analytics — this needs the graph engine already up:

```bash
make stress
```

## Testing

Execution-only local verification on 2026-12-24: **289 test cases across
four suites, all green** — **contracts 70/70** (CI profile invariant: 128
runs × 64 depth / 8,192 calls), **gateway 85/85**, **graph-engine pytest
79/79**, and **dashboard 55/55**. Gateway and dashboard typecheck/build and
production `npm audit --omit=dev` passed on Node 24.24.0; graph Ruff,
formatting, strict mypy, tests, and `pip-audit` passed on standalone CPython
3.12.16 (and also on Python 3.11.2). The local contract run used temporary
Forge 1.7.1 with solc 0.8.39. GitHub Actions run `51662574153` passed on
commit `6343826`, including exact Foundry v1.11.0 formatting/build/tests +
Slither, Node 24, Python 3.12, all four Docker image builds, Compose config,
the full Compose live smoke, and the live implicit-session chain smoke. A
non-Docker Anvil stack, direct smoke script, headless Chromium, and standalone
nginx 1.31.6 proxy/browser checks also passed; the fitted 1,092-node browser
benchmark measured 60.00 FPS with no browser errors.

```bash
make test                                        # every layer with the target toolchain
cd contracts && forge test                       # target Foundry; local run used temporary Forge 1.7.1
cd graph-engine && .venv/bin/python -m pytest -q # 79/79 locally
cd gateway && npm test                           # 85/85 locally
cd dashboard && npm test                         # 55/55 locally
./scripts/smoke.sh                               # passed against the local non-Docker stack
```

Compose CI additionally runs `gateway/scripts/session-chain-smoke.mjs` against
the deployed Anvil vault. The browser benchmark is reproducible with
`python3 scripts/fps-benchmark.py` (Playwright + Chromium required).

Per-layer suites live beside the code:
[contracts/test/](contracts/test/),
[gateway/test/](gateway/test/),
[graph-engine/tests/](graph-engine/tests/), and
[dashboard/tests/](dashboard/tests/). Security regression tests are
first-class citizens of each suite — see the findings table in
[docs/SECURITY_AUDIT.md](docs/SECURITY_AUDIT.md) for the mapping.

## Make targets

Defined in the [Makefile](Makefile); `make help` prints the same list.

| Target | What it does |
|---|---|
| `make install` | Install deps: forge-std, gateway + dashboard `npm ci`, graph-engine venv |
| `make build` | Build contracts, gateway, dashboard; byte-compile graph-engine |
| `make test` | Run every layer's test suite |
| `make test-contracts` | `forge test` (unit + fuzz + invariant) |
| `make test-gateway` | Gateway vitest suite |
| `make test-graph` | Graph-engine pytest suite |
| `make test-dashboard` | Dashboard vitest suite |
| `make up` | Build and start the full stack with Docker Compose |
| `make down` | Stop the Compose stack (keeps volumes) |
| `make logs` | Tail Compose logs |
| `make ps` | Show Compose service status |
| `make dev` | Local non-Docker stack: Anvil + deploy/seed + graph + gateway + dashboard |
| `make seed` | Deploy + seed contracts on a running Anvil; ingest policies if graph is up |
| `make stress` | Seed 1,000 nodes / 5,000 events into graph-engine and recompute (graph must be up) |
| `make demo-reset` | Reset demo state and boot a clean, ready-to-record stack (see docs/DEMO_SCRIPT.md) |
| `make help` | Show available targets (the default target) |
| `make lint` | `forge fmt --check`, `tsc --noEmit` (gateway + dashboard), Python compile (+ ruff if present) |
| `make clean` | Remove build artifacts, caches, and local DBs (keeps `node_modules`/`.venv`) |

## API surface

The authoritative reference is [docs/INTERFACES.md](docs/INTERFACES.md);
exported OpenAPI documents are
[docs/gateway-openapi.json](docs/gateway-openapi.json) (29 paths) and
[docs/graph-engine-openapi.json](docs/graph-engine-openapi.json)
(24 paths).

**Gateway — port 4021** ([gateway/README.md](gateway/README.md))

- Facilitator: `GET /supported`, `POST /verify`, `POST /settle`
  (stateful, fund-locking; see Stage 2 above)
- Paid APIs: `GET /api/market-alpha` ($0.002),
  `GET /api/contract-audit` ($0.010), `GET /api/deep-scrape` ($0.005) —
  each `exact` + `upto`
- MCP: `POST /mcp` (JSON-RPC `initialize`, `tools/list`, `tools/call`)
- Escrows and admin: `POST /escrows`, `POST /admin/freeze`,
  `POST /admin/unfreeze`, `POST /admin/settle-batch`,
  `GET /admin/state`, session-key and HITL approval queues under
  `/admin/session-keys` and `/admin/approvals` (admin token)
- Chaos: `POST /chaos/normal`, `POST /chaos/rogue-loop`,
  `POST /chaos/rogue-injection`, `POST /chaos/price-spike`,
  `POST /chaos/sybil-ring` (admin token)
- Ops: `GET /openapi.json`, `GET /metrics`, `GET /health`, WebSocket
  `/ws/telemetry` — note the gateway serves its OpenAPI document at
  `/openapi.json` and has **no Swagger UI route**; the graph engine's
  `/docs` is the Swagger UI in this stack

**Graph engine — port 8000**

- Ops and docs: `GET /health`, `GET /metrics`, `GET /openapi.json`,
  Swagger UI at `/docs`
- Ingest (admin token): `POST /ingest/policies`, `POST /ingest/events`,
  `POST /ingest/chain`
- Graph reads: `GET /graph`, `GET /graph/search` (FTS5),
  `GET /graph/node/{id}`, `GET /graph/path`, `GET /trust/{address}`,
  `GET /stats`
- Analytics and guardrail: `POST /analytics/recompute`,
  `POST /guardrail/check` (admin/service token), `GET /contradictions`
- Self-healing: `POST /remediation/plan`, `POST /remediation/apply`,
  `POST /admin/quarantine`, `POST /admin/freeze` (admin token)
- Time travel: `GET /timeline/range`, `GET /timeline/snapshot`,
  `GET /timeline/diff`, `GET /timeline/events`
- Stress: `POST /stress/seed` (admin token; deterministic synthetic
  graph with Sybil rings, contradictions, and a 12-hour incident
  history)

**Contracts — Anvil port 8545, chainId 31337 (`eip155:31337`)**

- [contracts/src/MockUSDC.sol](contracts/src/MockUSDC.sol) — 6-decimal
  ERC-20 with EIP-3009 `transferWithAuthorization` /
  `receiveWithAuthorization`
- [contracts/src/ERC8004Registries.sol](contracts/src/ERC8004Registries.sol)
  — Identity, Reputation, and Validation registries
- [contracts/src/AllowanceVault.sol](contracts/src/AllowanceVault.sol)
  — caps, allow/deny lists, escrows, vouchers, reservations, session
  keys, HITL holds
- ABIs in [contracts/abi/](contracts/abi/); deploy and seed scripts in
  [contracts/script/Deploy.s.sol](contracts/script/Deploy.s.sol) and
  [contracts/script/Seed.s.sol](contracts/script/Seed.s.sol), writing
  `contracts/deployments/local.json`

## Monorepo tree

```text
aegisgraph/
├── contracts/                  # Solidity 0.8.39 + Foundry (Anvil :8545)
│   ├── src/
│   │   ├── MockUSDC.sol            # EIP-3009 mock USDC (6dp)
│   │   ├── ERC8004Registries.sol   # Identity / Reputation / Validation
│   │   └── AllowanceVault.sol      # Caps, escrows, vouchers, locks, session keys
│   ├── script/                     # Deploy.s.sol, Seed.s.sol
│   ├── test/                       # forge unit + fuzz + invariant (62)
│   └── abi/                        # Exported ABIs
├── gateway/                    # TypeScript + Express x402 gateway (:4021)
│   ├── src/                        # x402, guardrail, controls, ledger, simulators
│   └── test/                       # vitest (51)
├── graph-engine/               # Python + FastAPI trust graph (:8000)
│   ├── app/                        # algorithms, contradictions, remediation, timeline
│   └── tests/                      # pytest (57)
├── dashboard/                  # React + TypeScript + Vite + D3 (:5173)
│   ├── src/                        # Graph, Contradictions, Telemetry, Chaos, Approvals
│   └── tests/                      # vitest (50)
├── policies/                   # Markdown spend/seller/validation policies + agent cards
│   └── agents/                     # normal / rogue / sybil-leader agent cards
├── docs/
│   ├── INTERFACES.md               # Authoritative cross-layer contract
│   ├── BENCHMARKS.md               # Measured performance + honest caveats
│   ├── SECURITY_AUDIT.md           # Findings, residuals, production checklist
│   ├── ARCHITECTURE.md             # Design doc: schema ERD, trade-offs, threat model
│   ├── DEMO_SCRIPT.md              # 180-second live demo / recording script
│   ├── gateway-openapi.json        # Exported gateway OpenAPI (29 paths)
│   ├── graph-engine-openapi.json   # Exported graph-engine OpenAPI (24 paths)
│   └── launch/                     # Launch drafts: blog post, X thread, Show HN
├── scripts/
│   ├── smoke.sh                    # End-to-end smoke against a running stack
│   └── demo-reset.sh               # 1-command clean demo reset (make demo-reset)
├── .github/workflows/ci.yml    # Contracts+Slither, gateway, graph, dashboard jobs
├── docker-compose.yml          # Full stack, loopback-only published ports
├── Makefile                    # install / build / test / up / dev / seed / stress / …
├── .env.example                # Configuration defaults (dev values, local only)
├── PROGRESS.md                 # Build log and phase-by-phase status
└── README.md                   # This file
```

Generated output (`node_modules/`, `dist/`, `out/`, caches, local
SQLite DBs) is omitted from the tree and removed by `make clean`.

## Documentation

- [docs/INTERFACES.md](docs/INTERFACES.md) — the authoritative
  cross-layer contract: topology, env vars, x402 v2 wire format,
  guardrail protocol, contract signatures, Stage 2 semantics. If a
  layer disagrees with this file, the layer is wrong.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — staff-level design
  doc: SQLite schema ERD, trade-offs and why, threat model mapped to
  defenses.
- [docs/DEMO_SCRIPT.md](docs/DEMO_SCRIPT.md) — 180-second live demo
  script with exact clicks, narration, and `make demo-reset`.
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md) — measured latency,
  throughput, and recompute numbers with environment and caveats.
- [docs/SECURITY_AUDIT.md](docs/SECURITY_AUDIT.md) — audit findings and
  fixes, residual risks, Stage 2 addendum, production checklist.
- [gateway/README.md](gateway/README.md) — gateway env vars, guardrail
  ordering, simulator CLI.
- [dashboard/README.md](dashboard/README.md) — dashboard panels,
  shortcuts, and build commands.
- [policies/agent-spend-policy.md](policies/agent-spend-policy.md),
  [policies/seller-allowlist-policy.md](policies/seller-allowlist-policy.md),
  [policies/validation-policy.md](policies/validation-policy.md), and
  [policies/incident-response-runbook.md](policies/incident-response-runbook.md)
  — the seed policies the graph engine ingests, contradictions included.
- [PROGRESS.md](PROGRESS.md) — build log and phase-by-phase status.
