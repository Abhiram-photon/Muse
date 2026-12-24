"""Deterministic stress-graph generator + concurrent guardrail load runner.

Generator: N nodes (verified anchor agents, normal agents, sellers,
endpoints, policies), M payment events, injected Sybil rings (dense,
insular, high fake reputation) and one contradiction of each kind. Fully
deterministic for a given (nodes, events, seed): addresses derive from
SHA-256(seed:index) and all randomness from random.Random(seed). Re-seeding
the same parameters is idempotent (upserts + event dedupe keys, and the
timeline log dedupes identical states at identical timestamps).

The seed is also a timestamped incident history for Time-Travel Replay
(upgrade 3), spanning BASE_TS .. BASE_TS+12h in deterministic phases:
  0-1h   honest graph appears (anchors, policies, endpoints, sellers,
         normal agents, staggered)
  1-2h   honest trust fabric edges (endorsements, payments, governs)
  2h+    Sybil rings form one per hour: members join staggered, clique
         edges appear as both endpoints join, fake reputation lands
         shortly after each ring completes, wash-trading follows
  10-11h rogue attack: a normal agent is compromised and bursts
         escalating payments to an attacker seller
  12h    timeline end (analytics/contradiction scan as-of this instant)
Honest payments run 2-10h. Replay before ~2h shows no Sybil nodes,
mid-formation shows a partial ring, after 12h shows flagged clusters,
contradictions and the rogue burst.

Load runner: `python -m app.stress [--base-url URL] [--nodes 1000]
[--events 5000] [--checks 500] [--concurrency 50] [--seed 42]`
Seeds via POST /stress/seed, then fires concurrent POST /guardrail/check
requests and prints JSON with p50/p95/p99 latencies. Without --base-url it
runs against the app in-process via httpx ASGI transport (still the full
FastAPI stack); with --base-url it hits a live uvicorn server.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import random
import statistics
import time
from typing import Any

from .db import GraphStore
from .ingest import agent_id, endpoint_id, seller_id

BASE_TS = 1_700_000_000.0
HOUR = 3600.0
HONEST_NODES_END = BASE_TS + 1 * HOUR
HONEST_EDGES_END = BASE_TS + 2 * HOUR
RING_FORMATION_START = BASE_TS + 2 * HOUR  # ring r starts +r hours
ROGUE_ATTACK_START = BASE_TS + 10 * HOUR
TIMELINE_END = BASE_TS + 12 * HOUR


def _addr(seed: int, i: int) -> str:
    return "0x" + hashlib.sha256(f"aegis-stress:{seed}:{i}".encode()).hexdigest()[:40]


def generate(
    store: GraphStore, n_nodes: int = 1000, n_events: int = 5000, seed: int = 42
) -> dict[str, Any]:
    rng = random.Random(seed)
    n_nodes = max(n_nodes, 60)
    # Composition: 2% verified anchors, 58% agents, 25% sellers,
    # 10% endpoints, 5% policies (approx; sybil rings carved from agents).
    n_anchors = max(5, n_nodes // 50)
    n_sellers = max(10, n_nodes // 4)
    n_endpoints = max(5, n_nodes // 10)
    n_policies = max(2, n_nodes // 20)
    n_agents = n_nodes - n_anchors - n_sellers - n_endpoints - n_policies
    ring_size = 8
    n_rings = max(2, n_nodes // 250)
    n_sybil = n_rings * ring_size
    n_normal = n_agents - n_sybil

    anchors = [_addr(seed, i) for i in range(n_anchors)]
    normal = [_addr(seed, 10_000 + i) for i in range(n_normal)]
    sybil = [_addr(seed, 20_000 + i) for i in range(n_sybil)]
    sellers = [_addr(seed, 30_000 + i) for i in range(n_sellers)]
    sybil_sellers = [_addr(seed, 40_000 + i) for i in range(n_rings)]
    rogue = normal[3] if len(normal) > 3 else normal[-1]
    attacker_seller = sellers[-1]

    nodes: list[dict[str, Any]] = []
    edges: list[dict[str, Any]] = []

    def node(
        nid: str,
        type_: str,
        label: str,
        props: dict[str, Any] | None = None,
        ts: float | None = None,
    ) -> None:
        nodes.append(
            {"id": nid, "type": type_, "label": label, "props": props or {}, "ts": ts}
        )

    def edge(
        s_: str,
        t_: str,
        type_: str,
        w: float = 1.0,
        props: dict[str, Any] | None = None,
        increment: bool = False,
        ts: float | None = None,
    ) -> None:
        edges.append(
            {
                "source": s_,
                "target": t_,
                "type": type_,
                "weight": w,
                "props": props or {},
                "increment": increment,
                "ts": ts,
            }
        )

    # Phase 0-1h: honest nodes, staggered in creation order.
    honest_count = n_anchors + n_normal + n_sellers + n_endpoints + n_policies
    honest_step = HOUR / max(honest_count, 1)
    tick = 0

    def honest_ts() -> float:
        nonlocal tick
        ts = BASE_TS + tick * honest_step
        tick += 1
        return ts

    for i, a in enumerate(anchors):
        node(
            agent_id(a),
            "Agent",
            f"anchor-{i}",
            {"verified": True, "name": f"anchor-{i}"},
            ts=honest_ts(),
        )
    for i, a in enumerate(normal):
        node(agent_id(a), "Agent", f"agent-{i}", {"name": f"agent-{i}"}, ts=honest_ts())
    for i, s_ in enumerate(sellers):
        node(
            seller_id(s_),
            "Seller",
            f"seller-{i}",
            {"name": f"seller-{i}"},
            ts=honest_ts(),
        )
    endpoint_urls = [f"https://api-{i}.example.com/v1/data" for i in range(n_endpoints)]
    for url in endpoint_urls:
        node(
            endpoint_id(url),
            "Endpoint",
            url,
            {"url": url, "source": "live"},
            ts=honest_ts(),
        )
    for i in range(n_policies):
        node(
            f"policy:stress-{seed}-{i}",
            "Policy",
            f"Stress policy {i}",
            {"perTxCapAtomic": 1_000_000},
            ts=honest_ts(),
        )

    # Sybil rings form from 2h, one ring per hour. Members join staggered
    # (5 min apart); the ring's seller appears just before its first member.
    ring_start = [RING_FORMATION_START + r * HOUR for r in range(n_rings)]
    join_ts: dict[str, float] = {}
    for r in range(n_rings):
        node(
            seller_id(sybil_sellers[r]),
            "Seller",
            f"sybil-seller-{r}",
            {"name": f"sybil-seller-{r}"},
            ts=ring_start[r],
        )
        for j, a in enumerate(sybil[r * ring_size : (r + 1) * ring_size]):
            i = r * ring_size + j
            join_ts[a] = ring_start[r] + (j + 1) * 300.0
            node(
                agent_id(a),
                "Agent",
                f"sybil-{i}",
                {"name": f"sybil-{i}"},
                ts=join_ts[a],
            )
            # Fake glowing reputation lands shortly after the ring completes.
            node(
                agent_id(a),
                "Agent",
                f"sybil-{i}",
                {
                    "reputationCount": 50,
                    "reputationSummaryValue": 50 * 95,
                    "reputationDecimals": 0,
                },
                ts=ring_start[r] + ring_size * 300.0 + 600.0,
            )

    # Phase 1-2h: honest trust fabric. Anchors endorse normal agents;
    # normal agents endorse each other sparsely and pay sellers; policies
    # govern slices of agents. Timestamps assigned after collection so the
    # stagger is uniform regardless of edge count.
    honest_edges_start = len(edges)
    for a in normal:
        for anchor in rng.sample(anchors, k=min(2, len(anchors))):
            edge(agent_id(anchor), agent_id(a), "ENDORSES", 1.0)
        for _ in range(2):
            edge(agent_id(a), agent_id(rng.choice(normal)), "ENDORSES", 0.5)
        for _ in range(3):
            edge(agent_id(a), seller_id(rng.choice(sellers)), "PAYS", 1.0)
        edge(agent_id(a), endpoint_id(rng.choice(endpoint_urls)), "EXPOSES", 1.0)
    for i in range(n_policies):
        for a in normal[i::n_policies][:20]:
            edge(f"policy:stress-{seed}-{i}", agent_id(a), "GOVERNS", 1.0)
    honest_edges = edges[honest_edges_start:]
    for k, e in enumerate(honest_edges):
        e["ts"] = HONEST_NODES_END + k * (HOUR / max(len(honest_edges), 1))

    # Sybil ring edges appear as the ring forms: a clique edge exists once
    # both endpoints have joined; each member pays only its ring seller;
    # at most one weak inbound edge from the honest graph (insular).
    for r in range(n_rings):
        ring = sybil[r * ring_size : (r + 1) * ring_size]
        for a in ring:
            for b in ring:
                if a != b:
                    edge(
                        agent_id(a),
                        agent_id(b),
                        "ENDORSES",
                        2.0,
                        ts=max(join_ts[a], join_ts[b]) + 60.0,
                    )
            edge(
                agent_id(a),
                seller_id(sybil_sellers[r]),
                "PAYS",
                2.0,
                ts=join_ts[a] + 120.0,
            )
        edge(
            agent_id(rng.choice(normal)),
            agent_id(ring[0]),
            "ENDORSES",
            0.2,
            ts=ring_start[r] + ring_size * 300.0 + 300.0,
        )

    # Injected contradictions (one of each kind, deterministic targets).
    # Evidence props land at the end of the honest-node phase.
    drift_agent = normal[0]
    nodes.append(
        {
            "id": agent_id(drift_agent),
            "type": "Agent",
            "label": "agent-0",
            "ts": HONEST_NODES_END,
            "props": {
                "perTxCapAtomic": 500_000,
                "hourlyCapAtomic": 5_000_000,
                "dailyCapAtomic": 20_000_000,
                "vaultPerTxCapAtomic": 5_000_000,
                "vaultHourlyCapAtomic": 5_000_000,
                "vaultDailyCapAtomic": 20_000_000,
                "onChain": True,
            },
        }
    )
    mismatch_agent = normal[1]
    nodes.append(
        {
            "id": agent_id(mismatch_agent),
            "type": "Agent",
            "label": "agent-1",
            "ts": HONEST_NODES_END,
            "props": {
                "cardEndpoints": ["https://stale.example.com/old"],
                "liveEndpoints": ["https://api-0.example.com/v1/data"],
            },
        }
    )
    node(
        f"policy:stress-orphan-{seed}",
        "Policy",
        "Orphan policy",
        {"orphanRefs": [f"rule:missing-{seed}", f"agent:{_addr(seed, 999_999)}"]},
        ts=BASE_TS + HOUR / 2,
    )
    # reputation_behavior comes from sybil agents once analytics flag them.

    # Rogue attack markers at 10h: the agent is compromised and its payee
    # is an attacker-controlled seller (both already exist as honest nodes).
    rogue_idx = normal.index(rogue)
    nodes.append(
        {
            "id": agent_id(rogue),
            "type": "Agent",
            "label": f"agent-{rogue_idx}",
            "ts": ROGUE_ATTACK_START,
            "props": {"rogue": True, "compromised": True},
        }
    )
    nodes.append(
        {
            "id": seller_id(attacker_seller),
            "type": "Seller",
            "label": f"seller-{len(sellers) - 1}",
            "ts": ROGUE_ATTACK_START,
            "props": {"attacker": True},
        }
    )

    # Payment events (deterministic timestamps, dedupe keys for idempotence).
    # Honest payments run 2-10h; every 10th event is sybil wash-trading
    # after its ring has formed; the final slice is the rogue burst
    # (10-11h, escalating amounts). Events and their PAYS increment edges
    # are sorted by ts before the bulk upsert so application order equals
    # replay order (resulting edge weights replay monotonically).
    n_rogue = min(60, n_events // 10) if n_events >= 100 else 0
    ring_of = {a: i // ring_size for i, a in enumerate(sybil)}
    honest_total = max(n_events - n_rogue, 1)
    event_records: list[tuple[dict[str, Any], dict[str, Any]]] = []
    honest_seen = 0
    wash_seen: dict[int, int] = {}
    for i in range(n_events):
        if i >= n_events - n_rogue:  # rogue burst closes the incident
            k = i - (n_events - n_rogue)
            payer, payee = rogue, attacker_seller
            ts = ROGUE_ATTACK_START + k * (HOUR / max(n_rogue, 1))
            amount = 10_000 * (k + 1)
            props = {"stress": True, "incident": "rogue_attack", "burstIndex": k}
        elif i % 10 == 9:  # sybil-internal wash trading
            payer = rng.choice(sybil)
            r = ring_of[payer]
            payee = sybil_sellers[r]
            k = wash_seen.get(r, 0)
            wash_seen[r] = k + 1
            ts = ring_start[r] + ring_size * 300.0 + 900.0 + k * 60.0
            amount = rng.choice([2000, 5000, 10000, 50000])
            props = {"stress": True, "incident": "sybil_wash", "ring": r}
        else:
            payer = rng.choice(normal)
            payee = rng.choice(sellers)
            ts = HONEST_EDGES_END + honest_seen * (8 * HOUR / honest_total)
            honest_seen += 1
            amount = rng.choice([2000, 5000, 10000, 50000])
            props = {"stress": True}
        event_records.append(
            (
                {
                    "kind": "payment",
                    "agent": payer,
                    "seller": payee,
                    "amount_atomic": amount,
                    "resource_url": "http://localhost:4021/api/market-alpha",
                    "correlation_id": f"stress-{seed}-{i}",
                    "dedupe_key": f"stress:{seed}:{i}",
                    "ts": ts,
                    "props": props,
                },
                {
                    "source": agent_id(payer),
                    "target": seller_id(payee),
                    "type": "PAYS",
                    "weight": 0.05,
                    "props": {},
                    "increment": True,
                    "ts": ts,
                },
            )
        )
    event_records.sort(key=lambda rec: rec[0]["ts"])
    events = [rec[0] for rec in event_records]
    edges.extend(rec[1] for rec in event_records)

    store.bulk_upsert(nodes, edges, events)
    stats = store.stats()
    return {
        "nodes": stats["nodes"],
        "edges": stats["edges"],
        "events": stats["events"],
        "seed": seed,
        "anchors": len(anchors),
        "agents": len(normal) + len(sybil),
        "sybilAgents": len(sybil),
        "sybilRings": n_rings,
        "sellers": len(sellers) + len(sybil_sellers),
        "sampleAgent": normal[2],
        "sampleSeller": sellers[0],
        "sampleSybilAgent": sybil[0],
        "sampleSybilSeller": sybil_sellers[0],
        "rogueAgent": rogue,
        "attackerSeller": attacker_seller,
        "timelineStart": BASE_TS,
        "timelineEnd": TIMELINE_END,
        "ringFormationStart": RING_FORMATION_START,
        "rogueAttackStart": ROGUE_ATTACK_START,
    }


# ---------------------------------------------------------------------------
# Load runner
# ---------------------------------------------------------------------------
def _percentile(sorted_vals: list[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    k = min(len(sorted_vals) - 1, max(0, round(pct / 100 * len(sorted_vals)) - 1))
    return sorted_vals[k]


async def _run(
    base_url: str | None,
    nodes: int,
    events: int,
    checks: int,
    concurrency: int,
    seed: int,
) -> dict[str, Any]:
    import httpx

    admin = os.environ.get("ADMIN_TOKEN", "aegis-dev-admin-token")
    client_kwargs: dict[str, Any]
    if base_url:
        transport = None
        client_kwargs = {"base_url": base_url}
    else:
        from .main import app

        transport = httpx.ASGITransport(app=app)
        client_kwargs = {"base_url": "http://graph-engine", "transport": transport}
    # trust_env=False: ambient proxy env vars must not hijack localhost calls.
    async with httpx.AsyncClient(
        timeout=60.0, trust_env=False, **client_kwargs
    ) as client:
        t0 = time.perf_counter()
        resp = await client.post(
            "/stress/seed",
            json={"nodes": nodes, "events": events, "seed": seed},
            headers={"x-admin-token": admin},
        )
        resp.raise_for_status()
        seed_result = resp.json()
        seed_seconds = time.perf_counter() - t0

        seller = seed_result["sampleSeller"]
        # Rotate across many honest agents so velocity limits (per-agent)
        # don't turn the latency benchmark into a blocking benchmark.
        graph = (
            await client.get("/graph", params={"limit": 5000, "types": "Agent"})
        ).json()
        agents = [
            n["id"].split(":", 1)[1]
            for n in graph["nodes"]
            if n["label"].startswith("agent-")
        ] or [seed_result["sampleAgent"]]
        latencies: list[float] = []
        allowed = blocked = 0
        sem = asyncio.Semaphore(concurrency)

        async def one(i: int) -> None:
            nonlocal allowed, blocked
            async with sem:
                start = time.perf_counter()
                r = await client.post(
                    "/guardrail/check",
                    headers={"x-admin-token": admin},
                    json={
                        "agent": agents[i % len(agents)],
                        "seller": seller,
                        "amountAtomic": "2000",
                        "resourceUrl": "http://localhost:4021/api/market-alpha",
                        "correlationId": f"load-{i}",
                    },
                )
                latencies.append((time.perf_counter() - start) * 1000)
                if r.status_code == 200 and r.json().get("allowed"):
                    allowed += 1
                else:
                    blocked += 1

        t0 = time.perf_counter()
        await asyncio.gather(*(one(i) for i in range(checks)))
        wall = time.perf_counter() - t0
    latencies.sort()
    return {
        "seed": seed_result,
        "seedSeconds": round(seed_seconds, 3),
        "checks": checks,
        "concurrency": concurrency,
        "allowed": allowed,
        "blocked": blocked,
        "wallSeconds": round(wall, 3),
        "throughputPerSec": round(checks / wall, 1) if wall else None,
        "latencyMs": {
            "p50": round(_percentile(latencies, 50), 2),
            "p95": round(_percentile(latencies, 95), 2),
            "p99": round(_percentile(latencies, 99), 2),
            "mean": round(statistics.fmean(latencies), 2) if latencies else 0,
            "max": round(latencies[-1], 2) if latencies else 0,
        },
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="AegisGraph stress/load runner")
    parser.add_argument(
        "--base-url",
        default=None,
        help="Live graph-engine URL; omit for in-process ASGI",
    )
    parser.add_argument("--nodes", type=int, default=1000)
    parser.add_argument("--events", type=int, default=5000)
    parser.add_argument("--checks", type=int, default=500)
    parser.add_argument("--concurrency", type=int, default=50)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()
    result = asyncio.run(
        _run(
            args.base_url,
            args.nodes,
            args.events,
            args.checks,
            args.concurrency,
            args.seed,
        )
    )
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
