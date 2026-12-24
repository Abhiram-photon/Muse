# AegisGraph Gateway

TypeScript + Express x402 v2 facilitator / paid APIs / MCP / guardrail firewall,
per `docs/INTERFACES.md`. Port 4021, network `eip155:31337`.

```bash
npm install
npm run typecheck
npm test
npm run build && npm start          # or: npm run dev
npm run simulate -- normal          # normal|rogue-loop|rogue-injection|price-spike|sybil-ring
npm run simulate -- normal --fail-open   # standalone demo without graph-engine (dev only)
```

Key env (all optional; numeric values are range/integer validated at
startup and invalid values fail fast):

| Var | Default | Meaning |
|---|---|---|
| `HOST` / `GATEWAY_PORT` (`PORT` fallback) | `0.0.0.0` / `4021` | Listen address/port |
| `CHAIN_ID` | `31337` | EVM chain id (`network` is `eip155:<CHAIN_ID>`) |
| `SETTLEMENT_MODE` | `local-ledger` | `local-ledger` or `chain` |
| `RPC_URL` | `http://127.0.0.1:8545` | Chain-mode JSON-RPC endpoint |
| `MOCK_USDC_ADDRESS` / `ALLOWANCE_VAULT_ADDRESS` | deployments file, then deterministic Anvil defaults | Contract addresses; a zero/unset value falls back to `DEPLOYMENTS_PATH` JSON (`mockUsdc`/`allowanceVault` keys), then the fresh-Anvil defaults. Chain mode refuses to start if an address is still zero |
| `DEPLOYMENTS_PATH` | repo `contracts/deployments/local.json` if present | Deployments JSON consulted for the two addresses above |
| `OPERATOR_ADDRESS` | Anvil acct0 | Chain-mode sender (unlocked account); also the session-key collision check's owner/operator |
| `OPERATOR_PRIVATE_KEY` | unset | Only used to refuse the public dev key in production; chain txs use the unlocked operator account |
| `SELLER_ADDRESS` | Anvil acct2 | `payTo` for paid APIs/MCP |
| `GRAPH_ENGINE_URL` / `GRAPH_TIMEOUT_MS` | `http://127.0.0.1:8000` / `2000` | Guardrail service + timeout |
| `GATEWAY_URL` | `http://127.0.0.1:<port>` | Public base URL quoted in payment-required resources |
| `GUARDRAIL_FAIL_OPEN` | `false` | Fail-open on graph-engine outage (refused in production) |
| `ADMIN_TOKEN` / `TELEMETRY_TOKEN` | dev tokens (local only) | Admin API / WS telemetry auth; production refuses dev defaults unless `ALLOW_DEV_TOKENS=true` |
| `ALLOW_DEV_TOKENS` | unset | Explicit local-demo opt-in for dev tokens in production mode |
| `CORS_ORIGINS` | localhost:5173 origins | Comma-separated browser origins |
| `PER_TX_CAP_USD` / `HOURLY_CAP_USD` / `DAILY_CAP_USD` | `1` / `5` / `20` | Rolling spend caps |
| `VELOCITY_LIMIT_PER_MIN` / `VELOCITY_COOLDOWN_MS` | `20` / `60000` | Velocity circuit breaker |
| `MAX_PRICE_USD` | `1` | Client-side price-spike helper ceiling |
| `RATE_LIMIT_PER_MIN` / `SENSITIVE_RATE_LIMIT_PER_MIN` | `1200` / `300` | Per-IP fixed-window rate limits (0 disables) |
| `PAYMENT_LOCK_TTL_MS` | `120000` | Verify->settle fund-lock TTL (plain locks also capped by quoted `maxTimeoutSeconds` and authorization `validBefore`) |
| `IDEMPOTENCY_TTL_MS` | `3600000` | Idempotency-Key replay horizon |
| `SESSION_KEY_REQUIRED` | `false` | Require a session key on every payment |
| `HITL_AMOUNT_THRESHOLD_USD` / `HITL_AMOUNT_THRESHOLD_ATOMIC` | `0.50` / overrides USD | HITL hold threshold (0 disables) |
| `HITL_MIN_AGENT_TRUST` | `0` (off) | Hold payments with agentTrust below this |
| `HITL_TTL_MS` / `HITL_SWEEP_MS` | `900000` / `1000` | Approval window / expiry sweeper cadence |
| `HITL_APPROVER_TOKEN` (`APPROVER_TOKEN` alias) | unset | Optional second factor for approve/reject |
| `NODE_ENV` / `QUIET` | unset | `production` enables dev-secret refusals; `QUIET=true` (or test) silences logs |

Notes:
- Guardrail order per paid call: payTo allowlist vs quoted requirements →
  EIP-712 verify → session-key proof/scope → graph-engine
  `/guardrail/check` (fail-closed) → session charge + atomic per-agent
  rolling caps/velocity reservation → nonce consumption → fund lock
  (`/verify` creates it, `/settle` consumes it exactly once; paid APIs and
  MCP lock+settle in one call) → settle, or HITL hold when over the
  amount/trust threshold.
- `Idempotency-Key` header (or `idempotencyKey` body field) on
  `/verify`, `/settle`, paid APIs and MCP `tools/call`: same key+payload
  replays the stored response, same key+different payload is 409,
  concurrent duplicates share one execution. A present-but-malformed key
  (not `^[A-Za-z0-9._:-]{1,128}$`) is a 400, never silently ignored.
  Held (HITL) `/verify`/`/settle`/paid responses are not stored, so a
  retry after the approval decision observes the terminal outcome.
- `Prefer: x402` on a paid API asks for the x402 payment-required quote;
  unpaid requests always return 402 + `PAYMENT-REQUIRED` with or without
  it. It never bypasses payment or guardrails.
- x402 `extensions` on a payment payload are accepted pass-through
  (ignored by verification, never trusted for amounts/scope).
- Session keys: `POST /admin/session-keys` (admin) issues a task-scoped
  policy (sellers/tools/maxCalls/maxSpend/expiry, mirrored on-chain in
  chain mode); payments present `x-session-id` + `x-session-signature`
  (EIP-712 proof over the payment fingerprint) + `x-session-valid-before`.
  `POST /admin/session-keys/:id/revoke` revokes instantly. Empty
  `allowedSellers` + `allowedTools` means unrestricted and requires an
  explicit `unrestricted: true` at issuance; a session key equal to the
  agent or operator, or with a live registration, is rejected.
- HITL: `GET /admin/approvals`, `GET /admin/approvals/audit`,
  `POST /admin/approvals/:id/approve|reject` (admin, `x-approver-id`
  recorded; timeout auto-rejects/refunds). Held payments return 202
  `APPROVAL_REQUIRED`.
- `upto` accepts entries set `maxAmount` = quoted price; vouchers accumulate
  against an escrow and only the cumulative delta settles/charges caps.
  Fixed-price paid APIs/MCP tools require the delta to equal the quoted
  price exactly; the generic facilitator `/verify`+`/settle` keeps upto
  metering (partial cumulative deltas).
- Chain mode sends vault reservation/session/HITL transactions
  (`reserveExact/reserveVoucher`, `settleReservation`, `approveReservation`,
  `registerSessionKey`, …) via JSON-RPC `eth_sendTransaction` from the
  unlocked operator account, with an `eth_call` preflight that surfaces
  vault custom errors as stable reason codes.
- Local-ledger mode is deterministic in-memory; first-seen addresses are
  faucet-seeded with 1,000 mUSDC so simulator wallets can pay.
