# AegisGraph Dashboard

React + TypeScript + Vite + Tailwind v3 + D3 command center. Port **5173**.

By default the browser uses same-origin `/gateway` and `/graph-engine`
prefixes. Vite dev/preview proxies forward them to loopback ports 4021 and
8000; nginx in Compose forwards them to the `gateway` and `graph-engine`
services. Explicit absolute `VITE_GATEWAY_URL` and `VITE_GRAPH_URL` values
remain supported for legacy deployments. Telemetry uses the
`Sec-WebSocket-Protocol: aegis-telemetry.<base64url(token)>` mechanism, not a
token in the URL. Dev-default tokens: `VITE_TELEMETRY_TOKEN=aegis-dev-telemetry-token`,
`VITE_ADMIN_TOKEN=aegis-dev-admin-token` (sent as `x-admin-token`).

Panels: Graph (Web-Worker D3 force layout + canvas render, FTS search, type
filters, Sybil convex hulls, click → detail drawer + shortest-path highlight;
Time-Travel Incident Replay scrubber under the graph — play/pause, 0.5–4x,
step, Live exit, snapshot Sybil hulls + contradiction rings as of T, diff
summary vs previous position or live, events leading up to T, via graph-engine
`/timeline/{range,snapshot,diff,events}`),
Contradictions (expected/actual + diff, remediation plan, Apply Self-Heal),
Telemetry (live decoded x402 wire log, budget bars, voucher escrow progress,
Freeze/Unfreeze/Settle Batch), Chaos (5 scenarios + reports),
Approvals (HITL step-up queue via gateway `/admin/approvals` — pending badge,
expiry countdowns, confirm approve/reject with optional reason, optimistic
removal + rollback, decision audit log; polls every 5s).
Shortcuts: `/` search, `f` fit, `Esc` close drawer, `1`–`5` panels.
Backends down → offline banner + retry; telemetry WS auto-reconnects with backoff.

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # dist/
npm run preview -- --port 5173 --host
npm test           # vitest run
npx tsc --noEmit
```
