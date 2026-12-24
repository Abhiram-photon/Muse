"""Timeline replay benchmark on the stress dataset.

Seeds the deterministic incident history (default 1,000 nodes / 5,000
events) into a throwaway DB through the real HTTP stack, then measures
cold and cached snapshot latency at several replay instants plus a
full-range diff. Prints JSON.

Usage: .venv/bin/python scripts/benchmark_timeline.py [--nodes 1000]
       [--events 5000] [--seed 42]
"""

from __future__ import annotations

import argparse
import json
import os
import statistics
import sys
import tempfile
import time

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from fastapi.testclient import TestClient

from app import stress
from app.main import create_app

ADMIN = {"x-admin-token": os.environ.get("ADMIN_TOKEN", "aegis-dev-admin-token")}


def _timed(fn) -> tuple[object, float]:
    start = time.perf_counter()
    result = fn()
    return result, (time.perf_counter() - start) * 1000


def main() -> None:
    parser = argparse.ArgumentParser(description="Timeline replay benchmark")
    parser.add_argument("--nodes", type=int, default=1000)
    parser.add_argument("--events", type=int, default=5000)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()

    with tempfile.TemporaryDirectory() as tmp:
        client = TestClient(create_app(os.path.join(tmp, "bench.db")))
        seed_resp, seed_ms = _timed(
            lambda: client.post(
                "/stress/seed",
                headers=ADMIN,
                json={"nodes": args.nodes, "events": args.events, "seed": args.seed},
            )
        )
        seed_resp.raise_for_status()
        seeded = seed_resp.json()

        instants = {
            "beforeRing": stress.BASE_TS + 1.5 * stress.HOUR,
            "midFormation": stress.RING_FORMATION_START + 1200,
            "rogueAttack": stress.ROGUE_ATTACK_START + 1800,
            "after": stress.TIMELINE_END,
        }
        snapshots = {}
        for label, at in instants.items():
            params = {"at": int(at * 1000)}
            cold, cold_ms = _timed(
                lambda p=params: client.get("/timeline/snapshot", params=p).json()
            )
            cached_ms = []
            for _ in range(5):
                _, ms = _timed(
                    lambda p=params: client.get("/timeline/snapshot", params=p).json()
                )
                cached_ms.append(ms)
            snapshots[label] = {
                "counts": cold["counts"],
                "coldMs": round(cold_ms, 2),
                "cachedMedianMs": round(statistics.median(cached_ms), 2),
            }

        diff_params = {
            "from": int(instants["beforeRing"] * 1000),
            "to": int(instants["after"] * 1000),
        }
        diff, diff_ms = _timed(
            lambda: client.get("/timeline/diff", params=diff_params).json()
        )
        events, events_ms = _timed(
            lambda: client.get("/timeline/events", params={"limit": 1000}).json()
        )

    print(
        json.dumps(
            {
                "seeded": {
                    k: seeded[k] for k in ("nodes", "edges", "events", "sybilRings")
                },
                "seedMs": round(seed_ms, 2),
                "snapshots": snapshots,
                "diffBeforeToAfter": {
                    "ms": round(diff_ms, 2),
                    "addedNodes": len(diff["addedNodes"]),
                    "addedEdges": len(diff["addedEdges"]),
                    "trustDeltas": len(diff["trustDeltas"]),
                    "newContradictions": len(diff["newContradictions"]),
                    "newSybilClusters": len(diff["newSybilClusters"]),
                },
                "eventsPage1000": {"ms": round(events_ms, 2), "total": events["total"]},
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
