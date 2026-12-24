# AegisGraph — Benchmarks

All numbers below were measured on 2026-12-24, not estimated.
Reproduce with the commands in each section.

## Environment and conditions (2026-12-24 run)

- Shared VM cell: **1.5 CPU / 6 GiB** budget (`nproc` reports 4 host
  vCPUs; the cell is CPU-capped), 7,997 MiB total RAM visible. Other
  workers were building in parallel on the same VM; heavy commands were
  serialized with `flock /tmp/heavy-build.lock`, and the benchmark ran
  alone under that lock, but background agents still shared memory:
  at benchmark start 7,210 MiB used, 787 MiB available, 493 MiB swap
  used, load average 0.68 / 0.92 / 1.05. The load client and all
  services (Anvil, graph-engine, gateway, dashboard) ran on the same
  box, so client-observed latency includes client CPU contention.
  This is a floor, not a ceiling.
- Run timestamp: 2026-12-24T00:57:30Z (06:27 IST).
- Node v24.22.1, Python 3.12.3, Foundry 1.5.1 (solc 0.8.39).
- graph-engine: single uvicorn worker, `--no-access-log`, SQLite WAL.
  RSS after the benchmark: graph-engine 94.7 MiB, gateway 113.0 MiB,
  Anvil 23.5 MiB.

## Guardrail pre-flight latency (graph-engine)

Seed: deterministic synthetic graph via `POST /stress/seed`
(1,000 requested nodes → 1,005 actual on first seed, 1,040 after
re-seeds incl. contradiction mirror nodes; 9,506–9,541 edges;
5,000 events per seed; 4 injected Sybil rings, 35 open
contradictions). Load: `POST /guardrail/check` rotating across
~580 honest agents, 1,000 checks per run, against the live stack
(Anvil + gateway + dashboard also up).

```bash
cd graph-engine
.venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-access-log
.venv/bin/python -m app.stress --base-url http://127.0.0.1:8000 \
  --nodes 1000 --events 5000 --checks 1000 --concurrency <10|50|100>
```

| Concurrency | Allowed | Throughput | p50 | p95 | p99 | max |
|---|---|---|---|---|---|---|
| 10 | 1000/1000 | 411.6/s | 19.4 ms | **70.0 ms** | 84.1 ms | 86.9 ms |
| 50 | 1000/1000 | 299.1/s | 110.0 ms | 491.8 ms | 787.2 ms | 1,155.5 ms |
| 100 | 1000/1000 | 309.8/s | 224.9 ms | 935.5 ms | 1,357.8 ms | 1,839.0 ms |

Server-side endpoint time over the same 3,000 checks
(`aegis_guardrail_latency_seconds` histogram): **sum 0.287 s, mean
0.096 ms/check**. The gap between server time and client-observed
latency at concurrency 50–100 is queueing plus the load client
competing for the same capped CPU: at ~310 checks/s throughput and
100 concurrent requests, Little's law alone puts mean latency near
320 ms. The check itself is not the bottleneck.

**Target assessment:** sub-100 ms p95 pre-flight is met
client-observed at concurrency 10 (70.0 ms) and server-side at every
concurrency (mean 0.096 ms). At 50–100 concurrent agents on this
shared, memory-pressured box, client-observed p95 is queueing-bound
(492–936 ms). Holding p95 < 100 ms at 100 concurrent would need
>1,500 checks/s end-to-end, which this VM cannot supply with the
client co-located; on dedicated hardware with an off-box client it
is expected to hold, but that configuration was not available to
measure here — treat it as unverified, not claimed.

## Optimization applied this run: async guardrail endpoint

The first measurement this run (sync `def guardrail_check`, Starlette
threadpool) gave p95 **1,495.8 ms** at concurrency 100, throughput
256.0/s, and server-side mean **0.81 ms/check**. Profiling showed the
hot path is cache/in-memory only (velocity tracker, node/trust
caches, buffered event append; SQLite only on a cold cache miss), so
the endpoint was changed to `async def` to run on the event loop and
skip threadpool queueing (40 tokens) at 100 concurrent checks.
Re-measured across three runs after the change: p95 at concurrency
100 fell to **920–984 ms**, throughput rose to **308–312/s**, and
server-side mean fell to **0.096 ms/check**. The remaining latency
is client/queueing-bound as described above.

## Analytics recompute (PageRank + Louvain + contradiction scan)

At 1,005–1,040 nodes / ~9,540 edges: **0.81–0.99 s** per full
recompute (`recomputeMs` from `/stress/seed`: 810.7 / 986.4 /
888.3 ms across the three seeds). Seed generation itself
(1,000 nodes / 5,000 events, bulk upsert + recompute): 1.35–2.27 s
wall. Injected Sybil rings are flagged as 4 clusters / 36 nodes in
`/stats` after seeding.

## Gateway concurrency (spend-cap race)

Vitest: 100 concurrent paid requests against a tight hourly cap
settle exactly up to the cap and no further (10 settled = cap,
90 blocked `HOURLY_CAP_EXCEEDED`) — serialized reserve/commit/release
accounting per agent. See `gateway/test/gateway.test.ts`.

## Bottlenecks found and fixed (cumulative)

1. **Adjacency cache stampede.** The guardrail loop-detection BFS
   rebuilt the full adjacency in every concurrent check that arrived
   before the first build finished. Fix: build eagerly in
   `run_recompute` + double-checked locking on the lazy path.
2. **SQLite write on the hot path.** Fix: in-memory velocity tracker
   + attempt events buffered and flushed in batches every 50 ms;
   `/stats` flushes first so counts stay exact.
3. **Per-node edge queries in loop BFS.** Replaced with cached
   adjacency and a 2,000-visited cap.
4. **WAL growth / checkpoint stalls.** Fix: auto-closing cursor
   class, `wal_autocheckpoint=10000`, passive checkpoint from the
   background flusher.
5. **Access-log overhead.** `--no-access-log`; guardrail request
   logs at DEBUG.
6. **Threadpool queueing (2026-12-24).** Sync guardrail endpoint
   queued behind Starlette's 40-token threadpool at 100 concurrent;
   made `async` (see above).

## Dashboard rendering

The force simulation runs in a Web Worker and rendering is Canvas
(DPR-aware) with an SVG overlay only for the selection ring,
designed for 1,000+ nodes. Screenshots at desktop 1440×900 and
mobile 390×844 are in [screenshots/](screenshots/) (regenerate with
`scripts/e2e-screenshots.py` against a live stack).

### 1,000-node frame-rate check (2026-12-24)

A production dashboard served by standalone nginx 1.31.6 was loaded in
headless Chromium at 1440×900. The stress seed produced **1,092 visible
nodes / 1,693 rendered edges** (the graph API truncates the larger edge
list). After **Fit to view**, `scripts/fps-benchmark.py` sampled
`requestAnimationFrame` for 15 seconds:

| Visible nodes | Frames / duration | Mean FPS | p50 frame | p95 frame | p99 frame | Max frame |
|---|---|---|---|---|---|---|
| 1,092 | 900 / 14.983 s | **60.00 FPS** | 16.7 ms | 16.8 ms | 16.8 ms | 16.8 ms |

The run had no browser errors and passed `FPS_MIN_FPS=55`. This is an
environment-specific measurement, not a universal hardware guarantee.
Reproduce with Playwright for Python and a Chromium binary:

```bash
make stress  # graph-engine must be running
CHROMIUM_EXECUTABLE=/path/to/chromium FPS_MIN_FPS=55 \
  python3 scripts/fps-benchmark.py
```

Set `DASHBOARD_URL`, `FPS_SECONDS`, or `FPS_MIN_NODES` to change the
measurement conditions.

## Contract / settlement latency

Live Anvil (chainId 31337): exact settlement, escrow open, and upto
voucher settlement each mine in one block; the full normal-agent
chaos scenario (MCP discovery + exact + upto + paid MCP call)
completes in well under a second locally (see
[screenshots/02-chaos-normal-desktop.png](screenshots/02-chaos-normal-desktop.png)).
`AllowanceVault` deployed size is 24,319 bytes (EIP-170 limit
24,576) at `optimizer_runs = 1`; at the previous 200 runs it was
25,290 bytes and deployment failed — see `contracts/foundry.toml`.
The invariant suite covers vault solvency. The default local profile uses
64 runs × 32 depth (2,048 calls); the CI profile raises this to 128 runs ×
64 depth (8,192 calls), with zero reverts in the recorded runs.
