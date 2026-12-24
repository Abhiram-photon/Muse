import time

from app import stress
from app.db import GraphStore
from tests.conftest import ADMIN


def test_stress_seed_determinism(tmp_path):
    a = GraphStore(tmp_path / "a.db")
    b = GraphStore(tmp_path / "b.db")
    ra = stress.generate(a, 200, 500, seed=7)
    rb = stress.generate(b, 200, 500, seed=7)
    assert ra == rb
    assert a.stats() == b.stats()
    # Re-seeding is idempotent.
    stress.generate(a, 200, 500, seed=7)
    assert a.stats()["events"] == 500


def test_stress_seed_scale_and_guardrail(client):
    start = time.perf_counter()
    resp = client.post(
        "/stress/seed", json={"nodes": 1000, "events": 5000, "seed": 42}, headers=ADMIN
    )
    elapsed = time.perf_counter() - start
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["nodes"] >= 1000 and body["events"] == 5000
    assert body["edges"] >= 5000
    assert len(body["sybilClusters"]) >= 2
    # Generous CI bound; measured locally ~1-2s total, recompute <2s.
    assert elapsed < 30
    assert body["recomputeMs"] < 10000

    ok = client.post(
        "/guardrail/check",
        headers=ADMIN,
        json={
            "agent": body["sampleAgent"],
            "seller": body["sampleSeller"],
            "amountAtomic": "2000",
        },
    ).json()
    assert ok["allowed"] is True
    sybil = client.post(
        "/guardrail/check",
        headers=ADMIN,
        json={
            "agent": body["sampleSybilAgent"],
            "seller": body["sampleSybilSeller"],
            "amountAtomic": "2000",
        },
    ).json()
    assert sybil["allowed"] is False and sybil["sybilFlag"] is True

    # Guardrail latency smoke: 50 checks well under 100ms each on average.
    start = time.perf_counter()
    for _ in range(50):
        client.post(
            "/guardrail/check",
            headers=ADMIN,
            json={
                "agent": body["sampleAgent"],
                "seller": body["sampleSeller"],
                "amountAtomic": "2000",
            },
        )
    avg_ms = (time.perf_counter() - start) / 50 * 1000
    assert avg_ms < 100


def test_stress_seed_requires_admin(client):
    assert (
        client.post(
            "/stress/seed", json={"nodes": 100, "events": 100, "seed": 1}
        ).status_code
        == 401
    )
