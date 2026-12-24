from app.db import sanitize_fts_query


def test_node_edge_crud_and_merge(store):
    store.upsert_node("agent:0xabc", "Agent", "Alice", {"verified": True})
    store.upsert_node("seller:0xdef", "Seller", "Shop", {})
    edge = store.upsert_edge("agent:0xabc", "seller:0xdef", "PAYS", 1.0, {})
    assert edge["id"] == "agent:0xabc|PAYS|seller:0xdef"
    # Props merge rather than clobber.
    store.upsert_node("agent:0xabc", "Agent", "Alice", {"name": "alice"})
    node = store.get_node("agent:0xabc")
    assert node["props"] == {"verified": True, "name": "alice"}
    inbound, outbound = store.edges_for("agent:0xabc")
    assert len(outbound) == 1 and inbound == []
    assert store.delete_node("seller:0xdef")
    assert store.list_edges() == []  # FK cascade


def test_fts_search_prefix_and_sync(store):
    store.upsert_node(
        "agent:0xabc",
        "Agent",
        "Market Alpha Agent",
        {"endpoint": "https://api.example.com"},
    )
    store.upsert_node("seller:0xdef", "Seller", "Beta Shop", {})
    results = store.search("mark")  # prefix matching
    assert [r["id"] for r in results] == ["agent:0xabc"]
    assert store.search("example")[0]["id"] == "agent:0xabc"
    # FTS stays in sync on update and delete.
    store.upsert_node("agent:0xabc", "Agent", "Renamed", {}, merge=False)
    assert store.search("market") == []
    assert store.search("renamed")[0]["id"] == "agent:0xabc"
    store.delete_node("agent:0xabc")
    assert store.search("renamed") == []


def test_fts_injection_attempts_are_inert(store):
    store.upsert_node("agent:0xabc", "Agent", "Alice", {"secret": "hunter2"})
    store.upsert_node("seller:0xdef", "Seller", "Shop", {})
    attacks = [
        '"; DROP TABLE nodes; --',
        "alice OR shop",  # OR must not widen results
        "label:alice",  # column filter syntax
        "NEAR(alice shop)",
        '"alice" *',
        "alice) OR (shop",
        "'; DELETE FROM nodes WHERE '1'='1",
        "*" * 500,
        "a" * 5000,
    ]
    for attack in attacks:
        results = store.search(attack)  # must not raise
        assert isinstance(results, list)
    # AND semantics: 'alice OR shop' -> tokens alice, or, shop all required.
    assert store.search("alice OR shop") == []
    # Tables intact after injection attempts.
    assert store.stats()["nodes"] == 2
    assert sanitize_fts_query('a"b(c) OR *') == '"a"* "b"* "c"* "OR"*'


def test_parameterized_queries_resist_sql_injection(store):
    evil = "agent:0x'; DROP TABLE nodes; --"
    store.upsert_node(evil, "Agent", "Evil", {})
    assert store.get_node(evil)["label"] == "Evil"
    assert store.get_node("' OR '1'='1") is None
    assert store.stats()["nodes"] == 1


def test_velocity_windows(store):
    import time

    now = time.time()
    for i in range(5):
        store.add_event(
            "guardrail_attempt",
            agent="0xaaa",
            seller="0xbbb",
            amount_atomic=2000,
            ts=now - i,
        )
    store.add_event(
        "guardrail_attempt",
        agent="0xaaa",
        seller="0xbbb",
        amount_atomic=2000,
        ts=now - 7200,
    )
    v = store.velocity("0xaaa", "0xbbb", now)
    assert v["attempts_60s"] == 5
    assert v["pair_60s"] == 5
    assert v["amount_1h"] == 10000
