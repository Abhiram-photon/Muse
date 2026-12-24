"""SQLite store for AegisGraph.

Threading model: one connection per thread (threading.local), WAL mode so
readers never block the writer, and a process-wide re-entrant write lock that
serializes all mutations (SQLite allows a single writer anyway; serializing in
process avoids SQLITE_BUSY churn under concurrent guardrail checks).
Every query is parameterized. FTS5 MATCH strings are built only from
sanitized, quoted prefix terms (see sanitize_fts_query).
"""

from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import threading
import time
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any, TypeVar, overload

_CursorT = TypeVar("_CursorT", bound=sqlite3.Cursor)

SCHEMA = """
CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    props TEXT NOT NULL DEFAULT '{}',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_nodes_type_label ON nodes(type, label);
CREATE TABLE IF NOT EXISTS edges (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    target TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    weight REAL NOT NULL DEFAULT 1.0,
    props TEXT NOT NULL DEFAULT '{}',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    UNIQUE(source, target, type)
);
CREATE INDEX IF NOT EXISTS idx_edges_source_type ON edges(source, type);
CREATE INDEX IF NOT EXISTS idx_edges_target_type ON edges(target, type);
CREATE INDEX IF NOT EXISTS idx_edges_type_source ON edges(type, source);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    agent TEXT,
    seller TEXT,
    amount_atomic INTEGER,
    resource_url TEXT,
    correlation_id TEXT,
    dedupe_key TEXT UNIQUE,
    ts REAL NOT NULL,
    props TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_events_agent_ts ON events(agent, ts);
CREATE INDEX IF NOT EXISTS idx_events_agent_seller_ts ON events(agent, seller, ts);
CREATE INDEX IF NOT EXISTS idx_events_kind_ts ON events(kind, ts);
CREATE TABLE IF NOT EXISTS contradictions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'high',
    title TEXT NOT NULL,
    expected TEXT NOT NULL DEFAULT '{}',
    actual TEXT NOT NULL DEFAULT '{}',
    diff TEXT NOT NULL DEFAULT '',
    node_ids TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'open',
    dedupe_key TEXT NOT NULL UNIQUE,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contradictions_status_kind ON contradictions(status, kind);
CREATE TABLE IF NOT EXISTS trust_scores (
    node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
    trust REAL NOT NULL DEFAULT 0,
    sybil INTEGER NOT NULL DEFAULT 0,
    cluster_id INTEGER,
    risk_distance REAL,
    updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_trust_cluster_sybil ON trust_scores(cluster_id, sybil);
CREATE TABLE IF NOT EXISTS clusters (
    id INTEGER PRIMARY KEY,
    size INTEGER NOT NULL,
    sybil INTEGER NOT NULL DEFAULT 0,
    conductance REAL NOT NULL DEFAULT 1,
    avg_trust REAL NOT NULL DEFAULT 0,
    density REAL NOT NULL DEFAULT 0,
    props TEXT NOT NULL DEFAULT '{}',
    updated_at REAL NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
    node_id, label, props_text, tokenize='porter unicode61'
);
-- Event-sourced timeline (upgrade 3): append-only log of every graph
-- mutation, carrying the full post-mutation state of the entity so an
-- as-of snapshot is a deterministic replay of rows with ts <= T.
-- Payment/reputation events stay in `events` (merged at read time).
CREATE TABLE IF NOT EXISTS timeline_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL,
    kind TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    dedupe_key TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_timeline_log_ts_id ON timeline_log(ts, id);
CREATE INDEX IF NOT EXISTS idx_timeline_log_entity_ts ON timeline_log(entity_id, ts);
CREATE INDEX IF NOT EXISTS idx_events_ts_id ON events(ts, id);
CREATE INDEX IF NOT EXISTS idx_nodes_created_at ON nodes(created_at);
CREATE INDEX IF NOT EXISTS idx_edges_created_at ON edges(created_at);
CREATE INDEX IF NOT EXISTS idx_contradictions_created_at ON contradictions(created_at);
"""

_FTS_TOKEN = re.compile(r"[A-Za-z0-9_]+")


def sanitize_fts_query(q: str, max_terms: int = 8) -> str:
    """Build a safe FTS5 MATCH expression from arbitrary user input.

    Only alphanumeric/underscore tokens survive; each is double-quoted (so it
    can never act as an operator, column filter, NEAR, etc.) and given a
    prefix wildcard. Terms are ANDed implicitly by FTS5. Returns '' when no
    usable token exists (caller should return no results rather than run a
    MATCH, which would be a syntax error).
    """
    terms = _FTS_TOKEN.findall(q or "")[:max_terms]
    # Cap term length to avoid pathological prefix scans.
    terms = [t[:64] for t in terms if t]
    return " ".join(f'"{t}"*' for t in terms)


def _props_text(node_id: str, label: str, props: dict[str, Any]) -> str:
    parts = [node_id, label]
    for k, v in props.items():
        parts.append(str(k))
        if isinstance(v, (str, int, float, bool)):
            parts.append(str(v))
        elif isinstance(v, list):
            parts.extend(str(x) for x in v if isinstance(x, (str, int, float)))
    return " ".join(parts)


def _row_node(r: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": r["id"],
        "type": r["type"],
        "label": r["label"],
        "props": json.loads(r["props"] or "{}"),
    }


def _row_edge(r: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": r["id"],
        "source": r["source"],
        "target": r["target"],
        "type": r["type"],
        "weight": r["weight"],
        "props": json.loads(r["props"] or "{}"),
    }


def edge_id(source: str, target: str, type_: str) -> str:
    return f"{source}|{type_}|{target}"


class _ClosingCursor(sqlite3.Cursor):
    """Cursor that closes itself once its result is consumed.

    An unexhausted SELECT (e.g. fetchone() on a point lookup) keeps a read
    snapshot open on its connection, which pins the WAL: checkpoints can
    never truncate it, the WAL grows without bound, and every subsequent
    read/write slows down. Closing on fetch prevents that leak."""

    def fetchone(self) -> Any:
        try:
            return super().fetchone()
        finally:
            self.close()

    def fetchall(self) -> Any:
        try:
            return super().fetchall()
        finally:
            self.close()

    def __next__(self) -> Any:
        try:
            return super().__next__()
        except StopIteration:
            self.close()
            raise


class _Connection(sqlite3.Connection):
    @overload
    def cursor(self, factory: None = None) -> _ClosingCursor: ...

    @overload
    def cursor(self, factory: Callable[[sqlite3.Connection], _CursorT]) -> _CursorT: ...

    def cursor(
        self, factory: Callable[[sqlite3.Connection], sqlite3.Cursor] | None = None
    ) -> sqlite3.Cursor:
        return super().cursor(factory or _ClosingCursor)

    def execute(self, sql: str, parameters: Any = ()) -> sqlite3.Cursor:
        return self.cursor().execute(sql, parameters)


class GraphStore:
    def __init__(self, path: str | Path) -> None:
        self.path = str(path)
        if self.path != ":memory:":
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self._local = threading.local()
        self._write_lock = threading.RLock()
        conn = self._conn()
        with self._write_lock:
            conn.executescript(SCHEMA)
            conn.commit()
            self._backfill_timeline(conn)

    # -- connections -----------------------------------------------------
    def _conn(self) -> sqlite3.Connection:
        conn = getattr(self._local, "conn", None)
        if conn is None:
            conn = sqlite3.connect(
                self.path,
                timeout=10.0,
                factory=_Connection,
                check_same_thread=False,
                isolation_level=None,
            )  # explicit txns
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            conn.execute("PRAGMA foreign_keys=ON")
            conn.execute("PRAGMA busy_timeout=5000")
            conn.execute("PRAGMA temp_store=MEMORY")
            # Keep WAL checkpoints off the request path: a checkpoint on
            # COMMIT stalls writers for seconds once the WAL grows.
            conn.execute("PRAGMA wal_autocheckpoint=10000")
            conn.execute("PRAGMA journal_size_limit=67108864")
            self._local.conn = conn
        return conn

    def checkpoint(self) -> None:
        """Passive WAL checkpoint; call from a background thread only."""
        try:
            self._conn().execute("PRAGMA wal_checkpoint(PASSIVE)")
        except sqlite3.Error:
            # A closed/locked connection must not kill the background flusher.
            return

    def close(self) -> None:
        conn = getattr(self._local, "conn", None)
        if conn is not None:
            conn.close()
            self._local.conn = None

    # -- timeline log ------------------------------------------------------
    def _log_timeline(
        self,
        conn: sqlite3.Connection,
        ts: float,
        kind: str,
        entity_id: str,
        payload: dict[str, Any],
    ) -> None:
        """Append one mutation to the event-sourced timeline.

        The dedupe key hashes (kind, entity, ts, full payload), so
        re-seeding a deterministic history (same timestamps, same states)
        is idempotent, while any genuinely different state at the same
        instant is still recorded."""
        body = json.dumps(payload, sort_keys=True, default=str)
        # Suppress no-op entries: re-scans and re-ingests upsert identical
        # state repeatedly, and logging each would grow the timeline
        # without changing any as-of snapshot. Only when the latest entry
        # for this entity (upsert or its delete/status counterpart) is at
        # or before this timestamp and carries the identical payload.
        pair = {
            "node_upsert": ("node_upsert", "node_delete"),
            "edge_upsert": ("edge_upsert", "edge_delete"),
            "contradiction_upsert": ("contradiction_upsert", "contradiction_status"),
        }.get(kind)
        if pair:
            latest = conn.execute(
                "SELECT kind, ts, payload FROM timeline_log "
                "WHERE entity_id=? AND kind IN (?,?) "
                "ORDER BY ts DESC, id DESC LIMIT 1",
                (entity_id, pair[0], pair[1]),
            ).fetchone()
            if (
                latest
                and latest[0] == kind
                and latest[1] <= float(ts)
                and latest[2] == body
            ):
                return
        dedupe = hashlib.sha256(
            f"{kind}|{entity_id}|{ts:.6f}|{body}".encode()
        ).hexdigest()
        conn.execute(
            "INSERT OR IGNORE INTO timeline_log(ts,kind,entity_id,payload,dedupe_key) "
            "VALUES(?,?,?,?,?)",
            (float(ts), kind, entity_id, body, dedupe),
        )

    def _backfill_timeline(self, conn: sqlite3.Connection) -> None:
        """Migration for pre-timeline databases: if the log is empty but
        the graph is not, synthesize one entry per existing node/edge/
        contradiction at its created_at (current props/weight; earlier
        prop history was never recorded and cannot be invented). A
        resolved contradiction also gets a status entry at updated_at.
        Runs once; CREATE TABLE IF NOT EXISTS above covers the schema."""
        row = conn.execute("SELECT COUNT(*) FROM timeline_log").fetchone()
        if row and row[0]:
            return
        nodes = conn.execute("SELECT * FROM nodes ORDER BY created_at, id").fetchall()
        if not nodes:
            return
        conn.execute("BEGIN IMMEDIATE")
        try:
            for r in nodes:
                self._log_timeline(
                    conn, r["created_at"], "node_upsert", r["id"], _row_node(r)
                )
            for r in conn.execute(
                "SELECT * FROM edges ORDER BY created_at, id"
            ).fetchall():
                self._log_timeline(
                    conn, r["created_at"], "edge_upsert", r["id"], _row_edge(r)
                )
            for r in conn.execute(
                "SELECT * FROM contradictions ORDER BY created_at, id"
            ).fetchall():
                payload = self._row_contradiction(r)
                payload["status"] = "open"
                self._log_timeline(
                    conn,
                    r["created_at"],
                    "contradiction_upsert",
                    f"contradiction:{r['id']}",
                    payload,
                )
                if r["status"] != "open":
                    self._log_timeline(
                        conn,
                        max(r["updated_at"], r["created_at"]),
                        "contradiction_status",
                        f"contradiction:{r['id']}",
                        {"id": r["id"], "status": r["status"]},
                    )
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise

    # -- nodes -----------------------------------------------------------
    def upsert_node(
        self,
        node_id: str,
        type_: str,
        label: str = "",
        props: dict[str, Any] | None = None,
        merge: bool = True,
        ts: float | None = None,
    ) -> dict[str, Any]:
        with self._write_lock:
            conn = self._conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                out = self._upsert_node(
                    conn, node_id, type_, label, props or {}, merge, ts
                )
                conn.execute("COMMIT")
                return out
            except Exception:
                conn.execute("ROLLBACK")
                raise

    def _upsert_node(
        self,
        conn: sqlite3.Connection,
        node_id: str,
        type_: str,
        label: str,
        props: dict[str, Any],
        merge: bool = True,
        ts: float | None = None,
        idempotent: bool = False,
    ) -> dict[str, Any]:
        now = float(ts) if ts is not None else time.time()
        row = conn.execute("SELECT * FROM nodes WHERE id=?", (node_id,)).fetchone()
        if (
            idempotent
            and ts is not None
            and row is not None
            and conn.execute(
                "SELECT 1 FROM timeline_log WHERE kind='node_upsert' "
                "AND entity_id=? AND ts=?",
                (node_id, now),
            ).fetchone()
        ):
            # Deterministic re-seed: this exact state transition is already
            # recorded; re-applying would merge later props into the
            # historical entry and corrupt replay.
            return _row_node(row)
        if row and merge:
            merged = {**json.loads(row["props"] or "{}"), **props}
            # Union list-valued props (endpoint lists etc.) instead of clobbering.
            for k, v in props.items():
                old = json.loads(row["props"] or "{}").get(k)
                if isinstance(v, list) and isinstance(old, list):
                    # Cap union growth so repeated ingest cannot bloat props.
                    merged[k] = list(dict.fromkeys([*old, *v]))[:100]
            props = merged
            label = label or row["label"]
        conn.execute(
            "INSERT INTO nodes(id,type,label,props,created_at,updated_at) VALUES(?,?,?,?,?,?) "
            "ON CONFLICT(id) DO UPDATE SET type=excluded.type,label=excluded.label,"
            "props=excluded.props,"
            "updated_at=MAX(nodes.updated_at, excluded.updated_at)",
            (node_id, type_, label, json.dumps(props), now, now),
        )
        conn.execute("DELETE FROM nodes_fts WHERE node_id=?", (node_id,))
        conn.execute(
            "INSERT INTO nodes_fts(node_id,label,props_text) VALUES(?,?,?)",
            (node_id, label, _props_text(node_id, label, props)),
        )
        out = {"id": node_id, "type": type_, "label": label, "props": props}
        self._log_timeline(conn, now, "node_upsert", node_id, out)
        return out

    def get_node(self, node_id: str) -> dict[str, Any] | None:
        r = (
            self._conn()
            .execute("SELECT * FROM nodes WHERE id=?", (node_id,))
            .fetchone()
        )
        return _row_node(r) if r else None

    def delete_node(self, node_id: str, ts: float | None = None) -> bool:
        with self._write_lock:
            conn = self._conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                existing = conn.execute(
                    "SELECT * FROM nodes WHERE id=?", (node_id,)
                ).fetchone()
                incident = conn.execute(
                    "SELECT * FROM edges WHERE source=? OR target=?", (node_id, node_id)
                ).fetchall()
                conn.execute("DELETE FROM nodes_fts WHERE node_id=?", (node_id,))
                cur = conn.execute("DELETE FROM nodes WHERE id=?", (node_id,))
                if cur.rowcount > 0:
                    when = float(ts) if ts is not None else time.time()
                    for r in incident:  # FK cascade removes these too
                        self._log_timeline(
                            conn, when, "edge_delete", r["id"], _row_edge(r)
                        )
                    self._log_timeline(
                        conn,
                        when,
                        "node_delete",
                        node_id,
                        _row_node(existing) if existing else {"id": node_id},
                    )
                conn.execute("COMMIT")
                return cur.rowcount > 0
            except Exception:
                conn.execute("ROLLBACK")
                raise

    def list_nodes(
        self, limit: int = 1000, types: list[str] | None = None
    ) -> list[dict[str, Any]]:
        conn = self._conn()
        if types:
            ph = ",".join("?" * len(types))
            rows = conn.execute(
                f"SELECT n.*, t.trust, t.sybil, t.cluster_id FROM nodes n "
                f"LEFT JOIN trust_scores t ON t.node_id=n.id "
                f"WHERE n.type IN ({ph}) ORDER BY n.id LIMIT ?",
                (*types, limit),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT n.*, t.trust, t.sybil, t.cluster_id FROM nodes n "
                "LEFT JOIN trust_scores t ON t.node_id=n.id ORDER BY n.id LIMIT ?",
                (limit,),
            ).fetchall()
        out = []
        for r in rows:
            n = _row_node(r)
            n["trust"] = r["trust"]
            n["sybil"] = bool(r["sybil"]) if r["sybil"] is not None else False
            n["cluster"] = r["cluster_id"]
            out.append(n)
        return out

    def all_nodes(self) -> list[dict[str, Any]]:
        return [
            _row_node(r)
            for r in self._conn().execute("SELECT * FROM nodes ORDER BY id").fetchall()
        ]

    def search(self, q: str, limit: int = 50) -> list[dict[str, Any]]:
        match = sanitize_fts_query(q)
        if not match:
            return []
        rows = (
            self._conn()
            .execute(
                "SELECT n.*, t.trust, t.sybil, t.cluster_id, bm25(nodes_fts) AS rank "
                "FROM nodes_fts JOIN nodes n ON n.id=nodes_fts.node_id "
                "LEFT JOIN trust_scores t ON t.node_id=n.id "
                "WHERE nodes_fts MATCH ? ORDER BY rank LIMIT ?",
                (match, limit),
            )
            .fetchall()
        )
        out = []
        for r in rows:
            n = _row_node(r)
            n.update(
                trust=r["trust"],
                sybil=bool(r["sybil"]) if r["sybil"] is not None else False,
                cluster=r["cluster_id"],
                rank=float(r["rank"]),
            )
            out.append(n)
        return out

    # -- edges -----------------------------------------------------------
    def upsert_edge(
        self,
        source: str,
        target: str,
        type_: str,
        weight: float = 1.0,
        props: dict[str, Any] | None = None,
        increment: bool = False,
        ts: float | None = None,
    ) -> dict[str, Any]:
        with self._write_lock:
            conn = self._conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                out = self._upsert_edge(
                    conn, source, target, type_, weight, props or {}, increment, ts
                )
                conn.execute("COMMIT")
                return out
            except Exception:
                conn.execute("ROLLBACK")
                raise

    def _upsert_edge(
        self,
        conn: sqlite3.Connection,
        source: str,
        target: str,
        type_: str,
        weight: float,
        props: dict[str, Any],
        increment: bool = False,
        ts: float | None = None,
        idempotent: bool = False,
    ) -> dict[str, Any]:
        now = float(ts) if ts is not None else time.time()
        eid = edge_id(source, target, type_)
        if (
            idempotent
            and ts is not None
            and conn.execute(
                "SELECT 1 FROM timeline_log WHERE kind='edge_upsert' "
                "AND entity_id=? AND ts=?",
                (eid, now),
            ).fetchone()
        ):
            existing = conn.execute("SELECT * FROM edges WHERE id=?", (eid,)).fetchone()
            if existing is not None:
                # Re-seed: already recorded; do not increment weight again.
                return _row_edge(existing)
        if increment:
            conn.execute(
                "INSERT INTO edges(id,source,target,type,weight,props,created_at,updated_at) "
                "VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(source,target,type) DO UPDATE SET "
                "weight=edges.weight+excluded.weight, props=excluded.props, "
                "updated_at=MAX(edges.updated_at, excluded.updated_at)",
                (eid, source, target, type_, weight, json.dumps(props), now, now),
            )
        else:
            conn.execute(
                "INSERT INTO edges(id,source,target,type,weight,props,created_at,updated_at) "
                "VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(source,target,type) DO UPDATE SET "
                "weight=excluded.weight, props=excluded.props, updated_at=excluded.updated_at",
                (eid, source, target, type_, weight, json.dumps(props), now, now),
            )
        r = conn.execute("SELECT * FROM edges WHERE id=?", (eid,)).fetchone()
        out = _row_edge(r)
        # Log the resulting weight (not the increment) so replay is a
        # plain assignment and re-seeding stays idempotent.
        self._log_timeline(conn, now, "edge_upsert", eid, out)
        return out

    def list_edges(
        self, limit: int = 100000, node_ids: set[str] | None = None
    ) -> list[dict[str, Any]]:
        if node_ids is not None:
            # Filter in SQL: loading up to 100k edges to filter in Python
            # made /graph an unauthenticated CPU/memory amplifier.
            if not node_ids:
                return []
            ids = sorted(node_ids)
            edges: list[dict[str, Any]] = []
            for i in range(0, len(ids), 400):
                chunk = ids[i : i + 400]
                ph = ",".join("?" * len(chunk))
                rows = (
                    self._conn()
                    .execute(
                        f"SELECT * FROM edges WHERE source IN ({ph}) "
                        f"AND target IN ({ph}) ORDER BY source,target,type LIMIT ?",
                        (*chunk, *chunk, limit),
                    )
                    .fetchall()
                )
                edges.extend(_row_edge(r) for r in rows)
            return edges[:limit]
        rows = (
            self._conn()
            .execute(
                "SELECT * FROM edges ORDER BY source,target,type LIMIT ?", (limit,)
            )
            .fetchall()
        )
        return [_row_edge(r) for r in rows]

    def edges_for(
        self, node_id: str
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        conn = self._conn()
        out = [
            _row_edge(r)
            for r in conn.execute(
                "SELECT * FROM edges WHERE source=? ORDER BY target", (node_id,)
            ).fetchall()
        ]
        inc = [
            _row_edge(r)
            for r in conn.execute(
                "SELECT * FROM edges WHERE target=? ORDER BY source", (node_id,)
            ).fetchall()
        ]
        return inc, out

    def outbound(
        self, node_id: str, types: list[str] | None = None
    ) -> list[dict[str, Any]]:
        if types:
            ph = ",".join("?" * len(types))
            rows = (
                self._conn()
                .execute(
                    f"SELECT * FROM edges WHERE source=? AND type IN ({ph})",
                    (node_id, *types),
                )
                .fetchall()
            )
        else:
            rows = (
                self._conn()
                .execute("SELECT * FROM edges WHERE source=?", (node_id,))
                .fetchall()
            )
        return [_row_edge(r) for r in rows]

    def delete_edge(
        self, source: str, target: str, type_: str, ts: float | None = None
    ) -> bool:
        with self._write_lock:
            conn = self._conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                existing = conn.execute(
                    "SELECT * FROM edges WHERE source=? AND target=? AND type=?",
                    (source, target, type_),
                ).fetchone()
                cur = conn.execute(
                    "DELETE FROM edges WHERE source=? AND target=? AND type=?",
                    (source, target, type_),
                )
                if cur.rowcount > 0 and existing:
                    self._log_timeline(
                        conn,
                        float(ts) if ts is not None else time.time(),
                        "edge_delete",
                        existing["id"],
                        _row_edge(existing),
                    )
                conn.execute("COMMIT")
                return cur.rowcount > 0
            except Exception:
                conn.execute("ROLLBACK")
                raise

    # -- bulk (stress seed) ----------------------------------------------
    def bulk_upsert(
        self,
        nodes: list[dict[str, Any]],
        edges: list[dict[str, Any]],
        events: list[dict[str, Any]],
    ) -> None:
        with self._write_lock:
            conn = self._conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                for n in nodes:
                    self._upsert_node(
                        conn,
                        n["id"],
                        n["type"],
                        n.get("label", ""),
                        n.get("props", {}),
                        merge=True,
                        ts=n.get("ts"),
                        idempotent=n.get("ts") is not None,
                    )
                for e in edges:
                    self._upsert_edge(
                        conn,
                        e["source"],
                        e["target"],
                        e["type"],
                        e.get("weight", 1.0),
                        e.get("props", {}),
                        increment=e.get("increment", False),
                        ts=e.get("ts"),
                        idempotent=e.get("ts") is not None,
                    )
                for ev in events:
                    self._insert_event(conn, ev)
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise

    # -- events ----------------------------------------------------------
    def _insert_event(self, conn: sqlite3.Connection, ev: dict[str, Any]) -> None:
        conn.execute(
            "INSERT OR IGNORE INTO events(kind,agent,seller,amount_atomic,resource_url,"
            "correlation_id,dedupe_key,ts,props) VALUES(?,?,?,?,?,?,?,?,?)",
            (
                ev["kind"],
                ev.get("agent"),
                ev.get("seller"),
                ev.get("amount_atomic"),
                ev.get("resource_url"),
                ev.get("correlation_id"),
                ev.get("dedupe_key"),
                ev.get("ts", time.time()),
                json.dumps(ev.get("props", {})),
            ),
        )

    def add_event(
        self,
        kind: str,
        agent: str | None = None,
        seller: str | None = None,
        amount_atomic: int | str | None = None,
        resource_url: str | None = None,
        correlation_id: str | None = None,
        dedupe_key: str | None = None,
        ts: float | None = None,
        props: dict[str, Any] | None = None,
    ) -> None:
        with self._write_lock:
            conn = self._conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                self._insert_event(
                    conn,
                    {
                        "kind": kind,
                        "agent": agent,
                        "seller": seller,
                        "amount_atomic": amount_atomic,
                        "resource_url": resource_url,
                        "correlation_id": correlation_id,
                        "dedupe_key": dedupe_key,
                        "ts": ts if ts is not None else time.time(),
                        "props": props or {},
                    },
                )
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise

    def add_events_batch(self, events: list[dict[str, Any]]) -> None:
        """Insert many events in one transaction (guardrail hot path:
        attempts are buffered in memory and flushed in batches so a check
        never waits on a SQLite commit)."""
        if not events:
            return
        with self._write_lock:
            conn = self._conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                for ev in events:
                    self._insert_event(conn, ev)
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise

    def velocity(self, agent: str, seller: str | None, now: float) -> dict[str, Any]:
        """Attempt counts/amounts in rolling windows: one indexed query with
        conditional aggregates (guardrail hot path)."""
        r = (
            self._conn()
            .execute(
                "SELECT "
                "SUM(CASE WHEN ts>=? THEN 1 ELSE 0 END), "
                "COUNT(*), "
                "SUM(CASE WHEN seller=? AND ts>=? THEN 1 ELSE 0 END), "
                "COALESCE(SUM(amount_atomic),0) "
                "FROM events WHERE agent=? AND ts>=? "
                "AND kind IN ('guardrail_attempt','payment')",
                (now - 60, seller, now - 60, agent, now - 3600),
            )
            .fetchone()
        )
        return {
            "attempts_60s": r[0] or 0,
            "attempts_1h": r[1] or 0,
            "pair_60s": r[2] or 0,
            "amount_1h": r[3] or 0,
            "same_resource_60s": 0,
        }

    def recent_amounts(self, agent: str, now: float, limit: int = 50) -> list[int]:
        rows = (
            self._conn()
            .execute(
                "SELECT amount_atomic FROM events WHERE agent=? AND ts>=? "
                "AND amount_atomic IS NOT NULL AND kind IN ('guardrail_attempt','payment') "
                "ORDER BY ts DESC LIMIT ?",
                (agent, now - 3600, limit),
            )
            .fetchall()
        )
        return [r[0] for r in rows]

    def recent_attempts(self, agent: str, now: float) -> list[tuple[Any, ...]]:
        """(amount_atomic, ts, seller) for the last hour, oldest first.
        Used once per agent to seed the in-memory velocity tracker."""
        rows = (
            self._conn()
            .execute(
                "SELECT amount_atomic, ts, seller FROM events WHERE agent=? "
                "AND ts>=? AND kind IN ('guardrail_attempt','payment') "
                "ORDER BY ts ASC",
                (agent, now - 3600),
            )
            .fetchall()
        )
        return [(r[0], r[1], r[2]) for r in rows]

    def event_count(self, agent: str, since: float) -> int:
        r = (
            self._conn()
            .execute(
                "SELECT COUNT(*) FROM events WHERE agent=? AND ts>=?", (agent, since)
            )
            .fetchone()
        )
        return r[0] or 0

    # -- contradictions ----------------------------------------------------
    def upsert_contradiction(
        self,
        kind: str,
        severity: str,
        title: str,
        expected: dict[str, Any],
        actual: dict[str, Any],
        diff: str,
        node_ids: list[str],
        dedupe_key: str,
        ts: float | None = None,
    ) -> dict[str, Any]:
        now = float(ts) if ts is not None else time.time()
        with self._write_lock:
            conn = self._conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                existing = conn.execute(
                    "SELECT * FROM contradictions WHERE dedupe_key=?", (dedupe_key,)
                ).fetchone()
                conn.execute(
                    "INSERT INTO contradictions(kind,severity,title,expected,actual,diff,"
                    "node_ids,status,dedupe_key,created_at,updated_at) "
                    "VALUES(?,?,?,?,?,?,?,'open',?,?,?) "
                    "ON CONFLICT(dedupe_key) DO UPDATE SET severity=excluded.severity,"
                    "title=excluded.title,expected=excluded.expected,actual=excluded.actual,"
                    "diff=excluded.diff,node_ids=excluded.node_ids,status='open',"
                    "updated_at=MAX(contradictions.updated_at, excluded.updated_at)",
                    (
                        kind,
                        severity,
                        title,
                        json.dumps(expected),
                        json.dumps(actual),
                        diff,
                        json.dumps(node_ids),
                        dedupe_key,
                        now,
                        now,
                    ),
                )
                r = conn.execute(
                    "SELECT * FROM contradictions WHERE dedupe_key=?", (dedupe_key,)
                ).fetchone()
                out = self._row_contradiction(r)
                # Re-scans refresh volatile actuals (trust/cluster) every
                # recompute; log only material changes or a reopening, or
                # the timeline grows by one entry per contradiction per
                # scan with no replay-visible difference.
                material = (
                    existing is None
                    or existing["status"] != "open"
                    or existing["severity"] != severity
                    or existing["title"] != title
                    or json.loads(existing["expected"] or "{}") != expected
                    # The reputation diff embeds the volatile trust score.
                    or re.sub(
                        r"trust=[0-9.eE+-]+", "trust=<volatile>", existing["diff"]
                    )
                    != re.sub(r"trust=[0-9.eE+-]+", "trust=<volatile>", diff)
                    or json.loads(existing["node_ids"] or "[]") != node_ids
                )
                if material:
                    self._log_timeline(
                        conn,
                        now,
                        "contradiction_upsert",
                        f"contradiction:{out['id']}",
                        out,
                    )
                conn.execute("COMMIT")
                return out
            except Exception:
                conn.execute("ROLLBACK")
                raise

    @staticmethod
    def _row_contradiction(r: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": r["id"],
            "kind": r["kind"],
            "severity": r["severity"],
            "title": r["title"],
            "expected": json.loads(r["expected"] or "{}"),
            "actual": json.loads(r["actual"] or "{}"),
            "diff": r["diff"],
            "nodeIds": json.loads(r["node_ids"] or "[]"),
            "status": r["status"],
            "createdAt": r["created_at"],
        }

    def list_contradictions(self, status: str | None = "open") -> list[dict[str, Any]]:
        if status:
            rows = (
                self._conn()
                .execute(
                    "SELECT * FROM contradictions WHERE status=? ORDER BY id", (status,)
                )
                .fetchall()
            )
        else:
            rows = (
                self._conn()
                .execute("SELECT * FROM contradictions ORDER BY id")
                .fetchall()
            )
        return [self._row_contradiction(r) for r in rows]

    def get_contradiction(self, cid: int) -> dict[str, Any] | None:
        r = (
            self._conn()
            .execute("SELECT * FROM contradictions WHERE id=?", (cid,))
            .fetchone()
        )
        return self._row_contradiction(r) if r else None

    def set_contradiction_status(
        self, cid: int, status: str, ts: float | None = None
    ) -> None:
        when = float(ts) if ts is not None else time.time()
        with self._write_lock:
            conn = self._conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                cur = conn.execute(
                    "UPDATE contradictions SET status=?, "
                    "updated_at=MAX(updated_at, ?) WHERE id=?",
                    (status, when, cid),
                )
                if cur.rowcount > 0:
                    self._log_timeline(
                        conn,
                        when,
                        "contradiction_status",
                        f"contradiction:{cid}",
                        {"id": cid, "status": status},
                    )
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise

    def open_contradictions_for(self, node_ids: Iterable[str]) -> list[dict[str, Any]]:
        ids = set(node_ids)
        return [
            c
            for c in self.list_contradictions("open")
            if ids.intersection(c["nodeIds"])
        ]

    # -- trust / clusters --------------------------------------------------
    def save_analytics(
        self,
        scores: list[dict[str, Any]],
        clusters: list[dict[str, Any]],
        ts: float | None = None,
    ) -> None:
        now = float(ts) if ts is not None else time.time()
        with self._write_lock:
            conn = self._conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                conn.execute("DELETE FROM trust_scores")
                conn.execute("DELETE FROM clusters")
                conn.executemany(
                    "INSERT INTO trust_scores(node_id,trust,sybil,cluster_id,"
                    "risk_distance,updated_at) VALUES(?,?,?,?,?,?)",
                    [
                        (
                            s["node_id"],
                            s["trust"],
                            1 if s.get("sybil") else 0,
                            s.get("cluster"),
                            s.get("risk_distance"),
                            now,
                        )
                        for s in scores
                    ],
                )
                conn.executemany(
                    "INSERT INTO clusters(id,size,sybil,conductance,avg_trust,density,"
                    "props,updated_at) VALUES(?,?,?,?,?,?,?,?)",
                    [
                        (
                            c["id"],
                            c["size"],
                            1 if c.get("sybil") else 0,
                            c.get("conductance", 1.0),
                            c.get("avg_trust", 0.0),
                            c.get("density", 0.0),
                            json.dumps(c.get("props", {})),
                            now,
                        )
                        for c in clusters
                    ],
                )
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise

    def get_trust(self, node_id: str) -> dict[str, Any] | None:
        r = (
            self._conn()
            .execute("SELECT * FROM trust_scores WHERE node_id=?", (node_id,))
            .fetchone()
        )
        if not r:
            return None
        return {
            "trust": r["trust"],
            "sybil": bool(r["sybil"]),
            "cluster": r["cluster_id"],
            "riskDistance": r["risk_distance"],
        }

    def sybil_clusters(self) -> list[dict[str, Any]]:
        rows = (
            self._conn()
            .execute("SELECT * FROM clusters WHERE sybil=1 ORDER BY id")
            .fetchall()
        )
        out = []
        for r in rows:
            members = [
                x[0]
                for x in self._conn()
                .execute(
                    "SELECT node_id FROM trust_scores WHERE cluster_id=? ORDER BY node_id",
                    (r["id"],),
                )
                .fetchall()
            ]
            out.append(
                {
                    "id": r["id"],
                    "size": r["size"],
                    "sybil": True,
                    "conductance": r["conductance"],
                    "avgTrust": r["avg_trust"],
                    "density": r["density"],
                    "members": members,
                }
            )
        return out

    # -- timeline queries --------------------------------------------------
    def timeline_bounds(self) -> dict[str, Any]:
        """Min/max timestamp + counts across the mutation log and the
        payment/reputation events table (the two timeline sources)."""
        conn = self._conn()
        log = conn.execute(
            "SELECT MIN(ts), MAX(ts), COUNT(*) FROM timeline_log"
        ).fetchone()
        ev = conn.execute("SELECT MIN(ts), MAX(ts), COUNT(*) FROM events").fetchone()
        mins = [v for v in (log[0], ev[0]) if v is not None]
        maxs = [v for v in (log[1], ev[1]) if v is not None]
        return {
            "min_ts": min(mins) if mins else None,
            "max_ts": max(maxs) if maxs else None,
            "event_count": ev[2] or 0,
            "log_count": log[2] or 0,
        }

    def timeline_version(self, at: float) -> tuple[Any, ...]:
        """Cache version for an as-of snapshot: changes iff a log entry or
        event at/before `at` is inserted (backdated inserts included)."""
        conn = self._conn()
        log = conn.execute(
            "SELECT COALESCE(MAX(id),0), COUNT(*) FROM timeline_log WHERE ts<=?", (at,)
        ).fetchone()
        ev = conn.execute(
            "SELECT COALESCE(MAX(id),0), COUNT(*) FROM events WHERE ts<=?", (at,)
        ).fetchone()
        return (log[0], log[1], ev[0], ev[1])

    def timeline_log_upto(self, at: float) -> list[dict[str, Any]]:
        rows = (
            self._conn()
            .execute(
                "SELECT id, ts, kind, entity_id, payload FROM timeline_log "
                "WHERE ts<=? ORDER BY ts, id",
                (at,),
            )
            .fetchall()
        )
        return [
            {
                "id": r["id"],
                "ts": r["ts"],
                "kind": r["kind"],
                "entity_id": r["entity_id"],
                "payload": json.loads(r["payload"] or "{}"),
            }
            for r in rows
        ]

    def timeline_log_range(
        self, lo: float, hi: float, limit: int
    ) -> list[dict[str, Any]]:
        rows = (
            self._conn()
            .execute(
                "SELECT id, ts, kind, entity_id, payload FROM timeline_log "
                "WHERE ts>=? AND ts<=? ORDER BY ts, id LIMIT ?",
                (lo, hi, limit),
            )
            .fetchall()
        )
        return [
            {
                "id": r["id"],
                "ts": r["ts"],
                "kind": r["kind"],
                "entity_id": r["entity_id"],
                "payload": json.loads(r["payload"] or "{}"),
            }
            for r in rows
        ]

    def events_range(self, lo: float, hi: float, limit: int) -> list[dict[str, Any]]:
        rows = (
            self._conn()
            .execute(
                "SELECT * FROM events WHERE ts>=? AND ts<=? ORDER BY ts, id LIMIT ?",
                (lo, hi, limit),
            )
            .fetchall()
        )
        return [
            {
                "id": r["id"],
                "kind": r["kind"],
                "agent": r["agent"],
                "seller": r["seller"],
                "amount_atomic": r["amount_atomic"],
                "resource_url": r["resource_url"],
                "correlation_id": r["correlation_id"],
                "ts": r["ts"],
                "props": json.loads(r["props"] or "{}"),
            }
            for r in rows
        ]

    def timeline_range_counts(self, lo: float, hi: float) -> tuple[int, int]:
        conn = self._conn()
        log = conn.execute(
            "SELECT COUNT(*) FROM timeline_log WHERE ts>=? AND ts<=?", (lo, hi)
        ).fetchone()[0]
        ev = conn.execute(
            "SELECT COUNT(*) FROM events WHERE ts>=? AND ts<=?", (lo, hi)
        ).fetchone()[0]
        return (log or 0, ev or 0)

    def event_count_upto(self, at: float) -> int:
        r = (
            self._conn()
            .execute("SELECT COUNT(*) FROM events WHERE ts<=?", (at,))
            .fetchone()
        )
        return r[0] or 0

    # -- stats -------------------------------------------------------------
    def stats(self) -> dict[str, Any]:
        conn = self._conn()

        def grouped(table: str, col: str) -> dict[str, int]:
            return {
                r[0]: r[1]
                for r in conn.execute(
                    f"SELECT {col}, COUNT(*) FROM {table} GROUP BY {col}"
                ).fetchall()
            }

        def total(t: str) -> int:
            return int(conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0])

        return {
            "nodes": total("nodes"),
            "edges": total("edges"),
            "events": total("events"),
            "nodesByType": grouped("nodes", "type"),
            "edgesByType": grouped("edges", "type"),
            "openContradictions": conn.execute(
                "SELECT COUNT(*) FROM contradictions WHERE status='open'"
            ).fetchone()[0],
            "sybilClusters": conn.execute(
                "SELECT COUNT(*) FROM clusters WHERE sybil=1"
            ).fetchone()[0],
            "sybilNodes": conn.execute(
                "SELECT COUNT(*) FROM trust_scores WHERE sybil=1"
            ).fetchone()[0],
        }
