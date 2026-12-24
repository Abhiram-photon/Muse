"""Time-Travel Incident Replay: range/snapshot/diff/events, seeded
incident history, legacy-DB backfill, metrics, and stress-scale latency."""

import sqlite3
import time

import pytest

from app import stress
from app.db import GraphStore
from app.timeline import Timeline, parse_timestamp
from tests.conftest import ADMIN, AGENT, SELLER

B = stress.BASE_TS
H = stress.HOUR


def ms(ts: float) -> int:
    return int(ts * 1000)


@pytest.fixture()
def seeded(client):
    resp = client.post(
        "/stress/seed", headers=ADMIN, json={"nodes": 250, "events": 500, "seed": 42}
    )
    assert resp.status_code == 200, resp.text
    return resp.json()


def snapshot(client, at):
    resp = client.get("/timeline/snapshot", params={"at": at})
    assert resp.status_code == 200, resp.text
    return resp.json()


# -- range / empty state ------------------------------------------------------
def test_timeline_empty_range_and_snapshot(client):
    body = client.get("/timeline/range").json()
    assert body == {
        "minTs": None,
        "maxTs": None,
        "minTsMs": None,
        "maxTsMs": None,
        "eventCount": 0,
        "timelineEntries": 0,
    }
    snap = snapshot(client, ms(B))
    assert snap["nodes"] == [] and snap["edges"] == []
    assert snap["trust"] == {} and snap["sybilClusters"] == []
    assert snap["counts"] == {
        "nodes": 0,
        "edges": 0,
        "events": 0,
        "sybilClusters": 0,
        "contradictions": 0,
    }
    events = client.get("/timeline/events").json()
    assert events["events"] == [] and events["total"] == 0


def test_timeline_range_after_seed(client, seeded):
    body = client.get("/timeline/range").json()
    assert body["minTsMs"] == ms(B)
    assert body["maxTsMs"] == ms(stress.TIMELINE_END)
    assert body["minTs"].endswith("Z") and body["maxTs"].endswith("Z")
    assert body["eventCount"] == 500
    assert body["timelineEntries"] > body["eventCount"]


# -- snapshot correctness across the incident ---------------------------------
def test_snapshot_before_mid_after_ring_formation(client, seeded):
    before = snapshot(client, ms(B + 1.5 * H))
    assert not [n for n in before["nodes"] if n["label"].startswith("sybil-")]
    assert before["sybilClusters"] == []
    assert before["contradictions"] == []
    assert before["counts"]["events"] == 0  # honest payments start at 2h
    # Node/edge shapes match GET /graph exactly.
    assert set(before["nodes"][0]) == {
        "id",
        "type",
        "label",
        "props",
        "trust",
        "sybil",
        "cluster",
    }
    assert set(before["edges"][0]) == {
        "id",
        "source",
        "target",
        "type",
        "weight",
        "props",
    }
    assert set(before["trust"]) == {n["id"] for n in before["nodes"]}

    mid = snapshot(client, ms(stress.RING_FORMATION_START + 1200))
    mid_sybil = [n for n in mid["nodes"] if n["label"].startswith("sybil-")]
    assert 0 < len(mid_sybil) < seeded["sybilAgents"] + seeded["sybilRings"]
    assert before["counts"]["nodes"] < mid["counts"]["nodes"]

    after = snapshot(client, ms(stress.TIMELINE_END))
    assert after["counts"]["events"] == 500
    assert len(after["sybilClusters"]) >= 1
    assert all(c["members"] and c["sybil"] for c in after["sybilClusters"])
    assert after["contradictions"], "scan findings appear at timeline end"
    kinds = {c["kind"] for c in after["contradictions"]}
    assert "reputation_behavior" in kinds
    sybil_node = next(
        n for n in after["nodes"] if n["id"] == f"agent:{seeded['sampleSybilAgent']}"
    )
    assert sybil_node["sybil"] is True
    assert sybil_node["props"]["reputationCount"] == 50
    rogue = next(
        n for n in after["nodes"] if n["id"] == f"agent:{seeded['rogueAgent']}"
    )
    assert rogue["props"]["compromised"] is True
    # Before the attack the rogue was an ordinary honest agent.
    rogue_before = next(n for n in before["nodes"] if n["id"] == rogue["id"])
    assert not rogue_before["props"].get("compromised")


def test_snapshot_iso_and_epoch_ms_agree(client, seeded):
    by_ms = snapshot(client, ms(stress.TIMELINE_END))
    by_iso = snapshot(client, by_ms["at"])
    assert by_iso["atMs"] == by_ms["atMs"] == ms(stress.TIMELINE_END)
    assert by_iso["counts"] == by_ms["counts"]
    # Epoch seconds are also accepted (unambiguous vs ms by magnitude).
    by_s = snapshot(client, str(int(stress.TIMELINE_END)))
    assert by_s["atMs"] == by_ms["atMs"]


def test_snapshot_before_history_is_empty_and_after_is_current(client, seeded):
    assert snapshot(client, ms(B - H))["counts"]["nodes"] == 0
    far = snapshot(client, ms(stress.TIMELINE_END + 30 * 24 * H))
    assert far["counts"] == snapshot(client, ms(stress.TIMELINE_END))["counts"]


# -- diff ----------------------------------------------------------------------
def test_diff_before_to_after(client, seeded):
    resp = client.get(
        "/timeline/diff",
        params={"from": ms(B + 1.5 * H), "to": ms(stress.TIMELINE_END)},
    )
    assert resp.status_code == 200, resp.text
    diff = resp.json()
    assert diff["fromMs"] == ms(B + 1.5 * H)
    assert diff["toMs"] == ms(stress.TIMELINE_END)
    added_ids = {n["id"] for n in diff["addedNodes"]}
    assert f"agent:{seeded['sampleSybilAgent']}" in added_ids
    assert diff["removedNodes"] == [] and diff["removedEdges"] == []
    assert diff["addedEdges"]
    assert diff["newContradictions"] and diff["resolvedContradictions"] == []
    assert diff["newSybilClusters"]
    deltas = diff["trustDeltas"]
    assert deltas
    assert all(
        set(d) == {"nodeId", "label", "before", "after", "delta"} for d in deltas
    )
    assert all(abs(d["delta"] - (d["after"] - d["before"])) < 1e-12 for d in deltas)
    magnitudes = [abs(d["delta"]) for d in deltas]
    assert magnitudes == sorted(magnitudes, reverse=True)


def test_diff_same_instant_is_empty(client, seeded):
    diff = client.get(
        "/timeline/diff", params={"from": ms(B + H), "to": ms(B + H)}
    ).json()
    assert diff["addedNodes"] == diff["removedNodes"] == []
    assert diff["addedEdges"] == diff["removedEdges"] == []
    assert diff["trustDeltas"] == [] and diff["newSybilClusters"] == []


def test_diff_removed_and_resolved(store):
    t0 = B
    store.upsert_node("agent:0xaaa", "Agent", "a", {"verified": True}, ts=t0)
    store.upsert_node("seller:0xbbb", "Seller", "s", {}, ts=t0)
    store.upsert_edge("agent:0xaaa", "seller:0xbbb", "PAYS", 1.0, {}, ts=t0)
    contradiction = store.upsert_contradiction(
        "orphaned_reference",
        "medium",
        "orphan",
        {},
        {},
        "diff",
        ["agent:0xaaa"],
        "orphaned_reference:agent:0xaaa",
        ts=t0 + 10,
    )
    store.set_contradiction_status(contradiction["id"], "resolved", ts=t0 + 20)
    store.delete_node("seller:0xbbb", ts=t0 + 30)

    timeline = Timeline(store)
    diff = timeline.diff(t0 + 15, t0 + 40)
    assert [n["id"] for n in diff["removedNodes"]] == ["seller:0xbbb"]
    assert [e["id"] for e in diff["removedEdges"]] == ["agent:0xaaa|PAYS|seller:0xbbb"]
    assert [c["id"] for c in diff["resolvedContradictions"]] == [contradiction["id"]]
    assert diff["newContradictions"] == []
    # As of before resolution the contradiction was open; after, it is not.
    assert timeline.snapshot(t0 + 15)["counts"]["contradictions"] == 1
    assert timeline.snapshot(t0 + 40)["counts"]["contradictions"] == 0


# -- events --------------------------------------------------------------------
def test_events_ordering_limit_and_window(client, seeded):
    page = client.get("/timeline/events", params={"limit": 25}).json()
    assert page["count"] == 25 and page["truncated"] is True
    assert page["total"] > 25
    stamps = [e["tsMs"] for e in page["events"]]
    assert stamps == sorted(stamps)
    assert page["events"][0]["kind"] == "node_upsert"
    assert set(page["events"][0]) >= {
        "id",
        "ts",
        "tsMs",
        "kind",
        "summary",
        "nodeIds",
        "props",
    }

    window = client.get(
        "/timeline/events",
        params={
            "from": ms(stress.ROGUE_ATTACK_START),
            "to": ms(stress.TIMELINE_END),
            "limit": 10000,
        },
    ).json()
    assert window["truncated"] is False
    assert all(
        stress.ROGUE_ATTACK_START * 1000 <= e["tsMs"] <= stress.TIMELINE_END * 1000
        for e in window["events"]
    )
    rogue = [
        e for e in window["events"] if e["props"].get("incident") == "rogue_attack"
    ]
    assert rogue and all(e["agent"] == seeded["rogueAgent"] for e in rogue)
    amounts = [e["amountAtomic"] for e in rogue]
    assert amounts == sorted(amounts)  # escalating burst
    # Limit bounds are enforced by validation.
    assert client.get("/timeline/events", params={"limit": 0}).status_code == 422
    assert client.get("/timeline/events", params={"limit": 10001}).status_code == 422


# -- invalid timestamps ----------------------------------------------------------
def test_invalid_timestamps(client, seeded):
    for params in (
        {"at": "garbage"},
        {"at": ""},
        {"at": "-5"},
        {"at": "99999999999999999"},
        {"at": "2023-13-40T99:99:99Z"},
    ):
        assert client.get("/timeline/snapshot", params=params).status_code == 422, (
            params
        )
    assert client.get("/timeline/snapshot").status_code == 422
    assert (
        client.get(
            "/timeline/diff", params={"from": ms(B + H), "to": ms(B)}
        ).status_code
        == 422
    )
    assert (
        client.get("/timeline/diff", params={"from": "nope", "to": ms(B)}).status_code
        == 422
    )
    assert (
        client.get(
            "/timeline/events", params={"from": ms(B + H), "to": ms(B)}
        ).status_code
        == 422
    )
    with pytest.raises(ValueError):
        parse_timestamp(None, "at")
    with pytest.raises(ValueError):
        parse_timestamp("not-a-time", "at")


# -- live ingest timestamps -------------------------------------------------------
def test_ingested_event_replays_at_event_time(client):
    event_ts = time.time() - 3600
    resp = client.post(
        "/ingest/events",
        headers=ADMIN,
        json={
            "events": [
                {
                    "kind": "payment",
                    "agent": AGENT,
                    "seller": SELLER,
                    "amountAtomic": "2000",
                    "ts": event_ts,
                }
            ]
        },
    )
    assert resp.status_code == 200, resp.text
    before = snapshot(client, ms(event_ts - 60))
    assert before["counts"]["nodes"] == 0 and before["counts"]["events"] == 0
    after = snapshot(client, ms(event_ts + 60))
    ids = {n["id"] for n in after["nodes"]}
    assert f"agent:{AGENT}" in ids and f"seller:{SELLER}" in ids
    assert after["counts"]["events"] == 1
    assert any(e["type"] == "PAYS" for e in after["edges"])


# -- legacy database migration / backfill -----------------------------------------
def test_legacy_db_backfill(tmp_path):
    path = tmp_path / "legacy.db"
    conn = sqlite3.connect(path)
    conn.executescript("""
        CREATE TABLE nodes (id TEXT PRIMARY KEY, type TEXT NOT NULL,
            label TEXT NOT NULL DEFAULT '', props TEXT NOT NULL DEFAULT '{}',
            created_at REAL NOT NULL, updated_at REAL NOT NULL);
        CREATE TABLE edges (id TEXT PRIMARY KEY, source TEXT NOT NULL,
            target TEXT NOT NULL, type TEXT NOT NULL,
            weight REAL NOT NULL DEFAULT 1.0, props TEXT NOT NULL DEFAULT '{}',
            created_at REAL NOT NULL, updated_at REAL NOT NULL,
            UNIQUE(source, target, type));
        INSERT INTO nodes VALUES ('agent:0xaaa','Agent','a','{"verified":true}',1000,1000);
        INSERT INTO nodes VALUES ('seller:0xbbb','Seller','s','{}',2000,2000);
        INSERT INTO edges VALUES ('agent:0xaaa|PAYS|seller:0xbbb','agent:0xaaa',
            'seller:0xbbb','PAYS',1.0,'{}',3000,3000);
    """)
    conn.commit()
    conn.close()

    store = GraphStore(path)  # schema migration + timeline backfill
    timeline = Timeline(store)
    assert timeline.range()["minTsMs"] == 1_000_000
    assert timeline.snapshot(1500)["counts"]["nodes"] == 1
    snap = timeline.snapshot(4000)
    assert snap["counts"]["nodes"] == 2 and snap["counts"]["edges"] == 1
    # Reopening does not duplicate the backfill.
    entries = timeline.range()["timelineEntries"]
    assert Timeline(GraphStore(path)).range()["timelineEntries"] == entries


def test_reseed_is_idempotent_for_timeline(client, seeded):
    before = client.get("/timeline/range").json()
    resp = client.post(
        "/stress/seed", headers=ADMIN, json={"nodes": 250, "events": 500, "seed": 42}
    )
    assert resp.status_code == 200, resp.text
    after = client.get("/timeline/range").json()
    assert after["eventCount"] == before["eventCount"] == 500
    assert after["timelineEntries"] == before["timelineEntries"]
    assert snapshot(client, ms(stress.TIMELINE_END))["counts"]["events"] == 500


# -- metrics + OpenAPI --------------------------------------------------------------
def test_timeline_metrics_and_openapi(client, seeded):
    snapshot(client, ms(stress.TIMELINE_END))
    client.get("/timeline/diff", params={"from": ms(B), "to": ms(B + H)})
    metrics = client.get("/metrics").text
    assert 'aegis_timeline_requests_total{endpoint="snapshot"}' in metrics
    assert 'aegis_timeline_requests_total{endpoint="diff"}' in metrics
    assert (
        'aegis_timeline_latency_seconds_bucket{endpoint="snapshot",le="+Inf"}'
        in metrics
    )
    assert 'aegis_timeline_latency_seconds_count{endpoint="events"}' in metrics
    spec = client.get("/openapi.json").json()
    for path in (
        "/timeline/range",
        "/timeline/snapshot",
        "/timeline/diff",
        "/timeline/events",
    ):
        assert path in spec["paths"], path
        assert "200" in spec["paths"][path]["get"]["responses"]


# -- stress-scale performance ---------------------------------------------------------
def test_stress_snapshot_performance(client):
    resp = client.post(
        "/stress/seed", headers=ADMIN, json={"nodes": 1000, "events": 5000, "seed": 42}
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["nodes"] == 1005 and resp.json()["events"] == 5000

    start = time.perf_counter()
    cold = snapshot(client, ms(stress.TIMELINE_END))
    cold_ms = (time.perf_counter() - start) * 1000
    assert cold["counts"]["events"] == 5000
    assert cold["counts"]["nodes"] >= 1005  # + contradiction mirror nodes
    assert len(cold["sybilClusters"]) >= 2

    start = time.perf_counter()
    cached = snapshot(client, ms(stress.TIMELINE_END))
    cached_ms = (time.perf_counter() - start) * 1000
    assert cached["counts"] == cold["counts"]

    start = time.perf_counter()
    diff = client.get(
        "/timeline/diff",
        params={"from": ms(B + 1.5 * H), "to": ms(stress.TIMELINE_END)},
    ).json()
    diff_ms = (time.perf_counter() - start) * 1000
    assert diff["newSybilClusters"] and diff["newContradictions"]

    print(
        f"\nstress timeline: cold snapshot {cold_ms:.0f}ms, "
        f"cached {cached_ms:.0f}ms, diff {diff_ms:.0f}ms"
    )
    # Generous CI bounds (shared CPU); measured locally cold ~1.3s
    # (dominated by Louvain recompute), cached ~0.2s (payload size).
    assert cold_ms < 5000
    assert cached_ms < cold_ms
    assert diff_ms < 5000
