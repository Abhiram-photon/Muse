"""Security audit regressions (Phase 3).

Critical class: unauthenticated ingest could forge verified/reputation/
payment graph state; unauthenticated guardrail/recompute were velocity-
poisoning and CPU-DoS vectors. All now require the admin/service token.
"""

import time

from app import algorithms, ingest
from tests.conftest import ADMIN, AGENT, ATTACKER, SELLER, seed_basic_graph


def test_ingest_requires_admin_and_cannot_forge_verified(client):
    for path, body in (
        (
            "/ingest/events",
            {"events": [{"kind": "agent-card", "wallet": ATTACKER, "verified": True}]},
        ),
        ("/ingest/policies", {}),
        ("/ingest/chain", {"agents": [AGENT]}),
        ("/analytics/recompute", None),
        ("/remediation/plan", {"contradictionId": 1}),
        (
            "/guardrail/check",
            {"agent": AGENT, "seller": SELLER, "amountAtomic": "2000"},
        ),
    ):
        resp = client.post(path, json=body) if body is not None else client.post(path)
        assert resp.status_code == 401, (path, resp.status_code)
        resp = (
            client.post(path, json=body, headers={"x-admin-token": "wrong"})
            if body is not None
            else client.post(path, headers={"x-admin-token": "wrong"})
        )
        assert resp.status_code == 401, (path, resp.status_code)
    # The forged verified agent never entered the graph.
    assert client.get(f"/trust/{ATTACKER}").status_code == 404


def test_ingest_policies_path_confined(client, tmp_path):
    resp = client.post("/ingest/policies", headers=ADMIN, json={"path": str(tmp_path)})
    assert resp.status_code == 403
    resp = client.post("/ingest/policies", headers=ADMIN, json={"path": "/etc"})
    assert resp.status_code == 403


def test_guardrail_rejects_negative_and_malformed_amounts(client):
    seed_basic_graph(client)
    for amount in ("-5", "1e6", "0x10", "", " 2000"):
        resp = client.post(
            "/guardrail/check",
            headers=ADMIN,
            json={"agent": AGENT, "seller": SELLER, "amountAtomic": amount},
        )
        assert resp.status_code == 422, amount
    resp = client.post(
        "/guardrail/check",
        headers=ADMIN,
        json={"agent": "not-an-address", "seller": SELLER, "amountAtomic": "1"},
    )
    assert resp.status_code == 422


def test_body_size_limit(client):
    big = {
        "events": [
            {
                "kind": "payment",
                "agent": AGENT,
                "seller": SELLER,
                "resourceUrl": "x" * 3000,
            }
        ]
        * 1000
    }
    resp = client.post("/ingest/events", headers=ADMIN, json=big)
    assert resp.status_code == 413


def test_events_list_bound(client):
    resp = client.post("/ingest/events", headers=ADMIN, json={"events": [{}] * 1001})
    assert resp.status_code == 422


def test_fts_search_syntax_injection_is_inert(client):
    seed_basic_graph(client)
    for q in (
        '" OR "1"="1',
        "NEAR(agent seller)",
        "label:operator",
        "*",
        '"""',
        "agent OR seller",
        "a" * 500,
    ):
        resp = client.get("/graph/search", params={"q": q})
        assert resp.status_code in (200, 422), (q, resp.status_code)
        if resp.status_code == 200:
            assert isinstance(resp.json()["results"], list)


def test_sql_injection_via_node_id_and_search(client):
    seed_basic_graph(client)
    resp = client.get("/graph/node/agent:x' OR '1'='1")
    assert resp.status_code == 404
    resp = client.get("/graph/search", params={"q": "'; DROP TABLE nodes; --"})
    assert resp.status_code == 200
    assert client.get("/stats").json()["nodes"] >= 3  # table intact


def test_ingest_event_validation_skips_garbage(store):
    counts = ingest.ingest_events(
        store,
        [
            {
                "kind": "payment",
                "agent": AGENT,
                "seller": SELLER,
                "amountAtomic": "not-a-number",
            },
            {
                "kind": "payment",
                "agent": AGENT,
                "seller": SELLER,
                "amountAtomic": "-100",
            },
            {
                "kind": "payment",
                "agent": AGENT,
                "seller": SELLER,
                "amountAtomic": "2000",
                "escrowId": "1:evil",
                "sequence": "x",
            },
            {
                "kind": "reputation",
                "agent": AGENT,
                "client": SELLER,
                "summaryCount": -1,
                "summaryValue": 10**30,
            },
            {
                "kind": "payment",
                "agent": AGENT,
                "seller": SELLER,
                "amountAtomic": "2000",
                "ts": time.time() + 10**9,
            },
        ],
    )
    assert counts["skipped"] >= 3
    assert counts["payments"] == 2  # escrow-id garbage + clamped-ts payment
    # No injected voucher node id.
    assert store.get_node("voucher:1:evil:x") is None


def test_seedless_graph_has_zero_trust():
    nodes = [
        {"id": f"agent:{i}", "type": "Agent", "label": str(i), "props": {}}
        for i in range(6)
    ]
    edges = [
        {
            "source": f"agent:{i}",
            "target": f"agent:{(i + 1) % 6}",
            "type": "ENDORSES",
            "weight": 2.0,
            "props": {},
        }
        for i in range(6)
    ]
    result = algorithms.recompute_all(nodes, edges, set())
    assert all(s["trust"] == 0.0 for s in result["scores"])


def test_normalize_trust_junk_node_inflation_capped():
    small = algorithms.normalize_trust([0.001] + [0.0] * 99)
    huge = algorithms.normalize_trust([0.001] + [0.0] * 99999)
    assert huge[0] <= small[0] * 25  # capped N, not 1000x inflation
    assert huge[0] < 0.75


def test_remediation_reapply_conflicts(client):
    seed_basic_graph(client)
    store = client.app.state.store
    store.upsert_node(
        f"agent:{AGENT}",
        "Agent",
        "agent",
        {"perTxCapAtomic": 500_000, "vaultPerTxCapAtomic": 5_000_000},
    )
    client.post("/analytics/recompute", headers=ADMIN)
    drift = next(
        c
        for c in client.get("/contradictions").json()["contradictions"]
        if c["kind"] == "policy_contract_drift"
    )
    applied = client.post(
        "/remediation/apply", headers=ADMIN, json={"contradictionId": drift["id"]}
    )
    assert applied.status_code == 200
    again = client.post(
        "/remediation/apply", headers=ADMIN, json={"contradictionId": drift["id"]}
    )
    assert again.status_code == 409
