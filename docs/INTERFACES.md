# AegisGraph — Cross-Layer Interface Contract (authoritative)

Every layer MUST match this file exactly. If a layer needs a change, it updates
this file in the same change and notes it in PROGRESS.md.

## Topology & ports
| Service | Port | Notes |
|---|---|---|
| Anvil chain | 8545 | chainId 31337, CAIP-2 `eip155:31337` |
| graph-engine (FastAPI) | 8000 | REST + `/metrics` + `/openapi.json` + `/docs` |
| gateway (Express) | 4021 | REST + WS `ws://<host>:4021/ws/telemetry` + `/metrics` |
| dashboard (Vite dev / nginx in compose) | 5173 | talks to gateway + graph-engine from browser |

CORS: gateway and graph-engine allow origins `http://localhost:5173`,
`http://127.0.0.1:5173` (configurable via `CORS_ORIGINS`, comma-separated).
WebSocket telemetry requires token `TELEMETRY_TOKEN`
(default dev value `aegis-dev-telemetry-token`, MUST be overridden in prod).
Browser clients pass it in the `Sec-WebSocket-Protocol` header as
`aegis-telemetry.<base64url(token)>` (never in the URL); non-browser clients
may use `x-telemetry-token`/`Authorization: Bearer` headers (`?token=` is
still accepted for local tooling). A present `Origin` must be in the CORS
allowlist. Unauthenticated WS upgrades are rejected 401.

## Shared env vars
`CHAIN_ID=31337`, `RPC_URL=http://127.0.0.1:8545`,
`MOCK_USDC_ADDRESS`, `IDENTITY_REGISTRY_ADDRESS`, `REPUTATION_REGISTRY_ADDRESS`,
`VALIDATION_REGISTRY_ADDRESS`, `ALLOWANCE_VAULT_ADDRESS`,
`GRAPH_ENGINE_URL=http://127.0.0.1:8000`, `GATEWAY_URL=http://127.0.0.1:4021`,
`SETTLEMENT_MODE=local-ledger|chain` (default `local-ledger`: deterministic
in-memory settlement ledger for zero-wiring local demo; `chain` submits real
EIP-3009/voucher txs to Anvil via JSON-RPC from unlocked dev accounts),
`OPERATOR_PRIVATE_KEY` (Anvil account 0 dev key only, never a real key),
`ADMIN_TOKEN` (guards remediation/chaos/freeze endpoints, graph-engine
ingest/recompute/guardrail-check, and operator escrow-open; dev default
`aegis-dev-admin-token`), `TELEMETRY_TOKEN` as above. Production mode
(`NODE_ENV=production` gateway / `AEGIS_ENV=production` graph-engine)
refuses default dev tokens unless `ALLOW_DEV_TOKENS=true` (local loopback
demo only). `.env.example` ships the demo values (`ALLOW_DEV_TOKENS=true`,
`SETTLEMENT_MODE=chain` against local Anvil) and is compose-safe as-is;
production flips `ALLOW_DEV_TOKENS=false` with real tokens/RPC/addresses
(`local-ledger` is a no-chain demo mode, never production).
Gateway-only: `GATEWAY_PORT=4021` (`PORT` alias), `HOST` (local
`127.0.0.1`; compose `0.0.0.0` inside the container, published loopback),
`OPERATOR_ADDRESS` (Anvil acct0; also read by graph-engine remediation),
`SELLER_ADDRESS` (Anvil acct2, quoted payTo), `PER_TX_CAP_USD=1.0`,
`HOURLY_CAP_USD=5.0`, `DAILY_CAP_USD=20.0`, `VELOCITY_LIMIT_PER_MIN=20`,
`VELOCITY_COOLDOWN_MS=60000`, `MAX_PRICE_USD=1.0`,
`RATE_LIMIT_PER_MIN=1200`, `SENSITIVE_RATE_LIMIT_PER_MIN=300`,
`GRAPH_TIMEOUT_MS=2000`, `GUARDRAIL_FAIL_OPEN=false`, plus the Stage 2
vars below (`HITL_AMOUNT_THRESHOLD_ATOMIC` overrides the USD threshold
when set). Graph-engine-only: `POLICIES_DIR`, `GRAPH_DB_PATH` (takes
precedence over `DB_PATH`; `AEGIS_DB_PATH`/`DATABASE_PATH` aliases),
`LOG_LEVEL=INFO`, `MAX_BODY_BYTES=2097152`.
Contract-address resolution: an explicit non-empty, non-zero
`*_ADDRESS` env var wins; otherwise the address is read from
`DEPLOYMENTS_PATH` (`deployments/local.json`); the gateway then falls
back to its deterministic first-deployment defaults. Zero addresses must
not be pinned in `.env`/compose — they shadow the deployments file, so
`.env.example` leaves the variables commented out and compose passes
unset addresses through empty. `OPERATOR_PRIVATE_KEY` is used only by
the anvil deploy/seed step and local `make seed`; gateway and
graph-engine submit via `eth_sendTransaction` from the unlocked
`OPERATOR_ADDRESS` account and do not receive the key (compose uses
explicit per-service `environment:`, not `env_file`).
Anvil dev accounts: acct0 `0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266`
(operator/deployer), acct1 `0x70997970C51812dc3A010C7d01b50e0d17dc79C8`
(normal agent), acct2 `0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC` (seller),
acct3 `0x90F79bf6EB2c4f870365E785982E1f101E93b906` (rogue),
acct4 `0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65` (attacker payTo).
These are public Anvil/Hardhat dev keys — local only.

## x402 v2 wire format (gateway)
Headers are Base64(JSON), UTF-8, no line breaks:
- `PAYMENT-REQUIRED` on HTTP 402, also honoured request header `Prefer: x402`.
- `PAYMENT-SIGNATURE` on client retry.
- `PAYMENT-RESPONSE` on HTTP 200 after settlement.

PaymentRequired object:
```json
{"x402Version":2,"error":"PAYMENT_REQUIRED",
 "resource":{"url":"http://localhost:4021/api/market-alpha","description":"...","mimeType":"application/json"},
 "accepts":[{"scheme":"exact","network":"eip155:31337","amount":"2000",
   "asset":"<MockUSDC address>","payTo":"0x3C44...","maxTimeoutSeconds":60,
   "extra":{"name":"Mock USD Coin","version":"2","assetTransferMethod":"eip3009"}}]}
```
`amount` is a decimal string of atomic units (USDC 6dp; $0.002 = "2000").
`upto` accepts entries add `"scheme":"upto"` and
`extra:{"name":"Mock USD Coin","version":"2","assetTransferMethod":"voucher","vault":"<AllowanceVault address>","maxAmount":"<atomic string>"}`.

PaymentPayload (PAYMENT-SIGNATURE):
```json
{"x402Version":2,
 "resource":{...same as required...},
 "accepted":{...the chosen accepts entry, verbatim...},
 "payload":{"signature":"0x<65-byte EIP-712 sig>",
   "authorization":{"from":"0x...","to":"0x...","value":"2000",
     "validAfter":"0","validBefore":"<unix>","nonce":"0x<32-byte hex>"}}}
```
For `upto`, payload is
`{"signature":"0x...","voucher":{"agent":"0x...","seller":"0x...","escrowId":"<uint string>","sequence":"<uint string>","cumulativeAmount":"<atomic string>","validBefore":"<unix>"}}`
where signature is EIP-712 over the voucher (domain: name `AegisAllowanceVault`,
version `1`, chainId, verifyingContract = vault).

SettlementResponse (PAYMENT-RESPONSE):
```json
{"success":true,"transaction":"0x<hash or local-ledger id>","network":"eip155:31337","amount":"2000","payer":"0x..."}
```

Facilitator endpoints (gateway):
- `GET /supported` → `{"kinds":[{"x402Version":2,"scheme":"exact","network":"eip155:31337","extra":{...}},{"x402Version":2,"scheme":"upto","network":"eip155:31337","extra":{...}}],"extensions":[],"signers":{"eip155:31337":["0xf39F..."]}}`
- `POST /verify` body `{"paymentPayload":{...},"paymentRequirements":{...accepts entry...}}`
  → `{"isValid":bool,"invalidReason":string|null,"invalidMessage":string|null,"payer":string|null,"extensions":{},"extra":{}}`
- `POST /settle` same body →
  `{"success":bool,"transaction":string|null,"network":"eip155:31337","amount":string|null,"payer":string|null,"errorReason":string|null,"errorMessage":string|null,"extensions":{}}`

Paid APIs (gateway): `GET /api/market-alpha` $0.002 exact+upto,
`GET /api/contract-audit` $0.010 exact+upto, `GET /api/deep-scrape` $0.005
exact+upto. Unpaid → 402 + PAYMENT-REQUIRED. Paid+allowed → 200 + data +
PAYMENT-RESPONSE. Guardrail-blocked → 403 JSON
`{"error":"GUARDRAIL_BLOCKED","reasons":["..."],"correlationId":"..."}`.
Price-spike chaos seller: `GET /api/chaos/price-spike` (admin token) toggles
market-alpha price to $45.00 (amount "45000000") until toggled back.

MCP: gateway `POST /mcp` JSON-RPC 2.0 supporting `initialize`, `tools/list`,
`tools/call`. Tools: `market_alpha`, `contract_audit`, `deep_scrape`, each
with `inputSchema` and `_meta:{"x402":{"priceUsd":"0.002","schemes":["exact","upto"],"network":"eip155:31337","endpoint":"/api/market-alpha"}}`.
`tools/call` without payment returns result with `isError:true` and
`structuredContent.paymentRequired` = the PaymentRequired object; with
`params._meta.paymentSignature` (base64) it settles and returns data.

Escrow open (gateway): `POST /escrows`
`{"agent","seller","maxAmount","validBefore","nonce","signature"}` → 201
`{"escrowId",...}`. Opening locks the agent's vault balance, so it requires
the agent's EIP-712 `OpenEscrow(address agent,address seller,uint256
maxAmount,uint256 validBefore,bytes32 nonce)` signature (vault domain,
single-use nonce) or the admin token. `validBefore` ≤ now+30d.

Chaos/simulators (gateway, admin token header `x-admin-token`):
`POST /chaos/normal`, `POST /chaos/rogue-loop`, `POST /chaos/rogue-injection`,
`POST /chaos/price-spike`, `POST /chaos/sybil-ring` → each runs the scenario
against the gateway's own APIs and returns a JSON report
`{"scenario":string,"attempts":n,"allowed":n,"blocked":n,"blocksByReason":{},"details":[...]}`.
Also runnable as CLI: `npm run simulate -- <scenario>`.

Telemetry WS messages: `{"type":"payment.required"|"payment.verified"|"payment.settled"|"guardrail.blocked"|"voucher.accumulated"|"batch.settled"|"agent.frozen"|"chaos.report","ts":"<ISO>","correlationId":"...","data":{...}}`.
Decoded header objects are included in `data` (`paymentRequired`,
`paymentPayload` with signature truncated to first 18 chars, `settlement`).

Gateway admin: `POST /admin/freeze` `{"agent":"0x..."}` and
`POST /admin/unfreeze`, `POST /admin/settle-batch` `{"escrowId":"1"}` —
admin token required; freeze also forwards to graph-engine quarantine and,
in chain mode, calls `AllowanceVault.freezeAgent`.
`GET /admin/state` → agents, spend windows, voucher escrows, counters
(admin token). `GET /health` → `{"status":"ok","service":"gateway",...}`.

Guardrail pre-flight (gateway → graph-engine, after signature verification
so garbage payloads cannot poison velocity state; admin-token authenticated
service-to-service): `POST {GRAPH_ENGINE_URL}/guardrail/check`
body `{"agent":"0x...","seller":"0x...","amountAtomic":"2000","resourceUrl":"...","correlationId":"..."}`
→ `{"allowed":bool,"reasons":[string],"agentTrust":number,"sellerTrust":number,"sybilFlag":bool,"velocityAnomaly":bool,"contradictions":n,"riskDistance":number|null}`.
Gateway fails CLOSED (blocks) if graph-engine is unreachable, unless
`GUARDRAIL_FAIL_OPEN=true` (dev only, default false). Gateway additionally
enforces its own atomic rolling caps (per-tx $1.00 default, hourly $5,
daily $20, configurable) with serialized accounting per agent.

## graph-engine REST
- `GET /health`, `GET /metrics` (Prometheus text), `GET /openapi.json`, `/docs`.
- `POST /ingest/policies` `{"path":"/policies"}` (default from `POLICIES_DIR`,
  admin token, path confined to the policies root)
  → counts. `POST /ingest/events` `{"events":[{...}]}` payment/reputation/
  validation/agent-card events → counts (admin token; ≤1000 events).
  `POST /ingest/chain` reads vault/registry state via RPC when addresses
  configured → counts or 503 detail (admin token). This includes
  ReputationRegistry state for known agents; the `reputation` count
  reflects real reads, not a stub.
- `GET /graph?limit=1000&types=Agent,Seller` →
  `{"nodes":[{"id","type","label","props":{},"trust":number|null,"sybil":bool,"cluster":int|null}],"edges":[{"id","source","target","type","weight","props":{}}]}`
- `GET /graph/search?q=...&limit=50` FTS5, sanitized → `{"results":[{node...,"rank":number}]}`
- `GET /graph/node/{id}` → node + inbound/outbound edges + trust + cluster.
- `GET /graph/path?from=<id>&to=<id>` → `{"path":[ids],"distance":number|null}`
- `POST /analytics/recompute` (admin token) → `{"nodes":n,"edges":n,"sybilClusters":[...],"durationMs":n}`
  (PageRank + Louvain + contradiction scan).
- `GET /trust/{address}` → `{"address","trust","sybil","cluster","riskDistance"}`
- `POST /guardrail/check` (above, admin token). Records the attempt for velocity analysis.
- `GET /contradictions?status=open` →
  `{"contradictions":[{"id","kind","severity","title","expected":{},"actual":{},"diff":string,"nodeIds":[],"status","createdAt"}]}`
  kinds: `policy_contract_drift|endpoint_mismatch|orphaned_reference|reputation_behavior`.
- `POST /remediation/plan` `{"contradictionId":n}` (admin token) →
  `{"contradictionId","actions":[{"type":"tighten_cap|quarantine_seller|freeze_agent|update_endpoint|remove_orphan","target","params":{},"diff":string}],"diff":string}`
- `POST /remediation/apply` `{"contradictionId":n}` admin token →
  `{"applied":[...],"onChain":bool,"txHashes":[],"status":"resolved"}`.
  On-chain actions use JSON-RPC `eth_sendTransaction` from operator account
  when RPC+addresses configured; otherwise recorded as local actions with
  `onChain:false` (never faked as on-chain). Partial failure is reported
  as such: actions that landed are listed (with tx hashes), failed
  actions carry their errors, and the contradiction is not marked
  `resolved` on a half-applied plan.
- `POST /admin/quarantine` `{"seller":"0x..."}` / `POST /admin/freeze`
  `{"agent":"0x..."}` admin token.
- `POST /stress/seed` `{"nodes":1000,"events":5000,"seed":42}` admin token →
  deterministic synthetic graph incl. Sybil rings + contradictions; returns counts.
- `GET /stats` → node/edge counts by type, open contradictions, sybil clusters.

Node ids: `agent:0x<lowercase addr>`, `seller:0x...`, `policy:<slug>`,
`rule:<slug>`, `endpoint:<slug>`, `voucher:<escrowId>:<sequence>`,
`contradiction:<id>`. Node types: Policy, ContractRule, Agent, Seller,
Endpoint, Voucher, Contradiction. Edge types: GOVERNS, PAYS, ENDORSES,
EXPOSES, CONTRADICTS, DEPENDS_ON.

## Contracts (Solidity 0.8.39, Foundry)
Files: `contracts/src/MockUSDC.sol`, `contracts/src/ERC8004Registries.sol`
(IdentityRegistry, ReputationRegistry, ValidationRegistry),
`contracts/src/AllowanceVault.sol`. ABIs exported to `contracts/abi/*.json`
(plain ABI arrays). Deploy script `contracts/script/Deploy.s.sol`, seed
`contracts/script/Seed.s.sol`; both write/read
`contracts/deployments/local.json`:
`{"chainId":31337,"mockUsdc":"0x...","identityRegistry":"0x...","reputationRegistry":"0x...","validationRegistry":"0x...","allowanceVault":"0x..."}`.

Key signatures (exact):
- MockUSDC: `name()`="Mock USD Coin", `symbol()`="mUSDC", `decimals()`=6,
  ERC-20 + `mint(address,uint256)`, `DOMAIN_SEPARATOR()`,
  `transferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,bytes signature)`,
  `authorizationState(address,bytes32) returns (bool)`,
  `receiveWithAuthorization(...)` same params. EIP-712 domain
  name "Mock USD Coin", version "2". Typehash for
  `TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)`.
- IdentityRegistry (ERC-721 "Aegis Agent Identity"/"AGENT"):
  `register(string agentURI,address agentWallet) returns (uint256 agentId)`,
  `agentURI(uint256)`, `agentWallet(uint256)`, `setAgentWallet(uint256,address)`,
  `setAgentURI(uint256,string)`, `totalAgents()`,
  `globalRegistryId() returns (string)` = `eip155:<chainId>:<address>`.
- ReputationRegistry: `constructor(address identityRegistry_)`,
  `giveFeedback(uint256 agentId,int128 value,uint8 valueDecimals,string tag1,string tag2,string endpoint,string feedbackURI,bytes32 feedbackHash)`,
  `getFeedback(uint256 agentId,address client,uint64 index)`,
  `feedbackCount(uint256 agentId,address client)`,
  `getSummary(uint256 agentId,address[] clients,string tag1,string tag2) returns (uint64 count,int128 summaryValue,uint8 summaryValueDecimals)`,
  `revokeFeedback(uint256 agentId,uint64 index)`. Reverts for owner/operator
  self-feedback, valueDecimals>18, unknown agentId.
- ValidationRegistry: `initialize(address identityRegistry_)`,
  `getIdentityRegistry() returns (address)`,
  `requestValidation(uint256 agentId,address validator,string requestURI,bytes32 requestHash) returns (bytes32 requestId)`,
  `submitValidation(bytes32 requestId,bool passed,string responseURI,bytes32 responseHash)`,
  `getValidation(bytes32 requestId)`.
- AllowanceVault: `constructor(address usdc_,address operator_)`,
  `configureAgent(address agent,uint256 perTxCap,uint256 hourlyCap,uint256 dailyCap)`,
  `setSellerAllowed(address agent,address seller,bool allowed)`,
  `setSellerDenied(address agent,address seller,bool denied)`,
  `freezeAgent(address agent)`, `unfreezeAgent(address agent)`,
  `isFrozen(address)`, `deposit(address agent,uint256 amount)` (pulls USDC),
  `withdraw(address agent,uint256 amount)` (owner/operator, unfrozen or operator),
  `settleExact(address agent,address seller,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,bytes signature)`,
  `openEscrow(address agent,address seller,uint256 maxAmount,uint256 validBefore) returns (uint256 escrowId)`,
  `settleVoucher(uint256 escrowId,uint64 sequence,uint256 cumulativeAmount,uint256 validBefore,bytes signature)`,
  `closeEscrow(uint256 escrowId)`,
  `setTrustTierCap(address agent,uint256 perTxCap,uint256 hourlyCap,uint256 dailyCap)`
  (operator-only; can only tighten vs owner-set ceilings). Seller
  allow/deny lists and the allowlist toggle are owner/operator-only (the
  agent must not edit its own guardrails). `openEscrow` `validBefore` is
  capped at now+30 days. `ValidationRegistry.initialize` is deployer-only.
  `agentState(address) returns (uint256 balance,uint256 perTxCap,uint256 hourlyCap,uint256 dailyCap,bool frozen,uint256 spentLastHour,uint256 spentLastDay)`,
  `escrowState(uint256) returns (address agent,address seller,uint256 maxAmount,uint256 settledAmount,uint64 lastSequence,uint256 validBefore,bool closed)`.
  Voucher EIP-712 type:
  `Voucher(address agent,address seller,uint256 escrowId,uint64 sequence,uint256 cumulativeAmount,uint256 validBefore)`,
  domain name "AegisAllowanceVault", version "1".
  Rolling windows: on-chain approximation via window start + spent counters
  that reset after 1h/24h (documented), plus per-tx cap; gateway enforces
  exact rolling windows off-chain. ReentrancyGuard + CEI everywhere;
  only operator or agent-owner roles as documented per function.

## Dashboard
React+TS+Vite+Tailwind+D3. Browser API URLs default to same-origin
`/gateway` and `/graph-engine`; explicit `VITE_GATEWAY_URL` and
`VITE_GRAPH_URL` absolute URLs remain supported for legacy deployments.
Vite dev/preview proxies target loopback ports 4021/8000, while Compose
nginx proxies to `gateway:4021` and `graph-engine:8000`. Telemetry tokens
use `Sec-WebSocket-Protocol`, never a URL query parameter. `VITE_TELEMETRY_TOKEN`
and `VITE_ADMIN_TOKEN` use the dev defaults matching above.
Panels: Graph (canvas+worker force layout, search via graph-engine FTS,
type filters, Sybil hull toggle, click node → detail + path highlight),
Contradictions (diff inspector + Apply Self-Heal), Telemetry (live WS wire
log, budget bars from gateway /admin/state, voucher progress, Freeze/Settle
buttons), Chaos (5 scenario buttons + reports), Approvals (HITL queue + audit log,
pending badge). Graph panel embeds the time-travel timeline scrubber
(play/pause/speed/step/Live, snapshot + diff vs previous/live). Shortcuts
`/ f Esc 1-5`.
ARIA roles/labels/live regions throughout.

## Policies seed data (/policies)
Markdown policies with machine-readable front-matter-ish blocks the engine
parses: lines `key: value` inside ```aegis-policy fenced blocks, e.g.
`agent: 0x...`, `per_tx_cap_usd: 0.50`, `hourly_cap_usd: 5.00`,
`daily_cap_usd: 20.00`, `allowed_seller: 0x...`, `denied_seller: 0x...`,
`endpoint: https://...`, `governs: rule-slug`. Agent cards JSON in
`/policies/agents/*.json` with `agentId`, `name`, `wallet`, `endpoints[]`,
`registry` (CAIP-style). Deliberate contradictions: one policy cap tighter
than on-chain/seeded cap, one stale endpoint, one orphaned reference, one
high-reputation Sybil agent.


## Stage 2 upgrades (fund-locking, session keys, replay, HITL)

### Atomic verify→settle fund-locking + idempotency (contracts + gateway)
- `AllowanceVault` reservations: states `Active/Held/Settled/Released`
  with expiry. `reserveFunds` hard-locks vault balance (debit);
  `reserveVoucher` locks the next escrow delta (blocks direct
  `settleVoucher`/`closeEscrow` racing it); `reserveExact` validates the
  EIP-3009 signature/window/nonce on-chain and locks the amount against
  wallet balance + caps, storing the authorization for exactly-once
  `settleReservation` (restricted to authorized callers, not any third
  party). Caps and session budgets are charged at
  reservation time; release/expiry refunds balance, caps, and session
  charge. Escrow/reservation refunds are windowed so a refund cannot
  race an in-flight settlement (after `validBefore`/expiry anyone may
  close/release; before that only authorized callers; a pending
  reservation blocks escrow close). `upto` settlement transfers/charges
  exactly the delta over the escrow's already-settled cumulative amount.
  Duplicate `paymentRef` rejected while active/held/settled; a
  locked nonce cannot settle outside its reservation; direct
  `settleExact` cannot spend wallet funds under lock. Held = HITL
  escrow: `approveReservation` (owner/operator) → Active,
  `rejectReservation`/expiry → refund. Exact reservations are an
  accounting lock on the agent wallet (EIP-3009 binds payTo=seller);
  settlement fails closed and releases if wallet funds move away.
- Gateway: `POST /verify` is stateful — crypto verify → session proof →
  graph guardrail → session charge → rolling-cap reservation → nonce
  consume → ledger/vault lock; returns
  `extra.{lockId,lockExpiresAt,hitlPending,approvalId}`. `POST /settle`
  consumes the lock exactly once (expired/released →
  `LOCK_EXPIRED`/`LOCK_RELEASED`); direct settle without prior verify
  locks+settles atomically. Paid APIs/MCP lock+settle in one call.
  Lock TTL `PAYMENT_LOCK_TTL_MS=120000`, capped by authorization
  validity (30s skew margin); sweeper expires stale locks and refunds.
- Idempotency: `Idempotency-Key` header or `idempotencyKey`
  body/`_meta` on `/verify`, `/settle`, paid APIs, MCP. Same
  key+payload replays the stored response (`Idempotent-Replay: true`,
  no re-charge); same key+different payload → 409
  `IDEMPOTENCY_KEY_CONFLICT`; concurrent same-key dedupes to one
  execution. HITL 202s are not stored. `IDEMPOTENCY_TTL_MS=3600000`.
- Metrics: `aegis_locks_total{result,scheme,reason}`,
  `aegis_locks_active`, `aegis_idempotency_total{result,scope}`.

### Ephemeral task-scoped session keys (contracts + gateway)
- Vault: `registerSessionKey(agent, sessionKey, sellers[], toolHashes[],
  maxCalls, maxSpend, expiresAt)` (owner/operator/agent; the session
  key itself cannot register/revoke), instant `revokeSessionKey`,
  `checkSessionKey` reason codes 0–8, enforcement+charge in every
  reserve path (`reserveFundsWithSession`,
  `reserveExactWithSession`/`reserveVoucherWithSession`,
  `reserveSessionPayment` authorized by the session key's own EIP-712
  signature with single-use nonce).
- Gateway admin: `POST/GET /admin/session-keys`,
  `GET/DELETE /admin/session-keys/:id`,
  `POST /admin/session-keys/:id/revoke` (admin token; gateway-generated
  key returned once; chain mode registers/revokes on-chain
  fail-closed). Payments present `x-session-id` /
  `x-session-signature` / `x-session-valid-before` (or body/`_meta`
  fields); the EIP-712 proof binds payment fingerprint, seller,
  amount, tool, and replay is bounded by that fingerprint plus the
  proof `validBefore` window — the gateway proof has no nonce; the
  single-use nonce exists only in the on-chain `reserveSessionPayment`
  signature. Scope/call/spend/expiry/revocation enforced atomically
  on every session payment; smuggled scope fields →
  `SESSION_SCOPE_ESCALATION`; `SESSION_KEY_REQUIRED=true` enforces a
  session on every payment. Metric:
  `aegis_session_denied_total{reason}`.

### HITL step-up approval queue (gateway + dashboard + vault escrow)
- Threshold by amount (`HITL_AMOUNT_THRESHOLD_USD=0.50`,
  `HITL_AMOUNT_THRESHOLD_ATOMIC` override, 0=off) and/or agent-trust
  band (`HITL_MIN_AGENT_TRUST=0`). Payment locks Held and returns 202
  `APPROVAL_REQUIRED` (paid API) / 202 with `extensions.approvalId`
  (`/settle`) / MCP `approvalRequired`.
- Queue API (admin token; optional `HITL_APPROVER_TOKEN`,
  `x-approver-id` audited): `GET /admin/approvals`,
  `GET /admin/approvals/:id`, `POST /admin/approvals/:id/approve|reject`,
  `GET /admin/approvals/audit`. Atomic exactly-one-terminal claim
  shared by approve/reject/timeout sweeper (`HITL_TTL_MS=900000`,
  `HITL_SWEEP_MS=1000`; auto-reject+refund). Approval window capped so
  approve+settle fit inside authorization validity. Audit log records
  who/when/reason; WS events `hitl.pending/approved/rejected/timeout`
  (plus `payment.locked/lock_released`,
  `session.denied/issued/revoked`, `idempotency.conflict`). Metrics:
  `aegis_hitl_decisions_total{decision,reason}`,
  `aegis_hitl_queue_depth`. Dashboard Approvals panel (shortcut 5)
  polls the queue, 1-click approve/reject with optional reason,
  countdown, audit view, nav badge.

### Time-travel incident replay (graph-engine + dashboard)
- Append-only `timeline_log(ts, kind, entity_id, payload, dedupe_key)`
  in SQLite; every node/edge/contradiction mutation logs full
  post-mutation state, so snapshot at T = deterministic replay of rows
  `ts<=T` + analytics recompute (PPR/Louvain/Sybil) on the
  reconstructed graph. Bounded LRU snapshot cache keyed by
  `(T, timeline version at T)`. Legacy DBs backfill from `created_at`.
- Public reads (same pattern as `/graph`), rate-limited expensive
  bucket; timestamps ISO-8601 UTC ms + epoch-ms fields; inputs accept
  ISO or epoch ms/s; invalid or `from>to` → 422.
  `GET /timeline/range` → `{minTs,maxTs,minTsMs,maxTsMs,eventCount,timelineEntries}`;
  `GET /timeline/snapshot?at=` → `{at,atMs,nodes,edges,trust,sybilClusters,contradictions,counts}`
  (node/edge shapes identical to `GET /graph`; contradictions open as
  of T); `GET /timeline/diff?from=&to=` →
  `{addedNodes,removedNodes,addedEdges,removedEdges,trustDeltas,newContradictions,resolvedContradictions,newSybilClusters}`;
  `GET /timeline/events?from=&to=&limit=` → chronological merged
  payment + mutation events.
- `POST /stress/seed` now stamps a deterministic 12h incident history
  (honest growth → Sybil rings form hourly → rogue attack → findings
  at incident end) and returns `rogueAgent, attackerSeller,
  timelineStart/End, ringFormationStart, rogueAttackStart`.
- Metrics: `aegis_timeline_requests_total{endpoint}`,
  `aegis_timeline_latency_seconds`. Dashboard timeline scrubber:
  slider, play/pause, 0.5x/1x/2x/4x (1x = full range in 60s), step,
  Live exit, diff vs previous/live, events-in-window, ARIA live
  timestamp.
