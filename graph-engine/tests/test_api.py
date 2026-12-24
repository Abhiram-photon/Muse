from tests.conftest import ADMIN, AGENT, ATTACKER, ROGUE, SELLER, seed_basic_graph


def test_health_metrics_openapi(client):
    assert client.get("/health").json()["status"] == "ok"
    metrics = client.get("/metrics")
    assert metrics.status_code == 200
    assert "aegis_guardrail_latency_seconds_bucket" in metrics.text
    assert "aegis_pagerank_duration_seconds" in metrics.text
    spec = client.get("/openapi.json").json()
    for path in (
        "/health",
        "/graph",
        "/guardrail/check",
        "/contradictions",
        "/remediation/apply",
        "/stress/seed",
        "/ingest/chain",
    ):
        assert path in spec["paths"], path


def test_graph_endpoints(client):
    seed_basic_graph(client)
    graph = client.get("/graph", params={"types": "Agent,Seller"}).json()
    ids = {n["id"] for n in graph["nodes"]}
    assert f"agent:{AGENT}" in ids and f"seller:{SELLER}" in ids
    assert all("trust" in n and "sybil" in n and "cluster" in n for n in graph["nodes"])
    search = client.get("/graph/search", params={"q": "operator"}).json()
    assert search["results"]
    node = client.get(f"/graph/node/agent:{AGENT}").json()
    assert node["outbound"] and node["trust"] is not None
    assert client.get("/graph/node/agent:0xnope").status_code == 404
    path = client.get(
        "/graph/path", params={"from": f"agent:{AGENT}", "to": f"seller:{SELLER}"}
    ).json()
    assert path["path"] == [f"agent:{AGENT}", f"seller:{SELLER}"]
    assert path["distance"] is not None
    trust = client.get(f"/trust/{AGENT}").json()
    assert trust["address"] == AGENT and trust["trust"] > 0
    assert client.get(f"/trust/{ROGUE}").status_code == 404
    stats = client.get("/stats").json()
    assert stats["nodes"] >= 3 and stats["nodesByType"]["Agent"] == 2


def test_guardrail_allow_and_unknown(client):
    seed_basic_graph(client)
    ok = client.post(
        "/guardrail/check",
        headers=ADMIN,
        json={
            "agent": AGENT,
            "seller": SELLER,
            "amountAtomic": "2000",
            "resourceUrl": "http://localhost:4021/api/market-alpha",
            "correlationId": "corr-1",
        },
    ).json()
    assert ok["allowed"] is True and ok["reasons"] == []
    assert set(ok) == {
        "allowed",
        "reasons",
        "agentTrust",
        "sellerTrust",
        "sybilFlag",
        "velocityAnomaly",
        "contradictions",
        "riskDistance",
    }
    unknown = client.post(
        "/guardrail/check",
        headers=ADMIN,
        json={"agent": ROGUE, "seller": SELLER, "amountAtomic": "2000"},
    ).json()
    assert unknown["allowed"] is False
    assert "unknown_agent" in unknown["reasons"]
    unknown_seller = client.post(
        "/guardrail/check",
        headers=ADMIN,
        json={"agent": AGENT, "seller": ATTACKER, "amountAtomic": "2000"},
    ).json()
    assert unknown_seller["allowed"] is False
    assert "unknown_seller" in unknown_seller["reasons"]


def test_guardrail_velocity_block(client):
    seed_basic_graph(client)
    last = None
    for i in range(25):
        last = client.post(
            "/guardrail/check",
            headers=ADMIN,
            json={
                "agent": AGENT,
                "seller": SELLER,
                "amountAtomic": "2000",
                "correlationId": f"loop-{i}",
            },
        ).json()
    assert last["allowed"] is False
    assert last["velocityAnomaly"] is True
    assert "velocity_anomaly" in last["reasons"]


def test_guardrail_contradiction_and_quarantine_block(client):
    seed_basic_graph(client)
    # Critical reputation_behavior contradiction on the agent.
    client.post(
        "/ingest/events",
        headers=ADMIN,
        json={
            "events": [
                {
                    "kind": "reputation",
                    "agent": AGENT,
                    "client": SELLER,
                    "summaryCount": 10,
                    "summaryValue": 980,
                    "summaryValueDecimals": 0,
                }
            ]
        },
    )
    store = client.app.state.store
    # Velocity anomaly: 60 events in the last hour despite glowing feedback.
    import time

    for i in range(60):
        store.add_event(
            "payment",
            agent=AGENT,
            seller=SELLER,
            amount_atomic=2000,
            ts=time.time() - i,
        )
    client.post("/analytics/recompute", headers=ADMIN)
    contradictions = client.get("/contradictions").json()["contradictions"]
    assert any(c["kind"] == "reputation_behavior" for c in contradictions)

    # Quarantine blocks the seller (auth required).
    assert client.post("/admin/quarantine", json={"seller": SELLER}).status_code == 401
    assert (
        client.post(
            "/admin/quarantine", json={"seller": SELLER}, headers=ADMIN
        ).status_code
        == 200
    )
    blocked = client.post(
        "/guardrail/check",
        headers=ADMIN,
        json={"agent": AGENT, "seller": SELLER, "amountAtomic": "2000"},
    ).json()
    assert blocked["allowed"] is False
    assert "seller_quarantined" in blocked["reasons"]


def test_remediation_flow_and_auth(client):
    seed_basic_graph(client)
    store = client.app.state.store
    store.upsert_node(
        f"agent:{AGENT}",
        "Agent",
        "agent",
        {"perTxCapAtomic": 500_000, "vaultPerTxCapAtomic": 5_000_000},
    )
    client.post("/analytics/recompute", headers=ADMIN)
    contradictions = client.get("/contradictions").json()["contradictions"]
    drift = next(c for c in contradictions if c["kind"] == "policy_contract_drift")
    plan = client.post(
        "/remediation/plan", headers=ADMIN, json={"contradictionId": drift["id"]}
    ).json()
    assert plan["actions"][0]["type"] == "tighten_cap"
    assert (
        client.post(
            "/remediation/apply", json={"contradictionId": drift["id"]}
        ).status_code
        == 401
    )
    applied = client.post(
        "/remediation/apply", json={"contradictionId": drift["id"]}, headers=ADMIN
    ).json()
    assert applied["status"] == "resolved" and applied["onChain"] is False
    open_after = client.get("/contradictions").json()["contradictions"]
    assert all(c["id"] != drift["id"] for c in open_after)


def test_admin_freeze_and_chain_503(client, monkeypatch):
    seed_basic_graph(client)
    assert client.post("/admin/freeze", json={"agent": AGENT}).status_code == 401
    frozen = client.post("/admin/freeze", json={"agent": AGENT}, headers=ADMIN).json()
    assert frozen["frozen"] is True
    blocked = client.post(
        "/guardrail/check",
        headers=ADMIN,
        json={"agent": AGENT, "seller": SELLER, "amountAtomic": "2000"},
    ).json()
    assert "agent_frozen" in blocked["reasons"]

    monkeypatch.delenv("RPC_URL", raising=False)
    monkeypatch.delenv("ALLOWANCE_VAULT_ADDRESS", raising=False)
    resp = client.post("/ingest/chain", headers=ADMIN, json={"agents": [AGENT]})
    assert resp.status_code == 503
    assert "detail" in resp.json()


def test_cors_and_correlation_id(client):
    resp = client.get(
        "/health",
        headers={"Origin": "http://localhost:5173", "x-correlation-id": "corr-xyz"},
    )
    assert resp.headers["access-control-allow-origin"] == "http://localhost:5173"
    assert resp.headers["x-correlation-id"] == "corr-xyz"
