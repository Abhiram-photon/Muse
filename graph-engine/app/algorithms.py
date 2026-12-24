"""Trust analytics: Personalized PageRank (EigenTrust-style), Louvain
community detection (from scratch), Sybil cluster flagging, and Dijkstra
shortest-path risk propagation.

No dense matrices anywhere: adjacency is CSR (indptr/indices/data). numpy is
used when importable; a pure-Python path over the same CSR lists produces
identical results when it is not (documented choice: numpy preferred, not
required). Everything is deterministic for a fixed seed.
"""

from __future__ import annotations

import heapq
import math
import random
from collections import defaultdict
from types import ModuleType
from typing import Any

_np: ModuleType | None = None
try:  # numpy preferred, pure-python fallback below
    import numpy as _numpy
except ImportError:  # pragma: no cover - exercised only without numpy
    pass
else:
    _np = _numpy

# Trust-flow weight multiplier per edge type. CONTRADICTS carries no trust.
EDGE_TYPE_WEIGHT = {
    "ENDORSES": 1.0,
    "GOVERNS": 0.8,
    "PAYS": 0.6,
    "DEPENDS_ON": 0.5,
    "EXPOSES": 0.3,
    "CONTRADICTS": 0.0,
}
# Per-edge outbound weight cap (EigenTrust-style bounding: no single edge,
# however often repeated, can dominate a node's outbound trust).
MAX_EDGE_WEIGHT = 3.0


def build_csr(
    node_ids: list[str], edges: list[dict[str, Any]]
) -> tuple[list[int], list[int], list[float], list[int]]:
    """Directed trust adjacency in CSR form, rows normalized to sum 1.

    Denied/quarantined PAYS edges and CONTRADICTS edges carry no trust.
    Returns (indptr, indices, data, out_degree) as plain lists.
    """
    index = {nid: i for i, nid in enumerate(node_ids)}
    rows: list[dict[int, float]] = [{} for _ in node_ids]
    for e in edges:
        s, t = index.get(e["source"]), index.get(e["target"])
        if s is None or t is None or s == t:
            continue
        props = e.get("props") or {}
        if props.get("denied") or props.get("quarantined"):
            continue
        w = EDGE_TYPE_WEIGHT.get(e["type"], 0.5) * min(
            max(float(e.get("weight", 1.0)), 0.0), MAX_EDGE_WEIGHT
        )
        if w <= 0:
            continue
        # Cap the aggregated weight per target too: parallel edge types
        # (PAYS+ENDORSES+DEPENDS_ON) must not stack past the bound.
        rows[s][t] = min(rows[s].get(t, 0.0) + w, MAX_EDGE_WEIGHT)
    indptr: list[int] = [0]
    indices: list[int] = []
    data: list[float] = []
    out_deg: list[int] = []
    for row in rows:
        total = sum(row.values())
        # Outbound bounding: row-normalize (EigenTrust c_ij). A node that
        # endorses everyone endorses no one strongly.
        for t in sorted(row):
            indices.append(t)
            data.append(row[t] / total if total > 0 else 0.0)
        indptr.append(len(indices))
        out_deg.append(len(row))
    return indptr, indices, data, out_deg


def personalized_pagerank(
    node_ids: list[str],
    edges: list[dict[str, Any]],
    seed_ids: set[str],
    alpha: float = 0.85,
    tol: float = 1e-10,
    max_iter: int = 200,
) -> list[float]:
    """PPR anchored to human-verified seed nodes.

    Dangling-node mass is redistributed through the personalization vector
    (not uniformly), so trust cannot leak into unanchored components.
    """
    n = len(node_ids)
    if n == 0:
        return []
    indptr, indices, data, out_deg = build_csr(node_ids, edges)
    index = {nid: i for i, nid in enumerate(node_ids)}
    seeds = [index[s] for s in seed_ids if s in index]
    if not seeds:
        # No verified/policy anchor: nobody is trusted. Uniform
        # personalization would hand every node ~average trust and defeat
        # low-trust and Sybil checks on a fresh/attacker-seeded graph.
        return [0.0] * n
    pers = [0.0] * n
    for s in seeds:
        pers[s] = 1.0 / len(seeds)

    if _np is not None:
        indptr_a = _np.asarray(indptr, dtype=_np.int64)
        indices_a = _np.asarray(indices, dtype=_np.int64)
        data_a = _np.asarray(data, dtype=_np.float64)
        pers_a = _np.asarray(pers, dtype=_np.float64)
        dangling = _np.asarray([d == 0 for d in out_deg])
        # Row index per CSR entry, for the scatter-add.
        rows_a = _np.repeat(_np.arange(n), _np.diff(indptr_a))
        rank = pers_a.copy()
        for _ in range(max_iter):
            contrib = rank[rows_a] * data_a
            new = _np.bincount(indices_a, weights=contrib, minlength=n)
            dangling_mass = rank[dangling].sum()
            new = alpha * new + (alpha * dangling_mass + (1.0 - alpha)) * pers_a
            if _np.abs(new - rank).sum() < tol:
                rank = new
                break
            rank = new
        return [float(x) for x in rank]

    rank = list(pers)  # pure-python fallback, same CSR
    for _ in range(max_iter):
        new = [0.0] * n
        dangling_mass = 0.0
        for i in range(n):
            if out_deg[i] == 0:
                dangling_mass += rank[i]
                continue
            ri = alpha * rank[i]
            for k in range(indptr[i], indptr[i + 1]):
                new[indices[k]] += ri * data[k]
        teleport = alpha * dangling_mass + (1.0 - alpha)
        delta = 0.0
        for i in range(n):
            new[i] += teleport * pers[i]
            delta += abs(new[i] - rank[i])
        rank = new
        if delta < tol:
            break
    return rank


def normalize_trust(ppr: list[float]) -> list[float]:
    """Map PPR (sums to 1) to a 0..1 score: x=N*ppr, score=x/(1+x).
    An average node scores 0.5; seed-anchored nodes approach 1; nodes in
    unanchored components approach 0. Effective N is capped: otherwise
    inflating the graph with junk nodes would scale x=N*ppr up for every
    node with any PPR mass, laundering low trust into high trust."""
    n = min(len(ppr), 2000)
    return [(n * p) / (1.0 + n * p) if p > 0 else 0.0 for p in ppr]


# ---------------------------------------------------------------------------
# Louvain community detection (Blondel et al.), from scratch.
# ---------------------------------------------------------------------------
def _undirected_adjacency(
    node_ids: list[str], edges: list[dict[str, Any]]
) -> list[dict[int, float]]:
    index = {nid: i for i, nid in enumerate(node_ids)}
    adj: list[dict[int, float]] = [{} for _ in node_ids]
    for e in edges:
        s, t = index.get(e["source"]), index.get(e["target"])
        if s is None or t is None or s == t:
            continue
        if e["type"] == "CONTRADICTS":
            continue
        w = min(max(float(e.get("weight", 1.0)), 0.0), MAX_EDGE_WEIGHT)
        adj[s][t] = adj[s].get(t, 0.0) + w
        adj[t][s] = adj[t].get(s, 0.0) + w
    return adj


def _louvain_level(
    adj: list[dict[int, float]], resolution: float, rng: random.Random
) -> list[int]:
    """One Louvain level: greedy local moving until no modularity gain."""
    n = len(adj)
    degree = [sum(adj[i].values()) for i in range(n)]
    m2 = sum(degree)  # 2m
    if m2 == 0:
        return list(range(n))
    comm = list(range(n))
    comm_degree = list(degree)
    order = list(range(n))
    improved_any = True
    passes = 0
    while improved_any and passes < 100:
        improved_any = False
        passes += 1
        rng.shuffle(order)
        for i in order:
            ci = comm[i]
            # Weight from i into each neighbouring community.
            w_to: dict[int, float] = defaultdict(float)
            for j, w in adj[i].items():
                if j != i:  # self-loops (aggregated levels) follow the node
                    w_to[comm[j]] += w
            comm_degree[ci] -= degree[i]
            # Delta-Q score of placing i in c (comm_degree already excludes
            # i). Compare candidates against staying, not against zero.
            # Inlined (no per-candidate closure call): this loop is the
            # hot path of both recompute and timeline snapshot replay.
            degree_i = degree[i]
            best_comm = ci
            best_gain = w_to.get(ci, 0.0) - resolution * degree_i * comm_degree[ci] / m2
            # Deterministic tie-breaking: sorted community ids, strict >.
            for c in sorted(w_to):
                gain = w_to[c] - resolution * degree_i * comm_degree[c] / m2
                if gain > best_gain + 1e-12:
                    best_gain, best_comm = gain, c
            comm[i] = best_comm
            comm_degree[best_comm] += degree[i]
            if best_comm != ci:
                improved_any = True
    return comm


def _aggregate(
    adj: list[dict[int, float]], comm: list[int]
) -> tuple[list[dict[int, float]], dict[int, int]]:
    """Collapse communities into super-nodes for the next Louvain level."""
    remap: dict[int, int] = {}
    for c in comm:
        if c not in remap:
            remap[c] = len(remap)
    k = len(remap)
    new_adj: list[dict[int, float]] = [{} for _ in range(k)]
    for i, nbrs in enumerate(adj):
        ci = remap[comm[i]]
        for j, w in nbrs.items():
            cj = remap[comm[j]]
            # Keep internal weight as a self-loop: dropping it would shrink
            # super-node degrees and collapse the next level into one blob.
            new_adj[ci][cj] = new_adj[ci].get(cj, 0.0) + w
    return new_adj, remap


def louvain(
    node_ids: list[str],
    edges: list[dict[str, Any]],
    resolution: float = 1.0,
    seed: int = 42,
) -> list[int]:
    """Deterministic (seeded) multilevel Louvain. Returns a community id
    per node, renumbered by first occurrence in node order."""
    n = len(node_ids)
    if n == 0:
        return []
    rng = random.Random(seed)
    adj = _undirected_adjacency(node_ids, edges)
    # membership[i] = current super-node index for original node i
    membership = list(range(n))
    cur_adj = adj
    for _level in range(20):
        comm = _louvain_level(cur_adj, resolution, rng)
        n_comm = len(set(comm))
        if n_comm == len(cur_adj):
            break
        cur_adj, remap = _aggregate(cur_adj, comm)
        membership = [remap[comm[m]] for m in membership]
        if len(cur_adj) == 1:
            break
    # Renumber by first occurrence for stable ids.
    renumber: dict[int, int] = {}
    out = []
    for m in membership:
        if m not in renumber:
            renumber[m] = len(renumber)
        out.append(renumber[m])
    return out


def modularity(
    node_ids: list[str],
    edges: list[dict[str, Any]],
    comm: list[int],
    resolution: float = 1.0,
) -> float:
    adj = _undirected_adjacency(node_ids, edges)
    degree = [sum(a.values()) for a in adj]
    m2 = sum(degree)
    if m2 == 0:
        return 0.0
    internal: dict[int, float] = defaultdict(float)
    comm_deg: dict[int, float] = defaultdict(float)
    for i in range(len(node_ids)):
        comm_deg[comm[i]] += degree[i]
        for j, w in adj[i].items():
            if comm[j] == comm[i]:
                internal[comm[i]] += w
    q = 0.0
    for c, degree_in_cluster in comm_deg.items():
        q += internal[c] / m2 - resolution * (degree_in_cluster / m2) ** 2
    return q


# ---------------------------------------------------------------------------
# Cluster analysis / Sybil flagging / risk propagation
# ---------------------------------------------------------------------------
def analyze_clusters(
    node_ids: list[str],
    edges: list[dict[str, Any]],
    comm: list[int],
    trust: list[float],
    verified_ids: set[str],
) -> list[dict[str, Any]]:
    """Per-cluster conductance, density, avg trust, and Sybil verdict.

    A cluster is flagged Sybil when it is sizeable (>=3), insular
    (conductance <= 0.25: few edges leave it), internally dense, holds low
    seed-anchored trust, and contains no human-verified member.
    """
    index = {nid: i for i, nid in enumerate(node_ids)}
    members: dict[int, list[int]] = defaultdict(list)
    for i, c in enumerate(comm):
        members[c].append(i)
    internal: defaultdict[int, float] = defaultdict(float)
    cut: defaultdict[int, float] = defaultdict(float)
    internal_edges: defaultdict[int, int] = defaultdict(int)
    seen_pairs: set[tuple[int, int, str]] = set()
    for e in edges:
        s, t = index.get(e["source"]), index.get(e["target"])
        if s is None or t is None or s == t or e["type"] == "CONTRADICTS":
            continue
        w = min(max(float(e.get("weight", 1.0)), 0.0), MAX_EDGE_WEIGHT)
        if comm[s] == comm[t]:
            internal[comm[s]] += w
            pair = (min(s, t), max(s, t), e["type"])
            if pair not in seen_pairs:
                seen_pairs.add(pair)
                internal_edges[comm[s]] += 1
        else:
            cut[comm[s]] += w
            cut[comm[t]] += w
    clusters = []
    for cid in sorted(members):
        mem = members[cid]
        size = len(mem)
        vol = 2 * internal[cid] + cut[cid]
        conductance = (cut[cid] / vol) if vol > 0 else 1.0
        possible = size * (size - 1) / 2
        density = (internal_edges[cid] / possible) if possible > 0 else 0.0
        avg_trust = sum(trust[i] for i in mem) / size if size else 0.0
        verified_count = sum(1 for i in mem if node_ids[i] in verified_ids)
        has_verified = verified_count > 0
        # A single verified member does not shield a large insular ring:
        # the exemption only holds when verified members are a meaningful
        # fraction (>=20%) of the cluster, or trust is not low.
        shielded = has_verified and (verified_count / size >= 0.2 or avg_trust >= 0.2)
        sybil = (
            size >= 3
            and not shielded
            and conductance <= 0.25
            and density >= 0.25
            and avg_trust < 0.35
        )
        clusters.append(
            {
                "id": cid,
                "size": size,
                "sybil": sybil,
                "conductance": conductance,
                "density": density,
                "avg_trust": avg_trust,
                "members": [node_ids[i] for i in mem],
                "props": {"hasVerified": has_verified, "verifiedCount": verified_count},
            }
        )
    return clusters


def apply_insular_penalty(
    trust: list[float], comm: list[int], clusters: list[dict[str, Any]]
) -> list[float]:
    """Conductance-aware damping adjustment: nodes in insular, unverified,
    low-trust clusters have their trust scaled down further (factor between
    0.3 and 1.0, worse for lower conductance). Verified-anchored communities
    are untouched, so legitimate tight-knit groups are not punished."""
    factor: dict[int, float] = {}
    for c in clusters:
        verified_frac = (
            c["props"].get("verifiedCount", 0) / c["size"] if c["size"] else 0
        )
        if (
            c["size"] >= 3
            and verified_frac < 0.2
            and c["conductance"] <= 0.25
            and c["avg_trust"] < 0.35
        ):
            factor[c["id"]] = 0.3 + 0.7 * (c["conductance"] / 0.25)
    if not factor:
        return trust
    return [t * factor.get(comm[i], 1.0) for i, t in enumerate(trust)]


def bad_node_ids(nodes: list[dict[str, Any]], contradicted_ids: set[str]) -> set[str]:
    bad = set(contradicted_ids)
    for n in nodes:
        p = n.get("props") or {}
        if (
            p.get("denied")
            or p.get("quarantined")
            or p.get("frozen")
            or p.get("compromised")
        ):
            bad.add(n["id"])
    return bad


def risk_distances(
    node_ids: list[str], edges: list[dict[str, Any]], bad_ids: set[str]
) -> dict[str, float]:
    """Multi-source Dijkstra on the reversed graph from bad nodes.

    Edge cost = 1/weight, so a strong direct PAYS/ENDORSES edge to a bad
    node yields a small risk distance. Nodes that cannot reach a bad node
    are absent from the result (distance = None upstream).
    """
    index = {nid: i for i, nid in enumerate(node_ids)}
    rev: list[list[tuple[int, float]]] = [[] for _ in node_ids]
    for e in edges:
        s, t = index.get(e["source"]), index.get(e["target"])
        if s is None or t is None or e["type"] == "CONTRADICTS":
            continue
        w = max(float(e.get("weight", 1.0)), 1e-6)
        rev[t].append((s, 1.0 / min(w, MAX_EDGE_WEIGHT)))
    dist: dict[int, float] = {}
    heap: list[tuple[float, int]] = []
    for b in bad_ids:
        if b in index:
            dist[index[b]] = 0.0
            heapq.heappush(heap, (0.0, index[b]))
    while heap:
        d, u = heapq.heappop(heap)
        if d > dist.get(u, math.inf):
            continue
        for v, cost in rev[u]:
            nd = d + cost
            if nd < dist.get(v, math.inf):
                dist[v] = nd
                heapq.heappush(heap, (nd, v))
    return {node_ids[i]: d for i, d in dist.items()}


def shortest_path(
    node_ids: list[str], edges: list[dict[str, Any]], source: str, target: str
) -> tuple[list[str], float | None]:
    """Dijkstra from source to target over directed edges (cost 1/weight)."""
    index = {nid: i for i, nid in enumerate(node_ids)}
    if source not in index or target not in index:
        return [], None
    if source == target:
        return [source], 0.0
    adj: list[list[tuple[int, float]]] = [[] for _ in node_ids]
    for e in edges:
        s, t = index.get(e["source"]), index.get(e["target"])
        if s is None or t is None:
            continue
        w = max(float(e.get("weight", 1.0)), 1e-6)
        adj[s].append((t, 1.0 / min(w, MAX_EDGE_WEIGHT)))
    dist = {index[source]: 0.0}
    prev: dict[int, int] = {}
    heap = [(0.0, index[source])]
    goal = index[target]
    while heap:
        d, u = heapq.heappop(heap)
        if d > dist.get(u, math.inf):
            continue
        if u == goal:
            break
        for v, cost in adj[u]:
            nd = d + cost
            if nd < dist.get(v, math.inf):
                dist[v] = nd
                prev[v] = u
                heapq.heappush(heap, (nd, v))
    if goal not in dist:
        return [], None
    path = [goal]
    while path[-1] != index[source]:
        path.append(prev[path[-1]])
    path.reverse()
    return [node_ids[i] for i in path], dist[goal]


def recompute_all(
    nodes: list[dict[str, Any]],
    edges: list[dict[str, Any]],
    contradicted_ids: set[str],
    seed: int = 42,
) -> dict[str, Any]:
    """Full analytics pass: PPR -> Louvain -> cluster/Sybil -> penalty ->
    risk distances. Returns scores + clusters ready for GraphStore."""
    node_ids = [n["id"] for n in nodes]
    verified = {n["id"] for n in nodes if (n.get("props") or {}).get("verified")}
    seeds = verified or {n["id"] for n in nodes if n["type"] == "Policy"}
    ppr = personalized_pagerank(node_ids, edges, seeds)
    trust = normalize_trust(ppr)
    comm = louvain(node_ids, edges, seed=seed)
    clusters = analyze_clusters(node_ids, edges, comm, trust, verified)
    trust = apply_insular_penalty(trust, comm, clusters)
    # Re-evaluate sybil with penalized trust (avg_trust only drops).
    clusters = analyze_clusters(node_ids, edges, comm, trust, verified)
    sybil_clusters = {c["id"] for c in clusters if c["sybil"]}
    risk = risk_distances(node_ids, edges, bad_node_ids(nodes, contradicted_ids))
    scores = [
        {
            "node_id": nid,
            "trust": trust[i],
            "sybil": comm[i] in sybil_clusters,
            "cluster": comm[i],
            "risk_distance": risk.get(nid),
        }
        for i, nid in enumerate(node_ids)
    ]
    return {
        "scores": scores,
        "clusters": clusters,
        "sybil_clusters": [c for c in clusters if c["sybil"]],
    }
