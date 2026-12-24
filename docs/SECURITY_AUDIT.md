# AegisGraph — Phase 3 Security Audit

Date: 2026-12-24. Scope: `contracts/src`, `gateway/src`, `graph-engine/app`,
`dashboard/src`, plus `docker-compose.yml`, Dockerfiles, `.env.example`,
`Makefile`. Authoritative contract: `docs/INTERFACES.md` (updated in this
change where auth semantics changed). Phase 1+2 integration fixes were
verified present, not redone (gateway `DEFAULT_VAULT`, `POST /escrows` +
`ESCROW_MISMATCH`, ISO-8601 ingest timestamps, `/admin/unfreeze` forwarding,
gateway tests isolated from live graph-engine, graph guardrail hot-path
caching/batching).

## Methodology

- Manual line-by-line review of every in-scope source file against the nine
  audit areas in the Phase 3 brief (EIP-712 replay/malleability, voucher
  front-running/griefing, SQLi/FTS5, TOCTOU races, Sybil/trust bypass,
  privilege escalation, dashboard XSS/token handling, secrets/infra,
  rate/body limits + error leakage).
- Exploit-first reasoning per endpoint/function: who can call it, what state
  it mutates, what an unauthenticated or rogue-agent caller gains.
- Every Critical/High and feasible Medium finding was fixed in code with a
  regression test in the owning suite; test suites re-run in full (below).
- Static analysis: the historical local **Slither 0.11.6 / solc 0.8.39**
  run produced **37 results**, dispositioned in [SLITHER.md](SLITHER.md),
  with no high-severity detector finding. It was not rerun locally; the
  final GitHub Actions run also passed its Slither job (run
  `51662574153`). Static analysis is not a substitute for manual review.
- Execution scope: the sandbox had no local Docker daemon, so Docker
  image builds, Compose config validation, the full Compose live smoke, and
  the live implicit-session chain smoke were run by GitHub Actions run
  `51662574153` on commit `6343826`; that run also passed Node 24, Python
  3.12, exact Foundry v1.11.0 formatting/build/tests + Slither, and all other
  configured jobs. Local checks used Node 24.24.0, standalone CPython 3.12.16,
  temporary Forge 1.7.1/solc 0.8.39, a non-Docker Anvil 1.7.1/gateway/graph
  stack, headless Chromium, and standalone nginx 1.31.6. No formal verification
  was performed. A fitted 1,092-node browser benchmark measured 60.00 FPS over
  15 seconds with no browser errors.

## Findings

Severity: Critical = unauthenticated compromise of trust/funds state;
High = rogue-agent or unauthenticated bypass of a guardrail, or fund
lockup; Medium = meaningful DoS/griefing/evasion or defense-in-depth
failure; Low/Info = hardening, residual, or verified-good.

| ID | Severity | Component | Root cause (evidence) | Fix | Regression test |
|---|---|---|---|---|---|
| SEC-01 | **Critical** | graph-engine ingest | `POST /ingest/events|policies|chain` unauthenticated. Anyone could POST an agent-card/validation event with `verified:true`/`humanVerified:true` (`ingest.py` `ingest_agent_card`, validation branch), forge reputation summaries and payment edges, or ingest policies setting caps/verified — full trust-graph forgery, bypassing `low_agent_trust` and Sybil seeding (`algorithms.recompute_all` seeds PPR from `verified`). | Admin-token auth on all `/ingest/*`; policies path confined to `POLICIES_DIR` root; event/list bounds (SEC-14). Gateway Sybil simulator + Makefile + dashboard updated to send the token. | `graph-engine/tests/test_security.py::test_ingest_requires_admin_and_cannot_forge_verified`, `test_ingest_policies_path_confined` |
| SEC-02 | **High** | gateway escrow-open | `POST /escrows` unauthenticated: anyone could lock any agent's vault balance into escrows for arbitrary sellers with unbounded `validBefore` (chain mode: operator key submits `openEscrow`). | Agent EIP-712 `OpenEscrow(agent,seller,maxAmount,validBefore,nonce)` signature (vault domain, single-use nonce, replay → 409) or admin token; `validBefore` ≤ now+30d; frozen agents rejected. Simulator signs. | `gateway/test/security.test.ts` escrow auth/replay; updated `gateway.test.ts` escrow tests |
| SEC-03 | **High** | AllowanceVault | `setSellerAllowed/setSellerDenied/setAllowlistEnabled` accepted the agent itself (`_requireAgentOwnerOrOperator`): a rogue agent could undo an operator quarantine, disable its allowlist, or allowlist an attacker seller on-chain. | Owner/operator only (`_requireOwnerOrOperator`, `AllowanceVault.sol:232ff`). Seed script (owner) and remediation (operator) unaffected. | `contracts/test/AllowanceVault.t.sol::testAgentCannotEditOwnSellerLists` |
| SEC-04 | **High** | graph-engine guardrail/recompute | `POST /guardrail/check` unauthenticated and records velocity attempts → spoof a victim agent to poison velocity/trip blocks, probe trust. `POST /analytics/recompute` unauthenticated CPU DoS (PPR+Louvain). `POST /remediation/plan` unauthenticated. | Admin/service-token auth on all three; gateway guardrail client sends `x-admin-token`; dashboard plan/recompute send it; stress load-runner sends it. | `test_security.py::test_ingest_requires_admin...` (covers all three) |
| SEC-05 | **High** | gateway local ledger | `LocalLedger.settleVoucher` auto-created an escrow from any voucher (no funds ever locked), with no closed/expiry/agent-seller/sequence checks; `openEscrow` didn't debit/lock; `closeEscrow` didn't refund and wasn't idempotent-guarded. Gateway `verifyPayment` also returned valid for a nonexistent escrow. Local-ledger is the default mode. | Ledger mirrors vault semantics: escrow must exist, be open/unexpired, match agent/seller, sequence exactly +1, cumulative ≤ locked max; open debits, close refunds once; exact-settle nonce set in ledger. `verifyPayment` fails closed `ESCROW_NOT_FOUND` when lookup returned null. | `security.test.ts` unknown-escrow + sequence-gap + concurrent-duplicate tests; updated upto test opens a real escrow |
| SEC-06 | **High** | infra / compose | All ports published on `0.0.0.0` with well-known dev tokens and unlocked Anvil accounts: anyone on the LAN gets admin + chain control. | All published ports bind `127.0.0.1`; header warning; production-mode refusal of dev tokens (SEC-11) with explicit `ALLOW_DEV_TOKENS` opt-in for the loopback demo. | CI Compose config + live smoke (run `51662574153`); config refusal unit-tested (SEC-11) |
| SEC-07 | Medium | gateway payment pipeline | Guardrail (graph velocity recording + local accountant attempts/cooldown) ran **before** signature verification: garbage payloads naming a victim payer poisoned its velocity window and could trip its circuit breaker. | Reordered: payTo check → escrow lookup → cryptographic verify → graph check → reserve → nonce consume → settle. Freeze re-checked after reserve (freeze TOCTOU). | `security.test.ts::invalid signatures do not poison...` |
| SEC-08 | Medium | gateway metrics | HTTP metrics `route` label was the raw request path: unique 404 URLs created unbounded label cardinality (memory DoS) and label-value injection via quotes/newlines. | Route allowlist (`other` bucket), method allowlist, label-value escaping in `Metrics`. | `security.test.ts::metrics route label is allowlisted` |
| SEC-09 | Medium | gateway + graph DoS surface | No rate limiting anywhere; graph body size unbounded (uvicorn default); `/graph` limit up to 100000 with edges filtered in Python after loading 100k rows; `/graph/search` unbounded `q`/limit 500; `/graph/path` full-graph Dijkstra per unauthenticated request. | Per-IP fixed-window limiters both services (gateway 1200/min general, 300/min sensitive; graph 1200/300 expensive, guardrail/health/metrics exempt); graph 2 MiB body cap (413); `/graph` limit ≤10000 + SQL-side edge filtering; search `q` ≤200 chars, limit ≤100. | `security.test.ts` rate-limit; `test_security.py` body-size + events-bound |
| SEC-10 | Medium | graph trust algorithms | Sybil/trust evasion: (a) no verified/policy seed ⇒ PPR personalization fell back to uniform ⇒ everyone ~average trust; (b) `normalize_trust` scaled by node count N ⇒ junk-node inflation laundered low trust upward; (c) one verified member exempted a whole insular cluster from Sybil flagging/penalty; (d) parallel edge types stacked past the per-edge weight cap. | (a) seedless ⇒ zero trust; (b) effective N capped at 2000; (c) verified exemption requires ≥20% verified fraction (or non-low trust); (d) aggregated per-target weight cap; negative weights clamped. | `test_security.py::test_seedless_graph_has_zero_trust`, `test_normalize_trust_junk_node_inflation_capped`; existing algorithm/stress tests still pass (4+ Sybil clusters) |
| SEC-11 | Medium | secrets / defaults | Default dev admin/telemetry tokens (and operator key) accepted silently even in production mode; `GUARDRAIL_FAIL_OPEN` allowed in production; operator private key injected into gateway + graph-engine containers that never use it. | Gateway refuses production start with dev secrets or fail-open unless `ALLOW_DEV_TOKENS=true`; graph-engine same via `AEGIS_ENV=production`; loud warnings otherwise; key removed from gateway/graph compose services and no longer defaulted in gateway config. | `security.test.ts::production mode refuses default dev secrets` |
| SEC-12 | Medium | ValidationRegistry | `initialize()` callable by anyone exactly once: front-runnable between deploy and wiring to point at an attacker identity registry. | Deployer recorded in constructor; `initialize` deployer-only (`ERC8004Registries.sol:441ff`). Interface unchanged. | `Registries.t.sol::testValidationInitializeDeployerOnly` |
| SEC-13 | Medium | gateway chain ledger | `openEscrow` predicted the escrowId via pre-flight `eth_call` — races concurrent opens and can return another agent's id; concurrent operator txs race on nonce; RPC calls had no timeout (hung reservation). | Serialized send queue; escrowId parsed from `EscrowOpened` event in the mined receipt; 10 s RPC timeout. | Code inspection (no live chain in tests by design); gateway suite green |
| SEC-14 | Medium | graph ingest validation | Malformed events 500'd (`int(float(amount))` unguarded, policy atomic caps), negative amounts, far-future timestamps poisoning velocity, arbitrary `escrowId`/`sequence` strings injected into node ids, unbounded reputation values, unbounded policy files. | Per-event validation with skip-not-500; amount bounds (reputation may be negative); ts clamped to [−7d, +5m]; escrow/sequence must be digits; reputation/decimals bounds; policy file count/size caps; endpoint list caps. | `test_security.py::test_ingest_event_validation_skips_garbage` |
| SEC-15 | Medium | dashboard tokens | Admin token baked into the browser bundle via `VITE_ADMIN_TOKEN` (inherent to current design); telemetry token in WS URL (logs/history). | WS token moved to `Sec-WebSocket-Protocol: aegis-telemetry.<base64url>` (gateway echoes, still accepts headers/legacy query); bundle-token warning documented in `api.ts` + residual risk (BFF needed for prod). | `dashboard/tests/telemetry.test.ts` subprotocol tests; `security.test.ts` WS subprotocol + Origin tests |
| SEC-16 | Low | gateway verify | Voucher sequence skipping accepted (contract requires +1); escrow expiry / voucher-vs-escrow expiry unchecked; `validAfter == now` accepted (contract rejects); unbounded authorization validity window (bearer instrument); non-numeric `extra.maxAmount` threw uncaught. | `SEQUENCE_GAP`, `ESCROW_EXPIRED`, `VOUCHER_EXPIRY_EXCEEDS_ESCROW`, contract-exact validity window, 1 h max validity window, maxAmount format guard, zero-value exact rejected. | `security.test.ts` sequence-gap; existing x402 tests |
| SEC-17 | Low | AllowanceVault escrow | `openEscrow` `validBefore` unbounded: locked funds could be parked indefinitely (agent could still self-close). | `MAX_ESCROW_DURATION = 30 days` cap. | `AllowanceVault.t.sol::testOpenEscrowValidBeforeCapped` |
| SEC-18 | Low | telemetry WS | Non-constant-time token compare; no Origin check (cross-site WS hijack with known dev token); unbounded clients; slow-consumer buffering. | Hash-then-`timingSafeEqual` (shared `auth.ts`, also gateway admin), Origin allowlist when present, 100-client cap, 1 MiB buffered-amount termination. | `security.test.ts` WS tests |
| SEC-19 | Low | error leakage | Settlement/chaos/escrow/freeze errors returned raw RPC/ledger messages; graph 503/404 echoed paths/addresses/RPC URL; gateway error handler echoed `err.message` as 400; `/health` exposed graph-engine URL. | Stable reason codes + generic messages to clients; details logged server-side with correlation id; health trimmed. | Existing suites (error-shape assertions updated where needed) |
| SEC-20 | Low | misc hardening | Chaos simulator dialed the `Host` header (SSRF with admin token attached); admin token length leaked via early-exit compare; graph CORS `allow_methods/headers=["*"]`; correlation-id header reflected unsanitized (both services); remediation re-apply repeated on-chain actions; unbounded nonce/accountant/velocity/cache maps; negative `amountAtomic` slipped cap comparisons. | Host-based dialing removed (the initial loopback-only mitigation was superseded by SEC-28); constant-time compares; tightened CORS + `Vary: Origin`; correlation-id charset/length allowlist; re-apply → 409; expiry/pruning/caps on all state maps; amount/address patterns in graph models. | `test_security.py` amount/409 tests; gateway suite |
| SEC-21 | Info | EIP-712 / ECDSA | **Verified good.** MockUSDC + vault domains bind name/version/chainId/verifyingContract, recomputed per call (`MockUSDC.sol:132`, `AllowanceVault.sol:483`) — no cross-chain/cross-contract replay. Both reject high-s malleable sigs, bad `v`, zero recovery, wrong length. Gateway `isMalleable` + domain checks (network/asset/payTo/amount/vault) mirror this. Nonce replay: contract `authorizationState`, gateway atomic consume, ledger set. Voucher replay/over-claim/front-run: strict sequence+cumulative monotonicity, funds only to escrow seller — third-party submission is safe by design. EIP-3009 `transferWithAuthorization` front-running is inherent and harmless (funds to signed payee); `receiveWithAuthorization` exists for payee-only submission. | No change. | Existing forge/vitest replay+malleability tests |
| SEC-22 | Info | SQLi / FTS5 | **Verified good.** Every query parameterized (`db.py`); FTS5 MATCH built only from quoted, prefix-wildcarded alphanumeric tokens (`sanitize_fts_query`, ≤8 terms, ≤64 chars) — operators/NEAR/column filters inert. Residual cost: single-char prefix terms scan broadly; bounded by rate limit + limit cap (SEC-09). | No change beyond SEC-09 bounds. | `test_security.py` FTS/SQLi inertness tests |
| SEC-23 | Info | dashboard XSS | **Verified good.** No `dangerouslySetInnerHTML`/`innerHTML`/`eval`; node labels, diffs, props render as React text or canvas `fillText`; no user-controlled `href`s. Added CSP + `nosniff`/frame/referrer headers in nginx as defense in depth. | CSP headers in `dashboard/nginx.conf`. | `dashboard/tests/components.test.tsx`; build |
| SEC-24 | Info | spend-cap TOCTOU | **Verified good.** Gateway accountant serializes per agent with reservations counting immediately (100-concurrent test settles exactly at cap); nonce consume is synchronous-atomic; ledger/chain re-check sequence/nonce authoritatively, so concurrent duplicates settle once. Vault fixed windows can allow ~2× cap across a window boundary (documented approximation; gateway enforces exact rolling windows). | No change beyond SEC-07 ordering. | Existing concurrency tests + `security.test.ts` duplicate-settle test |
| SEC-25 | Info | secrets in repo | Dev keys/tokens are public Anvil values, clearly labelled local-only in code, `.env.example`, compose; `.env` gitignored; all Dockerfiles run non-root. | No change beyond SEC-06/11. | Inspection |
| SEC-26 | **High** | gateway implicit session payments | A payment signed by a registered session key could be accounted to the session key instead of its registered agent, and the chain path could reuse the wrong authorization signature. | Separate the response payer from the funds-owning agent; local accounting/reservation/freeze checks use the agent. Chain mode requires the vault `SessionPayment` EIP-712 proof and `reserveSessionPayment` route rather than reusing the USDC authorization. | `gateway/test/upgrades.test.ts` implicit-session balance regression; `gateway/test/session-payment.test.ts` mocked-RPC/calldata and wrong-agent signature regressions; `gateway/scripts/session-chain-smoke.mjs` live Anvil + Compose CI verify/reserve/settle/revoke with on-chain owner assertion (run `51662574153`). |
| SEC-27 | Low | gateway lock expiry | A lock TTL was calculated before an asynchronous reservation but its final timestamp used a later clock reading, allowing a few milliseconds beyond the signed session-proof expiry. | Capture the lock creation time once and cap the final `expiresAtMs` by the session-proof expiry. | `gateway/test/upgrades.test.ts::session proof expiry bounds an existing lock` |
| SEC-28 | **Medium** | gateway chaos / reverse proxy | The chaos simulator dialed a loopback request `Host` header. nginx forwards the dashboard host, so `Run normal` recursively called the dashboard instead of the gateway and returned `CHAOS_FAILED`; a crafted loopback Host could also redirect simulator requests. | Dial the gateway socket's actual local port instead of the Host header, preserving ephemeral test ports and preventing proxy/Host redirection. | `gateway/test/gateway.test.ts::uses the gateway listener port instead of a reverse-proxy Host`; live nginx browser normal-scenario check (3 allowed/0 blocked). |
| SEC-29 | Low | operational scripts | `scripts/smoke.sh`, `scripts/demo-reset.sh`, and `scripts/e2e-screenshots.py` had shebangs but mode `100644`, while the Makefile/docs invoke them directly; direct execution failed with permission denied. | Mark the scripts executable (`100755`). | Direct `./scripts/smoke.sh`, `./scripts/demo-reset.sh --dry-run`, and `bash -n` checks. |

## Residual risks (accepted, documented)

1. **Dashboard admin token in bundle** (SEC-15): anyone who can load the
   dashboard can extract `VITE_ADMIN_TOKEN` and call admin/chaos/freeze/
   remediation. Acceptable only for the loopback demo. Production needs a
   backend-for-frontend with session auth; the browser must never hold the
   admin token.
2. **Public graph reads**: `/graph`, `/graph/search`, `/graph/path`,
   `/trust/*`, `/contradictions`, `/stats`, `/metrics`, `/openapi.json`
   (both services) are unauthenticated — trust scores, topology, and
   contradiction diffs are visible to anyone who can reach the port.
   Mitigated by loopback binding + rate limits; authenticate or
   network-restrict beyond local use.
3. **Local-ledger faucet**: first-seen addresses are seeded 1,000 mUSDC in
   `local-ledger` mode, so address rotation evades per-agent caps and
   funds Sybil wallets. This is demo semantics (the Sybil simulator relies
   on it); never use local-ledger mode with real value or shared access.
4. **Operator trust**: the vault operator (gateway/remediation key) can
   freeze, tighten caps to ceilings, deny sellers, open escrows, and
   withdraw *to the agent*. Compromise of the operator key or admin token
   is compromise of the guardrail. On Anvil the operator account is
   unlocked — anyone with RPC access is the operator (hence loopback).
5. **Permissionless identity registry**: `IdentityRegistry.register` accepts
   an arbitrary `agentWallet` without proof of control (ERC-8004-style;
   seed script registers agents from the operator). Consumers must check
   token owner, not just wallet, before trusting an identity; graph
   chain-ingest merges by wallet. A signed-registration flow is future work.
6. **Reputation spam / summary cost**: `giveFeedback` is permissionless
   (fresh-address Sybil feedback is inherent; self-feedback checks only
   stop the owner/operator/wallet). `getSummary` loops all clients/entries
   — view-call gas/DoS for the caller only.
7. **Sybil evasion beyond thresholds**: conductance/density/trust cutoffs
   are heuristics. A ring that buys enough honest edges (conductance
   > 0.25), splits below size 3, or earns real seed-anchored trust evades
   flagging; `low_agent_trust` (< 0.02, unverified) and caps still bound
   damage. Louvain resolution 1.0 can merge small rings into honest
   communities.
8. **In-memory state**: gateway nonces/caps/rate limits and graph velocity
   are per-process; restarts reset windows (graph velocity re-seeds from
   SQLite attempts; gateway nonce replay after restart relies on the
   backend — chain `authorizationState` or a fresh local ledger).
   Multi-instance deployment needs shared stores.
9. **Event-buffer audit loss**: graph guardrail attempt events buffer in
   memory. Flush failures retain the batch, and overflow returns 503 rather
   than silently dropping older attempts; however, a crash before the durable
   flush can still lose unflushed attempts (velocity re-seed may undercount
   briefly).
10. **Supply chain**: base images use floating tags (`node:24-alpine`,
    `python:3.12-slim`, `ghcr.io/foundry-rs/foundry:latest`,
    `nginx:alpine`). Pin digests before any shared deployment.
11. **No TLS anywhere**: tokens and payment payloads are plaintext HTTP/WS
    on loopback. Any non-loopback deployment needs TLS termination.

## Production hardening checklist

- [ ] Real `ADMIN_TOKEN` / `TELEMETRY_TOKEN` (≥32 random bytes), rotated on
      personnel/incident change; `ALLOW_DEV_TOKENS` unset/false;
      `NODE_ENV=production`, `AEGIS_ENV=production`; `GUARDRAIL_FAIL_OPEN`
      false (enforced).
- [ ] Real operator key in a KMS/HSM or hardware signer — never the Anvil
      dev key, never in `.env` committed anywhere; separate keys for
      deployer (vault owner), operator (gateway), and remediation.
- [ ] TLS everywhere (gateway, graph-engine, dashboard, WS→WSS); HSTS at
      the proxy; CORS origins set to the real dashboard origin only.
- [ ] Dashboard behind authenticated BFF/session; no admin token in the
      browser bundle; telemetry via short-lived scoped tokens.
- [ ] Network policy: graph-engine and Anvil/RPC reachable only from
      gateway/dashboard BFF; admin endpoints IP-allowlisted or mTLS.
- [ ] Shared/persistent stores for nonces, spend accounting, rate limits
      if running >1 gateway replica; reverse-proxy rate limiting as the
      outer layer (in-app limiters are per-instance).
- [ ] Pin Docker base images by digest; scan images + dependencies
      (`npm audit`, `pip-audit`) in CI; keep Slither in CI.
- [ ] Contract deployment: verify `ValidationRegistry` initialized by
      deployer in the same runbook step; transfer vault ownership to a
      multisig; set cap ceilings conservatively; monitor
      `AgentFrozen`/`EscrowOpened`/`VoucherSettled` events.
- [ ] Backups + file permissions for the graph SQLite DB; log shipping
      with correlation ids; alert on `aegis_guardrail_blocked_total`
      spikes, rate-limit 429s, and Sybil cluster count changes.
- [ ] Re-audit after any change to auth boundaries, voucher/escrow
      semantics, or trust thresholds; keep regression tests green.

## Final execution-only verification (2026-12-24)

The following are the checks executed locally and in GitHub Actions. They
are not a claim of formal verification.

| Layer | Executed check | Result |
|---|---|---|
| contracts (local) | Temporary Forge 1.7.1 + solc 0.8.39, CI profile: `forge test --use /tmp/muse-solc-0.8.39 --offline` | **Pass:** 5 suites, 70 tests; invariant 128 runs × 64 depth / 8,192 calls, 0 reverts. This local run is not the target-Foundry check. |
| contracts (target CI) | GitHub Actions contracts job with `version: v1.11.0`, Forge format/build/test and Slither | **Pass:** exact Foundry v1.11.0 format/build/test and Slither passed in run `51662574153`. |
| gateway | Node 24.24.0: `npm run typecheck && npm run build && npm test && npm audit --omit=dev` | **Pass:** 7 files/85 tests, including the SEC-28 proxy-Host regression; typecheck/build clean; 0 production vulnerabilities. The CI Node 24 job also passed. |
| graph-engine | Standalone CPython 3.12.16: Ruff check/format, `mypy --strict app`, `pytest -q`, `pip-audit` | **Pass:** 79 tests; Ruff/format clean; strict mypy clean; 0 known vulnerabilities with setuptools 84.2.1 pinned in `requirements.txt`. Also passed on Python 3.11.2; CI Python 3.12 pytest passed. One Starlette deprecation warning remains. |
| dashboard | Node 24.24.0: `npm run typecheck && npm run build && npm test && npm audit --omit=dev` | **Pass:** 5 files/55 tests; typecheck/build clean; 0 production vulnerabilities. The CI Node 24 job also passed. One jsdom pool warning remains. |
| local aggregate | Latest per-layer suites above | **Pass:** **289/289 tests** (70 contracts + 85 gateway + 79 graph + 55 dashboard). |
| Docker / Compose | GitHub Actions image builds, Compose config checks, full `docker compose up --build -d`, live implicit-session smoke, `./scripts/smoke.sh`, and cleanup | **Pass:** all four image builds, both config validations, both live smoke flows, and cleanup passed in run `51662574153`. No local Docker-daemon claim is made. |
| live integration (non-Docker) | Anvil 1.7.1 deploy/seed; chain-mode gateway + graph; direct `./scripts/smoke.sh`; `gateway/scripts/session-chain-smoke.mjs` | **Pass:** health, policy/chain ingest, exact/upto settlement, all five chaos scenarios, timeline/approvals/session/lock metrics, and implicit-session verify/reserve/settle/revoke with on-chain owner assertion. |
| browser + nginx | Headless Chromium and standalone nginx 1.31.6 serving the production dashboard on port 5173; `scripts/fps-benchmark.py` | **Pass:** same-origin REST/WS proxies, security headers, page load, normal chaos UI flow (3 allowed/0 blocked), and a fitted 1,092-node / 1,693-edge run at **60.00 FPS over 15 seconds**, with no browser/request errors. Not a browser run inside Compose or the `nginx:alpine` image. |
| target/CI | GitHub Actions run `51662574153` on commit `6343826` | **Pass:** all configured jobs completed successfully, including Foundry v1.11.0 formatting/build/tests, Slither, Node 24, Python 3.12, Docker images, Compose config, Compose live smoke, and implicit-session chain smoke. |

The earlier stage tables in this document are historical checkpoints; this
final table supersedes their counts. ABI/interface documentation was updated
for the escrow, admin, telemetry, and seller-list changes. The implicit-session
chain path is covered by both mocked-RPC/calldata regressions and the live
Anvil/Compose smoke, including an on-chain assertion that the reservation
belongs to the registered agent rather than the session signer.


## Stage 2 upgrade audit addendum (2026-12-24)

The four Stage 2 upgrades were built adversarially and regression-tested:

- **Verify→settle double-spend (closed).** Previously a verified payment
  held no reservation, so concurrent verifies could over-commit balance
  and caps before settlement. Reservations now charge balance/caps/session
  budgets atomically at lock time in both the vault and the gateway
  ledger; settle consumes exactly once; expiry/release refunds. Tests:
  concurrent verify race, over-commit balance/caps, settle-after-expiry,
  double-settle, release-then-settle, duplicate paymentRef, locked-nonce
  and locked-wallet bypass attempts (forge + vitest). Residual: exact
  reservations are an accounting lock on the agent wallet (EIP-3009 binds
  payTo=seller, so funds cannot be pulled into the vault without a second
  signature); an agent moving wallet funds away starves settlement, which
  fails closed and releases the lock. `reserveFunds`/voucher-delta locks
  are hard locks.
- **Retry/replay double-charge (closed).** Idempotency keys dedupe
  concurrent retries to one execution, replay stored responses without
  re-charging, and 409 on key reuse with a different payload. HITL 202s
  are deliberately not stored so post-approval retries settle. Residual:
  gateway idempotency/lock/session/HITL stores are in-memory per instance
  (vault mirrors locks/policies/holds on-chain in chain mode); a gateway
  restart loses queue/idempotency state — production needs a shared store.
- **Session-key scope escalation (closed).** Session keys are scoped to
  sellers/tools with call/spend/expiry budgets enforced on-chain and in
  the gateway; the key cannot register/revoke itself; smuggled scope
  fields are rejected (`SESSION_SCOPE_ESCALATION`); gateway proofs bind
  the payment fingerprint, seller, amount, and tool, and replay is
  bounded by that fingerprint plus the proof `validBefore` window — the
  gateway proof carries no nonce. The single-use nonce exists only in
  the on-chain `reserveSessionPayment` signature. Tests:
  expired, wrong seller/tool, call/spend exhaustion, revoked, escalation,
  signed-payment replay.
- **HITL approval races / unauthorized approvers (closed).** Approve,
  reject, and timeout share an atomic exactly-one-terminal claim;
  unauthorized approvers are rejected (admin token + optional
  `HITL_APPROVER_TOKEN`); every decision is audit-logged with actor and
  reason. Approval windows are capped by authorization validity so an
  approval cannot outlive the payment authorization it releases.
- **Timeline replay integrity.** Snapshot reconstruction is deterministic
  replay of an append-only mutation log (no-op suppression, dedupe keys,
  idempotent re-seed, legacy backfill without inventing history). Reads
  are public like `/graph` and rate-limited in the expensive bucket;
  invalid timestamps 422. Cold snapshot at stress scale ~0.5s (Louvain
  recompute), cached revisits 25–75ms.

Earlier stage checkpoints are historical, not the final verification result.
See **Final execution-only verification** below for the
current executed counts and explicit not-run limitations. OpenAPI re-export:
gateway 29 paths, graph-engine 24 paths.

## Audit-pass addendum (2026-12-24)

Fixes from the follow-up audit pass, with regression tests in each layer:

- **Vault refund window (fixed).** Escrow/reservation refunds are
  windowed so a refund cannot race or front-run an in-flight settlement:
  the unspent remainder becomes refundable only under the documented
  caller/expiry rules (after `validBefore`/reservation expiry anyone may
  close/release; before that only the authorized callers), and a pending
  reservation still blocks escrow close. Refunds of caps/session charges
  on release/expiry are unchanged.
- **`settleReservation` caller (fixed).** Settling a reservation is no
  longer callable by any third party; it is restricted to authorized
  callers, so an outsider cannot force settlement timing (e.g. ahead of
  a HITL decision or freeze) on someone else's lock.
- **`upto` exact delta (fixed).** Voucher settlement transfers and
  charges exactly the delta between the new cumulative amount and the
  amount already settled on the escrow — not the full cumulative amount
  and not the quoted maximum — in both the vault and the gateway ledger.
- **Deployments fallback (fixed).** Contract-address resolution is:
  explicit non-empty, non-zero `*_ADDRESS` env var wins; otherwise the
  address is read from `DEPLOYMENTS_PATH` (`deployments/local.json`);
  the gateway then falls back to its deterministic first-deployment
  defaults. `.env.example` no longer pins zero addresses and compose
  passes unset addresses through empty, so neither shadows the
  deployments file.
- **Reputation chain ingest (fixed).** `POST /ingest/chain` now reads
  ReputationRegistry state for known agents and records it in the graph
  (the `reputation` count reflects real reads) instead of reporting a
  stub zero.
- **Remediation partial failure (fixed).** `POST /remediation/apply`
  reports a partial failure as a partial failure: actions that landed
  are listed (with tx hashes where on-chain), actions that failed are
  reported with their errors, and the contradiction is not marked
  resolved on the back of a half-applied plan.
- **Session-proof replay wording (corrected).** Earlier text claimed
  gateway session proofs use single-use nonces. They do not: gateway
  proof replay is bounded by the payment fingerprint and the proof
  `validBefore` window. The single-use nonce is only in the on-chain
  `reserveSessionPayment` signature.
- **Infra scoping (fixed).** Compose no longer injects `.env` wholesale
  (`env_file`) into graph-engine/gateway, so `OPERATOR_PRIVATE_KEY`
  never reaches either process; both submit via `eth_sendTransaction`
  from the operator's unlocked Anvil account and do not need the key in
  chain mode. Unset contract addresses pass through empty (deployments
  fallback above), ports remain loopback-only, Slither in CI now fails
  on high findings, and CI validates `docker compose config` with and
  without `.env.example` copied to `.env`.
