from app import algorithms, contradictions, remediation
from tests.conftest import AGENT, SELLER


def _scan_kinds(store):
    return {c["kind"]: c for c in contradictions.scan_contradictions(store)}


def test_policy_contract_drift_and_tighten_cap(store):
    store.upsert_node(
        f"agent:{AGENT}",
        "Agent",
        "agent",
        {
            "perTxCapAtomic": 500_000,
            "hourlyCapAtomic": 5_000_000,
            "vaultPerTxCapAtomic": 5_000_000,
            "vaultHourlyCapAtomic": 5_000_000,
        },
    )
    found = _scan_kinds(store)
    drift = found["policy_contract_drift"]
    assert drift["expected"] == {"perTxCapAtomic": 500_000}
    assert drift["actual"] == {"vaultPerTxCapAtomic": 5_000_000}
    assert "vault looser" in drift["diff"]
    # Dedupe on re-scan.
    contradictions.scan_contradictions(store)
    assert len(store.list_contradictions("open")) == 1

    plan = remediation.build_plan(store, drift)
    assert plan["actions"][0]["type"] == "tighten_cap"
    result = remediation.apply_plan(store, drift)
    assert result["status"] == "resolved" and result["onChain"] is False
    assert store.get_node(f"agent:{AGENT}")["props"]["vaultPerTxCapAtomic"] == 500_000
    assert store.list_contradictions("open") == []


def test_endpoint_mismatch_and_update(store):
    store.upsert_node(
        f"agent:{AGENT}",
        "Agent",
        "agent",
        {
            "cardEndpoints": ["https://stale.example.com/old"],
            "liveEndpoints": ["https://api.example.com/v1"],
        },
    )
    found = _scan_kinds(store)
    mismatch = found["endpoint_mismatch"]
    assert "stale" in mismatch["diff"]
    plan = remediation.build_plan(store, mismatch)
    assert plan["actions"][0]["type"] == "update_endpoint"
    remediation.apply_plan(store, mismatch)
    props = store.get_node(f"agent:{AGENT}")["props"]
    assert props["cardEndpoints"] == ["https://api.example.com/v1"]


def test_orphaned_reference_and_remove(store):
    store.upsert_node(
        "policy:broken",
        "Policy",
        "Broken",
        {"orphanRefs": ["rule:missing", f"agent:{AGENT}"]},
    )
    store.upsert_node(
        "endpoint:detached",
        "Endpoint",
        "https://x.example.com",
        {"url": "https://x.example.com"},
    )
    found = contradictions.scan_contradictions(store)
    orphans = [c for c in found if c["kind"] == "orphaned_reference"]
    assert len(orphans) == 2
    for orphan in orphans:
        plan = remediation.build_plan(store, orphan)
        assert plan["actions"][0]["type"] == "remove_orphan"
        remediation.apply_plan(store, orphan)
    assert store.get_node("endpoint:detached") is None
    assert store.get_node("policy:broken")["props"]["orphanRefs"] == []


def test_reputation_behavior_sybil(store):
    # Verified seed + honest agent + sybil ring with glowing reputation.
    store.upsert_node("agent:0xseed", "Agent", "seed", {"verified": True})
    store.upsert_node(f"agent:{AGENT}", "Agent", "honest", {})
    store.upsert_edge("agent:0xseed", f"agent:{AGENT}", "ENDORSES", 1.0, {})
    sybil = [f"0xsybil{i}" for i in range(6)]
    for addr in sybil:
        store.upsert_node(
            f"agent:{addr}",
            "Agent",
            addr,
            {
                "reputationCount": 50,
                "reputationSummaryValue": 4750,
                "reputationDecimals": 0,
            },
        )
    for a in sybil:
        for b in sybil:
            if a != b:
                store.upsert_edge(f"agent:{a}", f"agent:{b}", "ENDORSES", 2.0, {})
    result = algorithms.recompute_all(store.all_nodes(), store.list_edges(), set())
    store.save_analytics(result["scores"], result["clusters"])
    found = _scan_kinds(store)
    rep = found["reputation_behavior"]
    assert rep["severity"] == "critical"
    assert rep["actual"]["sybil"] is True
    plan = remediation.build_plan(store, rep)
    assert plan["actions"][0]["type"] == "freeze_agent"
    remediation.apply_plan(store, rep)
    target = rep["nodeIds"][0]
    assert store.get_node(target)["props"]["frozen"] is True


def test_quarantine_and_freeze_helpers(store):
    store.upsert_node(f"seller:{SELLER}", "Seller", "shop", {})
    out = remediation.quarantine_seller(store, SELLER)
    assert out["quarantined"] is True
    assert store.get_node(f"seller:{SELLER}")["props"]["denied"] is True
    out = remediation.freeze_agent(store, AGENT)
    assert out["frozen"] is True and out["onChain"] is False  # no RPC configured
