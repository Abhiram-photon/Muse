# AegisGraph — 180-Second Demo Script

A single-take, screen-recorded demo: **3:00 total, 6 beats**, dashboard-first
with one terminal cutaway at the end. Narration is ~385 words; at a calm
130–140 wpm with click pauses it lands on 180 s. Read the **Exact Spoken
Narration** column verbatim; the other two columns are stage directions.

Stack under the cursor (all local, all dev defaults — see checklist):

| Service | URL | Role in the demo |
|---|---|---|
| Dashboard | <http://localhost:5173> | Everything on screen |
| Gateway | `http://127.0.0.1:4021` | x402 v2 + MCP + guardrail + chaos simulators |
| Graph-engine | `http://127.0.0.1:8000` | Trust graph, contradictions, timeline |
| Anvil | `http://127.0.0.1:8545` | Local chain, chainId 31337, real settlement txs |

Dashboard panels (number keys switch, anywhere): **1 Graph · 2 Contradictions ·
3 Telemetry · 4 Chaos · 5 Approvals**. Other shortcuts: `/` focus graph
search, `f` fit graph to view, `Esc` close drawer/results.

Chaos panel cards (label → button): Normal traffic → `Run normal`, Rogue loop
→ `Run rogue-loop`, Rogue injection → `Run rogue-injection`, Price spike →
`Run price-spike`, Sybil ring → `Run sybil-ring`. CLI equivalents, from the
repo root: `cd gateway && npm run simulate -- <normal|rogue-loop|rogue-injection|price-spike|sybil-ring>`.

---

## Pre-recording checklist

### Reset to a clean, ready stack (1 command)

- [ ] From the repo root, run **`make demo-reset`**. It stops only what it
      owns (the compose project via `docker compose down -v`, or a previous
      demo-reset `make dev`), deletes the local graph DB (`graph-engine/*.db*`,
      `graph-engine/data/*.db*`) and `contracts/deployments/local.json`, boots
      detached (`docker compose up --build -d` when Docker is usable, else
      background `make dev`), waits for health on 8545/8000/4021/5173, then
      ingests policies + chain state and recomputes analytics. Fresh Anvil,
      fresh graph, seeded contradictions open, no chaos/HITL leftovers.
      **Warning:** it destroys demo state by design — never point it at data
      you want to keep. Preview first with `./scripts/demo-reset.sh --dry-run`;
      clean-without-booting with `--no-start`.
- [ ] If demo ports are held by a stack demo-reset did not start, it refuses
      rather than killing it: Ctrl-C that `make dev` (or `docker compose down`)
      yourself, then re-run `make demo-reset`. Manual boot alternatives:
      `make up` (Docker, foreground) or `make dev` (non-Docker, foreground) —
      after either, ingest policies/chain once (graph-engine does not
      auto-ingest on startup; `--no-start` prints the exact curls).
- [ ] Optional verification **before** the final reset: `./scripts/smoke.sh`
      (health, ingest, all five chaos scenarios, timeline/approvals/session
      checks) and/or `make stress` (1,000 nodes / 5,000 events). Both mutate
      state — **always `make demo-reset` again afterwards** so the take starts
      clean. Do not stress-seed before recording; the scripted graph is the
      small seeded one.
- [ ] One-time setup already done: `make install && make build` (the
      `make dev` flow needs `gateway/dist/`; Docker builds its own images).

### Verify the starting frame (30 seconds, before hitting record)

- [ ] Dashboard at <http://localhost:5173>, header dots green: Gateway WS
      connected, Graph engine connected. No offline banner.
- [ ] Press `1` (Graph): seeded graph visible, `Sybil hulls` checkbox ticked
      (it defaults on), timeline at `● Live`.
- [ ] Press `2` (Contradictions): status filter `open`, and a
      `policy_contract_drift` item is present and open — Beat 5 consumes it.
      If it is already resolved, you forgot to reset: `make demo-reset`.
- [ ] Press `5` (Approvals): queue empty, no pending badge in the nav. (HITL
      is not in this cut; the Stage 2 showcase is time-travel replay.)
- [ ] Press `4` (Chaos): "No report yet" — no stale report on screen.
- [ ] Rehearse Beat 4's node click once: after `Run sybil-ring` +
      `Recompute analytics`, confirm a hull is drawn and note a clickable node
      inside it. Rehearse Beat 5's toast once on a throwaway reset: it must
      say `onChain=true` with a tx hash (chain settlement). If it ever says
      `onChain=false`, fix the stack (deployments/RPC) — do not narrate
      "on-chain" over a local-only apply. Then reset again for the take.
- [ ] Press `1`, leave the Graph panel up, cursor parked mid-graph. That is
      the opening frame.

### Browser, terminal, and room

- [ ] Record 1920×1080. Browser zoom 100% (110% only if text is unreadable on
      your capture; re-check that Chaos cards and the Contradictions diff fit
      without scrolling). Full-screen the browser; hide bookmarks bar; close
      unrelated tabs; notifications / Do Not Disturb on.
- [ ] Tabs, in order: **(1)** dashboard `http://localhost:5173`,
      **(2)** a terminal at the repo root, pre-staged for the final cutaway
      showing test/benchmark evidence (e.g. `make test` output or the
      Verification section of `README.md` + the p95 row of
      `docs/BENCHMARKS.md`), font ≥ 16 pt. Alt-Tab (or Cmd-Tab) is the only
      window switch in the script, at ~2:50.
- [ ] Terminal layout: one window, repo root, no split panes on camera. The
      CLI fallback (`cd gateway && npm run simulate -- <scenario>`) lives
      there if a Chaos button ever misbehaves — same scenarios, JSON report.
- [ ] Tokens/keys on screen are **dev defaults**: `ADMIN_TOKEN` /
      `TELEMETRY_TOKEN` are the well-known local values and Anvil accounts are
      public dev keys. Fine to show; never record against a stack with real
      tokens, keys, or funds, and say "local Anvil" when settlement appears.

### Honesty guardrails (do not improvise past these)

- **Frame-rate claim with context:** graph layout runs in a Web Worker and
  rendering is Canvas. A fitted 1,092-node headless Chromium run measured
  **60.00 FPS over 15 seconds** with no browser errors
  (`docs/BENCHMARKS.md`). If mentioning it, include that environment; do not
  turn it into a universal hardware guarantee.
- **p95 with its context:** guardrail pre-flight p95 **70.0 ms at
  concurrency 10**, measured on a shared 1.5-CPU VM with the load client on
  the same box. At concurrency 50/100 it is queueing-bound there; don't quote
  70.0 ms as a universal number.
- **Price spike is blocked client-side first** (`PRICE_SPIKE_CLIENT_REJECTED`):
  the client price guard refuses the $45 quote before signing; the per-tx cap
  is the second line. Narrate it that way (Beat 3 does).
- **Tests (local execution-only, 2026-12-24):** contracts 70/70 (temporary
  Forge 1.7.1/solc 0.8.39), gateway 85/85, graph-engine 79/79, dashboard
  55/55 (289 total). CI is configured per layer in `.github/workflows/ci.yml`
  (Foundry format/build/tests + Slither, Node typecheck/build/vitest, Python
  pytest, Docker image builds). GitHub Actions run `51662574153` passed on
  commit `6343826`, including exact Foundry v1.11.0, the full Compose live
  smoke, and the live implicit-session chain smoke.

### Between takes

- [ ] `make demo-reset`, hard-refresh the dashboard tab, re-run the
      starting-frame checks above. Every take consumes the drift
      contradiction and adds chaos state; there is no undo button.

---

## Beat 1 — Hook: agents pay, attackers drain (0:00–0:20)

| Timestamp & On-Screen Action | What Viewer Sees | Exact Spoken Narration |
|---|---|---|
| **0:00** Recording starts on the Graph panel (`1`). Press `f` (**Fit to view**). | Seeded trust graph fills the frame: agents, sellers, policies, endpoints; green Gateway WS / Graph engine dots in the header. | "AI agents now pay for APIs on their own, over MCP and x402." |
| **0:07** Sweep the cursor slowly across the graph; hover the panel nav (Graph, Contradictions, Telemetry, Chaos, Approvals). | Node/edge legend and the five panels; nothing is clicked yet. | "But a prompt-injected agent, a price spike, or a Sybil ring can drain its budget before a human notices." |
| **0:14** Press `/`, type `policy` in the search box, let results drop down, press `Esc`. | Full-text search results over graph nodes, then back to the clean graph. | "This is AegisGraph: a payment firewall with a live trust graph, policy self-healing, and on-chain caps." |

## Beat 2 — Happy path: MCP + x402 headers + upto voucher (0:20–0:50)

| Timestamp & On-Screen Action | What Viewer Sees | Exact Spoken Narration |
|---|---|---|
| **0:20** Press `4` (Chaos). Click **`Run normal`** on the **Normal traffic** card. | Card button shows "Running…"; scenario executes against the gateway's own paid APIs. | "First, the happy path. I run Normal traffic. The agent discovers tools over MCP — initialize, tools/list —" |
| **0:30** Wait for the report; point at Attempts / Allowed / Blocked, then at the Details rows (`mcp.initialize`, `exact market-alpha`, `upto contract-audit`, `mcp paid deep_scrape`). | Report: 3 attempts, **3 allowed, 0 blocked**, "Nothing was blocked", settlement details per call. | "then gets a 402 with a PAYMENT-REQUIRED header. It retries with a signed PAYMENT-SIGNATURE, the gateway verifies, checks the graph guardrail, settles on Anvil, and returns PAYMENT-RESPONSE." |
| **0:42** Press `3` (Telemetry). Point down the **Live wire log**: `payment.required` → `payment.verified` → `payment.settled`, `voucher.accumulated`. Then click **`Settle Batch`** on the open escrow row under "Upto voucher escrows". (`Freeze` sits on the same panel if asked.) | Decoded wire events with header objects, budget bars, voucher escrow progress; batch settlement fires. | "The second call uses an upto voucher against an escrow, accumulating spend instead of settling every cent. Three attempts, three allowed." |

## Beat 3 — Chaos blocks: rogue injection + price spike (0:50–1:25)

| Timestamp & On-Screen Action | What Viewer Sees | Exact Spoken Narration |
|---|---|---|
| **0:50** Press `4` (Chaos). Click **`Run rogue-injection`** on the **Rogue injection** card. | Scenario runs; a guardrail-blocked toast may flash bottom-right. | "Now attack it. Rogue injection: a poisoned instruction redirects payment to an attacker's payTo." |
| **1:00** Point at the report: Blocked count and **Blocks by reason** (`PAYTO_MISMATCH`), then the detail rows (poisoned payTo / poisoned authorization.to). | Both redirected variants blocked; nothing allowed to the attacker address. | "The signature is valid — but the presented payTo doesn't match the quoted seller, so the gateway blocks it: PAYTO_MISMATCH." |
| **1:12** Click **`Run price-spike`** on the **Price spike** card. Point at the report's blocked reason (`PRICE_SPIKE_CLIENT_REJECTED`) and detail amounts (baseline 2000 → spiked 45000000 atomic). | 1 attempt, 0 allowed, 1 blocked; price toggles back automatically after the scenario. | "Then Price spike: the seller's price jumps from a fifth of a cent to forty-five dollars. The client price guard refuses the quote before signing, and the per-transaction cap is the second line of defence. Valid crypto is not enough; policy decides." |

## Beat 4 — Sybil ring: hulls + contagion path (1:25–2:00)

| Timestamp & On-Screen Action | What Viewer Sees | Exact Spoken Narration |
|---|---|---|
| **1:25** Still on Chaos (`4`), click **`Run sybil-ring`** on the **Sybil ring** card. | Six fresh wallets cross-endorse/wash-pay; report returns with graph trust flags in Details. | "Sybil ring next: six fake agents endorse and wash-pay each other to manufacture reputation." |
| **1:35** Press `1` (Graph). Click **`Recompute analytics`**, confirm **`Sybil hulls`** is ticked (toggle it off and back on to show the hull appear), press `f` (**Fit to view**). | Ring of nodes enclosed in a Sybil hull on the canvas graph; stats line updates. | "I run it, switch to Graph, and the ring is drawn inside a Sybil hull — Louvain community detection plus PageRank trust, so mutual praise from nobodies counts for almost nothing." |
| **1:50** Click a node inside the hull (the one noted in rehearsal). Point at the detail drawer and the yellow highlighted path + path note. Press `Esc` to close the drawer. | Node detail (type, trust, cluster) and shortest path to the nearest contradicted/denied node, highlighted in yellow. | "Clicking a node shows its detail and the shortest contagion path to the nearest contradicted or denied node, highlighted in yellow. Layout runs in a Web Worker, rendering on Canvas." |

## Beat 5 — Policy drift: diff + Apply Self-Heal on-chain (2:00–2:35)

| Timestamp & On-Screen Action | What Viewer Sees | Exact Spoken Narration |
|---|---|---|
| **2:00** Press `2` (Contradictions). Click the item with the **`policy_contract_drift`** kind chip in the list. | Inspector opens: title, severity, node ids for the drifted agent/policy. | "Policies drift, too. In Contradictions, this policy_contract_drift says the agent's per-transaction cap should be fifty cents —" |
| **2:10** Point at **Expected (policy)** vs **Actual (observed)**, then scroll/point to the **Diff** block. | Expected per-tx cap $0.50 from policy; actual on-chain cap $1.00; line diff of the two. | "Expected, from policy — but on-chain it's a dollar: Actual, observed. The Diff shows exactly that." |
| **2:20** Click **`Fetch remediation plan`**; point at the plan action (`tighten_cap`, target, params, action diff). | Remediation plan card with the tighten action spelled out before anything is applied. | "I fetch the remediation plan, then" |
| **2:27** Click **`Apply Self-Heal`**, then **`Confirm apply`** on the inline confirmation. Point at the success toast (`onChain=true`, tx hash) and the refreshed list/count. | Toast: self-heal resolved, actions applied, `onChain=true`, transaction hash; drift item leaves the open list. | "Apply Self-Heal and Confirm apply. The operator tightens the vault cap on-chain — tighten-only, it can never loosen the owner's ceiling — and the toast returns the transaction hash. Drift, detected and repaired." |

## Beat 6 — Stage 2 showcase: time-travel replay + proof close (2:35–3:00)

| Timestamp & On-Screen Action | What Viewer Sees | Exact Spoken Narration |
|---|---|---|
| **2:35** Press `1` (Graph). Scroll down to **Time-Travel Incident Replay** (TimelinePanel). Drag the replay scrubber left to roughly one-third. | Graph re-renders as of the scrubbed timestamp; replay badge, snapshot Sybil hulls / contradiction markers, diff summary vs live. | "Finally, time-travel replay: scrub back," |
| **2:43** Click **`4x`** (speeds are `0.5x`/`1x`/`2x`/`4x`), click **`▶ Play`**, let it run ~4 s, click **`⏸ Pause`**, then click **`● Live`**. | Incident history replays at 4x — graph, hulls and contradictions evolving — then snaps back to the live graph. | "play the incident at four-x, then jump Live — the graph as it was, contradictions and Sybil hulls included." |
| **2:50** Alt-Tab to the pre-staged terminal tab (test/benchmark evidence). Hold still; end recording at **3:00** on this frame. | 70/85/79/55 suite results and the 70.0 ms p95 benchmark row, readable at capture size. | "Under the hood: two hundred eighty-nine tests across contracts, gateway, graph and dashboard, CI per layer, and a measured seventy millisecond guardrail p95 at concurrency ten. AegisGraph: agents can pay; attackers can't." |

---

## If something goes sideways mid-take

- **Chaos report is slow:** keep narrating the current line; reports land in
  well under a second locally. If a card errors (offline banner), check the
  header dots, then fall back to the terminal:
  `cd gateway && npm run simulate -- rogue-injection` (same scenario, JSON
  report) and narrate over that.
- **Wrong panel / lost drawer:** number keys `1`–`5` always switch panels;
  `Esc` closes drawers and search results; `f` refits the graph; `/` refocuses
  search. None of these mutate state.
- **Hull not drawn in Beat 4:** click `Recompute analytics` again and confirm
  `Sybil hulls` is ticked before clicking a node. If still absent, the take's
  state is off-script — stop, `make demo-reset`, retake.
- **Self-heal toast lacks a tx hash:** do not claim on-chain. Stop, check the
  stack is the demo-reset one (chain settlement, deployments present), reset,
  retake.
- **Approvals badge appears:** a payment crossed the HITL threshold
  ($0.50 default) and is held in panel `5` (Approvals) awaiting
  approve/reject. It does not block the scripted beats; reset before the next
  take to clear it.
