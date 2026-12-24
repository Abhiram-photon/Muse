"""Time-Travel Incident Replay: event-sourced as-of reconstruction.

Every graph mutation (node/edge upsert or delete, contradiction
upsert/status change) is appended to ``timeline_log`` with the full
post-mutation entity state and a timestamp (see db.GraphStore); payment /
reputation / validation events already carry ``ts`` in ``events``.  A
snapshot at time T replays log rows with ``ts <= T`` in (ts, id) order —
plain dict assignment/deletion, O(log rows) — then re-runs the existing
analytics (Personalized PageRank + Louvain + Sybil flagging) on the
reconstructed graph, so trust/sybil state is exactly what the live engine
would have computed from that graph.  Contradictions are replayed from
the log too, so a contradiction resolved after T still shows as open at T.

Snapshots are cached (bounded LRU) keyed by (T, timeline version at T):
the version changes iff a log entry or event at/before T is inserted, so
scrubbing back and forth over a stable history is a cache hit while a
backdated insert still invalidates correctly.
"""

from __future__ import annotations

import math
import threading
from collections import OrderedDict
from datetime import UTC, datetime
from typing import Any

from . import algorithms
from .db import GraphStore

# Accept timestamps in [1970, 2100]; anything outside is a client error,
# not a snapshot of the far future/past.
_MIN_TS = 0.0
_MAX_TS = 4_102_444_800.0  # 2100-01-01T00:00:00Z
# Numeric values at/above this are epoch milliseconds; below it, epoch
# seconds (1.7e9 s vs 1.7e12 ms for the current era — no overlap).
_MS_THRESHOLD = 1e11


def parse_timestamp(value: object, field: str = "timestamp") -> float:
    """Parse an ISO-8601 string or epoch ms/seconds into epoch seconds.

    Raises ValueError with a client-facing message on anything else."""
    if value is None or (isinstance(value, str) and not value.strip()):
        raise ValueError(f"{field} is required (ISO-8601 or epoch milliseconds)")
    if isinstance(value, bool):
        raise ValueError(  # noqa: TRY004 - public API validation uses ValueError
            f"{field} must be an ISO-8601 timestamp or epoch milliseconds"
        )
    ts: float | None = None
    if isinstance(value, (int, float)):
        ts = float(value)
    else:
        text = str(value).strip()
        try:
            ts = float(text)
        except ValueError:
            try:
                dt = datetime.fromisoformat(
                    text.replace("Z", "+00:00").replace("z", "+00:00")
                )
            except ValueError:
                raise ValueError(
                    f"{field} must be an ISO-8601 timestamp or epoch "
                    f"milliseconds, got {text[:64]!r}"
                ) from None
            if dt.tzinfo is None:  # naive ISO is read as UTC
                dt = dt.replace(tzinfo=UTC)
            ts = dt.timestamp()
    if ts is None or not math.isfinite(ts):
        raise ValueError(f"{field} must be a finite timestamp")
    if abs(ts) >= _MS_THRESHOLD:
        ts = ts / 1000.0
    if not (_MIN_TS <= ts <= _MAX_TS):
        raise ValueError(
            f"{field} is outside the supported range (1970-01-01 to 2100-01-01 UTC)"
        )
    return ts


def iso(ts: float | None) -> str | None:
    """Epoch seconds -> ISO-8601 UTC with millisecond precision (…Z)."""
    if ts is None:
        return None
    return (
        datetime.fromtimestamp(ts, tz=UTC)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def epoch_ms(ts: float | None) -> int | None:
    return None if ts is None else round(ts * 1000)


class Timeline:
    """Snapshot/diff/events over one GraphStore, with a bounded cache."""

    CACHE_SIZE = 32

    def __init__(self, store: GraphStore) -> None:
        self.store = store
        self._cache: OrderedDict[tuple[Any, ...], dict[str, Any]] = OrderedDict()
        self._lock = threading.Lock()

    # -- range -------------------------------------------------------------
    def range(self) -> dict[str, Any]:
        bounds = self.store.timeline_bounds()
        return {
            "minTs": iso(bounds["min_ts"]),
            "maxTs": iso(bounds["max_ts"]),
            "minTsMs": epoch_ms(bounds["min_ts"]),
            "maxTsMs": epoch_ms(bounds["max_ts"]),
            # Payment/reputation/etc. events (the `events` table), matching
            # snapshot counts.events; timelineEntries additionally counts
            # graph-mutation log entries (node/edge/contradiction changes).
            "eventCount": bounds["event_count"],
            "timelineEntries": bounds["event_count"] + bounds["log_count"],
        }

    # -- snapshot ------------------------------------------------------------
    def snapshot(self, at: float) -> dict[str, Any]:
        """Graph state as of `at` (epoch seconds).

        The returned dict is the cached snapshot: treat it as read-only
        (deep-copying ~10k edges per scrub tick would dominate latency)."""
        return self._snapshot(at)

    def _snapshot(self, at: float) -> dict[str, Any]:
        key = (at, self.store.timeline_version(at))
        with self._lock:
            hit = self._cache.get(key)
            if hit is not None:
                self._cache.move_to_end(key)
                return hit
        snap = self._build_snapshot(at)
        with self._lock:
            # A concurrent insert may have changed the version while we
            # built; only cache if the key is still current.
            if self.store.timeline_version(at) == key[1]:
                self._cache[key] = snap
                self._cache.move_to_end(key)
                while len(self._cache) > self.CACHE_SIZE:
                    self._cache.popitem(last=False)
        return snap

    def _build_snapshot(self, at: float) -> dict[str, Any]:
        nodes: dict[str, dict[str, Any]] = {}
        edges: dict[str, dict[str, Any]] = {}
        contradictions: dict[int, dict[str, Any]] = {}
        for entry in self.store.timeline_log_upto(at):
            kind, payload = entry["kind"], entry["payload"]
            if kind == "node_upsert":
                nodes[payload["id"]] = payload
            elif kind == "node_delete":
                nodes.pop(payload["id"], None)
            elif kind == "edge_upsert":
                edges[payload["id"]] = payload
            elif kind == "edge_delete":
                edges.pop(payload["id"], None)
            elif kind == "contradiction_upsert":
                contradictions[payload["id"]] = payload
            elif kind == "contradiction_status":
                current = contradictions.get(payload["id"])
                if current is not None:
                    contradictions[payload["id"]] = {
                        **current,
                        "status": payload["status"],
                    }
        # Edges whose endpoints do not exist yet/anymore at T are not part
        # of the graph at T (they reappear if the endpoint is recreated).
        live_edges = [
            e for e in edges.values() if e["source"] in nodes and e["target"] in nodes
        ]
        live_edges.sort(key=lambda e: (e["source"], e["target"], e["type"]))
        node_list = [nodes[nid] for nid in sorted(nodes)]
        open_contradictions = sorted(
            (c for c in contradictions.values() if c.get("status") == "open"),
            key=lambda c: c["id"],
        )
        contradicted: set[str] = set()
        for c in open_contradictions:
            contradicted.update(c.get("nodeIds") or [])

        result = algorithms.recompute_all(node_list, live_edges, contradicted)
        score_by_id = {s["node_id"]: s for s in result["scores"]}
        out_nodes = []
        trust: dict[str, float] = {}
        for node in node_list:
            score = score_by_id.get(node["id"], {})
            value = float(score.get("trust") or 0.0)
            trust[node["id"]] = value
            # Same shape as GET /graph nodes.
            out_nodes.append(
                {
                    "id": node["id"],
                    "type": node["type"],
                    "label": node.get("label", ""),
                    "props": node.get("props") or {},
                    "trust": value,
                    "sybil": bool(score.get("sybil")),
                    "cluster": score.get("cluster"),
                }
            )
        sybil_clusters = [
            {
                "id": c["id"],
                "size": c["size"],
                "sybil": True,
                "conductance": c["conductance"],
                "avgTrust": c["avg_trust"],
                "density": c["density"],
                "members": sorted(c["members"]),
            }
            for c in sorted(result["sybil_clusters"], key=lambda c: c["id"])
        ]
        out_contradictions = [
            {
                **c,
                "createdAtMs": epoch_ms(c.get("createdAt")),
            }
            for c in open_contradictions
        ]
        return {
            "at": iso(at),
            "atMs": epoch_ms(at),
            "nodes": out_nodes,
            "edges": live_edges,
            "trust": trust,
            "sybilClusters": sybil_clusters,
            "contradictions": out_contradictions,
            "counts": {
                "nodes": len(out_nodes),
                "edges": len(live_edges),
                "events": self.store.event_count_upto(at),
                "sybilClusters": len(sybil_clusters),
                "contradictions": len(out_contradictions),
            },
        }

    # -- diff ----------------------------------------------------------------
    def diff(self, from_ts: float, to_ts: float) -> dict[str, Any]:
        before = self._snapshot(from_ts)
        after = self._snapshot(to_ts)
        before_nodes = {n["id"]: n for n in before["nodes"]}
        after_nodes = {n["id"]: n for n in after["nodes"]}
        before_edges = {e["id"]: e for e in before["edges"]}
        after_edges = {e["id"]: e for e in after["edges"]}

        trust_deltas = []
        for nid in sorted(set(before_nodes) | set(after_nodes)):
            b = before["trust"].get(nid, 0.0)
            a = after["trust"].get(nid, 0.0)
            if abs(a - b) > 1e-9:
                node = after_nodes.get(nid) or before_nodes[nid]
                trust_deltas.append(
                    {
                        "nodeId": nid,
                        "label": node.get("label", nid),
                        "before": b,
                        "after": a,
                        "delta": a - b,
                    }
                )
        trust_deltas.sort(key=lambda d: (-abs(d["delta"]), d["nodeId"]))

        before_open = {c["id"]: c for c in before["contradictions"]}
        after_open = {c["id"]: c for c in after["contradictions"]}
        # A cluster is new when no earlier Sybil cluster shares at least
        # half its members (cluster ids are per-snapshot Louvain labels,
        # so identity is by membership, not id).
        before_member_sets = [set(c["members"]) for c in before["sybilClusters"]]
        new_clusters = []
        for cluster in after["sybilClusters"]:
            members = set(cluster["members"])
            if not any(
                len(members & prev) * 2 >= len(members) for prev in before_member_sets
            ):
                new_clusters.append(cluster)

        return {
            "from": iso(from_ts),
            "to": iso(to_ts),
            "fromMs": epoch_ms(from_ts),
            "toMs": epoch_ms(to_ts),
            "addedNodes": [
                after_nodes[nid] for nid in sorted(set(after_nodes) - set(before_nodes))
            ],
            "removedNodes": [
                before_nodes[nid]
                for nid in sorted(set(before_nodes) - set(after_nodes))
            ],
            "addedEdges": [
                after_edges[eid] for eid in sorted(set(after_edges) - set(before_edges))
            ],
            "removedEdges": [
                before_edges[eid]
                for eid in sorted(set(before_edges) - set(after_edges))
            ],
            "trustDeltas": trust_deltas,
            "newContradictions": [
                after_open[cid] for cid in sorted(set(after_open) - set(before_open))
            ],
            "resolvedContradictions": [
                before_open[cid] for cid in sorted(set(before_open) - set(after_open))
            ],
            "newSybilClusters": new_clusters,
        }

    # -- events ---------------------------------------------------------------
    def events(
        self, from_ts: float | None, to_ts: float | None, limit: int
    ) -> dict[str, Any]:
        """Chronological replay markers: payment/reputation events merged
        with graph-mutation log entries, oldest first, capped at `limit`
        (fetching `limit` from each source is enough to determine the
        merged first `limit`)."""
        bounds = self.store.timeline_bounds()
        lo = bounds["min_ts"] if from_ts is None else from_ts
        hi = bounds["max_ts"] if to_ts is None else to_ts
        if lo is None or hi is None or lo > hi:
            return {
                "events": [],
                "count": 0,
                "total": 0,
                "truncated": False,
                "from": iso(lo),
                "to": iso(hi),
                "fromMs": epoch_ms(lo),
                "toMs": epoch_ms(hi),
            }
        log_total, event_total = self.store.timeline_range_counts(lo, hi)
        merged: list[tuple[float, str, dict[str, Any]]] = []
        for entry in self.store.timeline_log_range(lo, hi, limit):
            merged.append((entry["ts"], f"log:{entry['id']}", _log_event(entry)))
        for ev in self.store.events_range(lo, hi, limit):
            merged.append((ev["ts"], f"event:{ev['id']}", _payment_event(ev)))
        merged.sort(key=lambda item: (item[0], item[1]))
        page = [item[2] for item in merged[:limit]]
        total = log_total + event_total
        return {
            "events": page,
            "count": len(page),
            "total": total,
            "truncated": total > len(page),
            "from": iso(lo),
            "to": iso(hi),
            "fromMs": epoch_ms(lo),
            "toMs": epoch_ms(hi),
        }


def _log_event(entry: dict[str, Any]) -> dict[str, Any]:
    payload = entry["payload"]
    kind = entry["kind"]
    node_ids: list[str] = []
    # props carries the entity's own props plus the identifying fields a
    # marker needs; the full log payload would duplicate id/label/type.
    props: dict[str, Any] = {}
    if kind.startswith("node_"):
        node_ids = [payload.get("id", entry["entity_id"])]
        summary = f"{kind} {payload.get('label') or entry['entity_id']}"
        props = {
            **(payload.get("props") or {}),
            "nodeType": payload.get("type"),
            "label": payload.get("label"),
        }
    elif kind.startswith("edge_"):
        node_ids = [payload.get("source"), payload.get("target")]
        node_ids = [n for n in node_ids if n]
        summary = (
            f"{kind} {payload.get('source')} "
            f"-{payload.get('type')}-> {payload.get('target')}"
        )
        props = {
            **(payload.get("props") or {}),
            "source": payload.get("source"),
            "target": payload.get("target"),
            "edgeType": payload.get("type"),
            "weight": payload.get("weight"),
        }
    elif kind.startswith("contradiction_"):
        node_ids = list(payload.get("nodeIds") or [])
        summary = payload.get("title") or f"{kind} {entry['entity_id']}"
        props = payload
    else:
        summary = f"{kind} {entry['entity_id']}"
        props = payload
    return {
        "id": f"log:{entry['id']}",
        "ts": iso(entry["ts"]),
        "tsMs": epoch_ms(entry["ts"]),
        "kind": kind,
        "type": kind,
        "entityId": entry["entity_id"],
        "summary": summary,
        "nodeIds": node_ids,
        "agent": None,
        "seller": None,
        "amountAtomic": None,
        "resourceUrl": None,
        "correlationId": None,
        "props": props,
    }


def _payment_event(ev: dict[str, Any]) -> dict[str, Any]:
    node_ids = []
    if ev.get("agent"):
        node_ids.append(f"agent:{ev['agent']}")
    if ev.get("seller"):
        node_ids.append(f"seller:{ev['seller']}")
    summary = ev["kind"]
    if ev.get("agent") and ev.get("seller"):
        summary = f"{ev['kind']} {ev['agent']} -> {ev['seller']}"
        if ev.get("amount_atomic") is not None:
            summary += f" ({ev['amount_atomic']} atomic)"
    return {
        "id": f"event:{ev['id']}",
        "ts": iso(ev["ts"]),
        "tsMs": epoch_ms(ev["ts"]),
        "kind": ev["kind"],
        "type": ev["kind"],
        "entityId": None,
        "summary": summary,
        "nodeIds": node_ids,
        "agent": ev.get("agent"),
        "seller": ev.get("seller"),
        "amountAtomic": ev.get("amount_atomic"),
        "resourceUrl": ev.get("resource_url"),
        "correlationId": ev.get("correlation_id"),
        "props": ev.get("props") or {},
    }
