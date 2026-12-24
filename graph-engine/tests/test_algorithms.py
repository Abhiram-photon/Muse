from app import algorithms


def _edge(s, t, type_="ENDORSES", w=1.0):
    return {"source": s, "target": t, "type": type_, "weight": w, "props": {}}


def _trust_graph():
    """Verified seed -> honest agents; isolated sybil ring self-endorsing."""
    nodes = [
        {
            "id": "agent:seed",
            "type": "Agent",
            "label": "seed",
            "props": {"verified": True},
        }
    ]
    edges = []
    for i in range(5):
        nodes.append(
            {
                "id": f"agent:honest{i}",
                "type": "Agent",
                "label": f"honest{i}",
                "props": {},
            }
        )
        edges.append(_edge("agent:seed", f"agent:honest{i}"))
        edges.append(_edge(f"agent:honest{i}", f"agent:honest{(i + 1) % 5}", w=0.5))
    for i in range(6):
        nodes.append(
            {
                "id": f"agent:sybil{i}",
                "type": "Agent",
                "label": f"sybil{i}",
                "props": {},
            }
        )
    for i in range(6):
        for j in range(6):
            if i != j:
                edges.append(_edge(f"agent:sybil{i}", f"agent:sybil{j}", w=2.0))
    edges.append(_edge("agent:honest0", "agent:sybil0", w=0.1))
    return nodes, edges


def test_pagerank_seed_trust_beats_sybil_ring():
    nodes, edges = _trust_graph()
    result = algorithms.recompute_all(nodes, edges, set())
    trust = {s["node_id"]: s["trust"] for s in result["scores"]}
    assert trust["agent:seed"] > trust["agent:sybil0"] * 3
    assert trust["agent:honest0"] > trust["agent:sybil0"] * 3
    sybil = {s["node_id"]: s["sybil"] for s in result["scores"]}
    assert sybil["agent:sybil0"] and sybil["agent:sybil5"]
    assert not sybil["agent:honest0"] and not sybil["agent:seed"]
    assert len(result["sybil_clusters"]) == 1


def test_pagerank_deterministic_and_bounded():
    nodes, edges = _trust_graph()
    ids = [n["id"] for n in nodes]
    a = algorithms.personalized_pagerank(ids, edges, {"agent:seed"})
    b = algorithms.personalized_pagerank(ids, edges, {"agent:seed"})
    assert a == b
    assert abs(sum(a) - 1.0) < 1e-6


def test_louvain_finds_planted_cliques():
    ids = [f"n{i}" for i in range(12)]
    edges = []
    for group in (range(6), range(6, 12)):
        for a in group:
            for b in group:
                if a < b:
                    edges.append(_edge(f"n{a}", f"n{b}"))
    edges.append(_edge("n0", "n6", w=0.05))
    comm = algorithms.louvain(ids, edges, seed=42)
    assert len(set(comm[:6])) == 1
    assert len(set(comm[6:])) == 1
    assert comm[0] != comm[6]
    # Deterministic with seed.
    assert algorithms.louvain(ids, edges, seed=42) == comm
    assert algorithms.modularity(ids, edges, comm) > 0.3


def test_dijkstra_path_and_risk():
    ids = ["a", "b", "c", "d"]
    edges = [
        _edge("a", "b", "PAYS", 1.0),
        _edge("b", "c", "PAYS", 1.0),
        _edge("a", "c", "PAYS", 0.1),
        _edge("c", "d", "PAYS", 2.0),
    ]
    path, dist = algorithms.shortest_path(ids, edges, "a", "d")
    assert path == ["a", "b", "c", "d"]  # strong edges beat the weak shortcut
    assert abs(dist - 2.5) < 1e-9
    assert algorithms.shortest_path(ids, edges, "d", "a") == ([], None)
    risk = algorithms.risk_distances(ids, edges, {"d"})
    assert risk["d"] == 0.0 and risk["c"] == 0.5 and risk["a"] == 2.5
