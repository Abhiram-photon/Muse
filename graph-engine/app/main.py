"""AegisGraph graph-engine: FastAPI app (port 8000).

Wires every endpoint in docs/INTERFACES.md. Trust lookups on the guardrail
hot path are indexed SQLite reads against cached analytics (trust_scores),
so checks stay fast; full recompute (PageRank + Louvain + contradiction
scan) runs on demand / after ingestion, guarded by a lock so concurrent
recomputes serialize instead of interleaving.
"""

from __future__ import annotations

import json
import logging
import os
import re
import statistics
import threading
import time
import uuid
from collections import deque
from pathlib import Path
from typing import Any, TypedDict

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, PlainTextResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from . import algorithms, ingest, remediation, stress
from . import contradictions as contradictions_mod
from . import timeline as timeline_mod
from .db import GraphStore
from .ingest import ChainUnavailable, agent_id, norm_addr, seller_id
from .models import (
    ContradictionsResponse,
    FreezeRequest,
    FreezeResponse,
    GraphPathResponse,
    GraphResponse,
    GraphSearchResponse,
    GuardrailCheckRequest,
    GuardrailCheckResponse,
    HealthResponse,
    IngestChainRequest,
    IngestChainResponse,
    IngestEventsRequest,
    IngestEventsResponse,
    IngestPoliciesRequest,
    IngestPoliciesResponse,
    NodeDetailResponse,
    QuarantineRequest,
    QuarantineResponse,
    RecomputeResponse,
    RemediationApplyRequest,
    RemediationApplyResponse,
    RemediationPlanRequest,
    RemediationPlanResponse,
    StatsResponse,
    StressSeedRequest,
    StressSeedResponse,
    TimelineDiffResponse,
    TimelineEventsResponse,
    TimelineRangeResponse,
    TimelineSnapshotResponse,
    TrustResponse,
)

logger = logging.getLogger("aegis.graph-engine")


class _AppCache(TypedDict):
    nodes: dict[str, dict[str, Any] | None]
    trust: dict[str, dict[str, Any] | None]
    contradictions: list[dict[str, Any]] | None
    adjacency: dict[str, list[str]] | None


class EventBufferUnavailable(RuntimeError):
    """The attempt could not be durably queued; callers must fail closed."""


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        payload = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(record.created)),
            "level": record.levelname,
            "logger": record.name,
            "msg": record.getMessage(),
        }
        for key in ("correlationId", "method", "path", "status", "durationMs"):
            if hasattr(record, key):
                payload[key] = getattr(record, key)
        return json.dumps(payload)


def _setup_logging() -> None:
    if not logger.handlers:
        handler = logging.StreamHandler()
        handler.setFormatter(JsonFormatter())
        logger.addHandler(handler)
        logger.setLevel(os.environ.get("LOG_LEVEL", "INFO"))
        logger.propagate = False


class Metrics:
    """In-process counters/histograms rendered as Prometheus text."""

    BUCKETS = (0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5)

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.guardrail_checks = 0
        self.guardrail_blocked = 0
        self.guardrail_latency_buckets = [0] * (len(self.BUCKETS) + 1)
        self.guardrail_latency_sum = 0.0
        self.recompute_count = 0
        self.recompute_duration_sum = 0.0
        self.recompute_duration_last = 0.0
        self.event_buffer_overflow = 0
        # Timeline replay (upgrade 3), labelled by endpoint.
        self.timeline_requests: dict[str, int] = {}
        self.timeline_latency_buckets: dict[str, list[int]] = {}
        self.timeline_latency_sum: dict[str, float] = {}
        self.recent_guardrail_ms: deque[float] = deque(maxlen=1000)

    def observe_guardrail(self, seconds: float, allowed: bool) -> None:
        with self.lock:
            self.guardrail_checks += 1
            if not allowed:
                self.guardrail_blocked += 1
            self.guardrail_latency_sum += seconds
            self.recent_guardrail_ms.append(seconds * 1000)
            for i, bound in enumerate(self.BUCKETS):
                if seconds <= bound:
                    self.guardrail_latency_buckets[i] += 1
                    break
            else:
                self.guardrail_latency_buckets[-1] += 1

    def observe_timeline(self, endpoint: str, seconds: float) -> None:
        with self.lock:
            self.timeline_requests[endpoint] = (
                self.timeline_requests.get(endpoint, 0) + 1
            )
            self.timeline_latency_sum[endpoint] = (
                self.timeline_latency_sum.get(endpoint, 0.0) + seconds
            )
            buckets = self.timeline_latency_buckets.setdefault(
                endpoint, [0] * (len(self.BUCKETS) + 1)
            )
            for i, bound in enumerate(self.BUCKETS):
                if seconds <= bound:
                    buckets[i] += 1
                    break
            else:
                buckets[-1] += 1

    def observe_recompute(self, seconds: float) -> None:
        with self.lock:
            self.recompute_count += 1
            self.recompute_duration_sum += seconds
            self.recompute_duration_last = seconds

    def observe_event_buffer_overflow(self) -> None:
        with self.lock:
            self.event_buffer_overflow += 1

    def render(self, store: GraphStore) -> str:
        stats = store.stats()
        lines = [
            "# HELP aegis_nodes Graph nodes by type",
            "# TYPE aegis_nodes gauge",
        ]
        for type_, count in sorted(stats["nodesByType"].items()):
            lines.append(f'aegis_nodes{{type="{type_}"}} {count}')
        lines += ["# HELP aegis_edges Graph edges by type", "# TYPE aegis_edges gauge"]
        for type_, count in sorted(stats["edgesByType"].items()):
            lines.append(f'aegis_edges{{type="{type_}"}} {count}')
        lines += [
            "# HELP aegis_open_contradictions Open contradictions",
            "# TYPE aegis_open_contradictions gauge",
            f"aegis_open_contradictions {stats['openContradictions']}",
            "# HELP aegis_sybil_clusters Flagged Sybil clusters",
            "# TYPE aegis_sybil_clusters gauge",
            f"aegis_sybil_clusters {stats['sybilClusters']}",
            f"aegis_sybil_nodes {stats['sybilNodes']}",
            "# HELP aegis_guardrail_checks_total Guardrail checks by outcome",
            "# TYPE aegis_guardrail_checks_total counter",
            (
                f'aegis_guardrail_checks_total{{outcome="allowed"}} '
                f"{self.guardrail_checks - self.guardrail_blocked}"
            ),
            f'aegis_guardrail_checks_total{{outcome="blocked"}} {self.guardrail_blocked}',
            "# HELP aegis_guardrail_latency_seconds Guardrail check latency",
            "# TYPE aegis_guardrail_latency_seconds histogram",
        ]
        cumulative = 0
        for bound, count in zip(self.BUCKETS, self.guardrail_latency_buckets):
            cumulative += count
            lines.append(
                f'aegis_guardrail_latency_seconds_bucket{{le="{bound}"}} {cumulative}'
            )
        cumulative += self.guardrail_latency_buckets[-1]
        lines.append(
            f'aegis_guardrail_latency_seconds_bucket{{le="+Inf"}} {cumulative}'
        )
        lines.append(
            f"aegis_guardrail_latency_seconds_sum {self.guardrail_latency_sum:.6f}"
        )
        lines.append(f"aegis_guardrail_latency_seconds_count {self.guardrail_checks}")
        lines += [
            "# HELP aegis_pagerank_duration_seconds Analytics recompute duration",
            "# TYPE aegis_pagerank_duration_seconds summary",
            f"aegis_pagerank_duration_seconds_sum {self.recompute_duration_sum:.6f}",
            f"aegis_pagerank_duration_seconds_count {self.recompute_count}",
            f"aegis_pagerank_duration_last_seconds {self.recompute_duration_last:.6f}",
            "# HELP aegis_event_buffer_overflow_total Guardrail attempts that hit the event-buffer bound",
            "# TYPE aegis_event_buffer_overflow_total counter",
            f"aegis_event_buffer_overflow_total {self.event_buffer_overflow}",
            "# HELP aegis_timeline_requests_total Timeline replay requests by endpoint",
            "# TYPE aegis_timeline_requests_total counter",
        ]
        for endpoint in ("range", "snapshot", "diff", "events"):
            lines.append(
                f'aegis_timeline_requests_total{{endpoint="{endpoint}"}} '
                f"{self.timeline_requests.get(endpoint, 0)}"
            )
        lines += [
            "# HELP aegis_timeline_latency_seconds Timeline replay latency by endpoint",
            "# TYPE aegis_timeline_latency_seconds histogram",
        ]
        for endpoint in ("range", "snapshot", "diff", "events"):
            buckets = self.timeline_latency_buckets.get(
                endpoint, [0] * (len(self.BUCKETS) + 1)
            )
            cumulative = 0
            for bound, count in zip(self.BUCKETS, buckets):
                cumulative += count
                lines.append(
                    f"aegis_timeline_latency_seconds_bucket"
                    f'{{endpoint="{endpoint}",le="{bound}"}} {cumulative}'
                )
            cumulative += buckets[-1]
            lines.append(
                f"aegis_timeline_latency_seconds_bucket"
                f'{{endpoint="{endpoint}",le="+Inf"}} {cumulative}'
            )
            lines.append(
                f'aegis_timeline_latency_seconds_sum{{endpoint="{endpoint}"}} '
                f"{self.timeline_latency_sum.get(endpoint, 0.0):.6f}"
            )
            lines.append(
                f'aegis_timeline_latency_seconds_count{{endpoint="{endpoint}"}} '
                f"{self.timeline_requests.get(endpoint, 0)}"
            )
        return "\n".join(lines) + "\n"


def default_db_path() -> str:
    # Accept every spelling the stack uses: compose/.env.example set
    # AEGIS_DB_PATH + DATABASE_PATH + DB_PATH, older docs GRAPH_DB_PATH.
    for key in ("GRAPH_DB_PATH", "DB_PATH", "AEGIS_DB_PATH", "DATABASE_PATH"):
        env = os.environ.get(key, "").strip()
        if env:
            return env
    return str(Path(__file__).resolve().parent.parent / "data" / "aegisgraph.db")


def default_policies_dir() -> str:
    env = os.environ.get("POLICIES_DIR")
    if env:
        return env
    if Path("/policies").exists():
        return "/policies"
    sibling = Path(__file__).resolve().parents[2] / "policies"
    return str(sibling)


def create_app(db_path: str | None = None) -> FastAPI:
    _setup_logging()
    # Refuse well-known dev admin token in production unless explicitly
    # opted in (bundled compose local demo sets ALLOW_DEV_TOKENS=true and
    # binds loopback-only ports).
    if (
        os.environ.get("AEGIS_ENV") == "production"
        and remediation.admin_token() == "aegis-dev-admin-token"
        and os.environ.get("ALLOW_DEV_TOKENS", "").lower() != "true"
    ):
        raise RuntimeError(
            "Refusing to start in production with default ADMIN_TOKEN; set a "
            "real ADMIN_TOKEN or ALLOW_DEV_TOKENS=true for a local-only demo"
        )
    if remediation.admin_token() == "aegis-dev-admin-token":
        logger.warning("default dev ADMIN_TOKEN in use — local demo only")
    store = GraphStore(db_path or default_db_path())
    timeline = timeline_mod.Timeline(store)
    metrics = Metrics()
    recompute_lock = threading.Lock()

    app = FastAPI(
        title="AegisGraph Graph Engine",
        description="Trust graph, Sybil detection, contradiction scanning and "
        "guardrail checks for autonomous-agent payments (x402).",
        version="1.0.0",
    )
    app.state.store = store
    app.state.timeline = timeline
    app.state.metrics = metrics

    origins = [
        o.strip()
        for o in os.environ.get(
            "CORS_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173"
        ).split(",")
        if o.strip()
    ]
    app.add_middleware(
        CORSMiddleware,
        allow_origins=origins,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["content-type", "x-admin-token", "x-correlation-id"],
    )

    # Pure ASGI middleware (BaseHTTPMiddleware adds large per-request
    # overhead and breaks streaming; this stays off the guardrail hot path).
    class CorrelationMiddleware:
        def __init__(self, asgi_app: ASGIApp) -> None:
            self.asgi_app = asgi_app

        async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
            if scope["type"] != "http":
                await self.asgi_app(scope, receive, send)
                return
            headers = dict(scope.get("headers") or [])
            presented = headers.get(b"x-correlation-id", b"").decode(
                "latin-1", "replace"
            )
            correlation_id = (
                presented
                if re.fullmatch(r"[A-Za-z0-9._-]{1,64}", presented)
                else str(uuid.uuid4())
            )
            scope.setdefault("state", {})["correlation_id"] = correlation_id
            start = time.perf_counter()
            status: dict[str, int] = {"code": 0}

            async def send_with_correlation(message: Message) -> None:
                if message["type"] == "http.response.start":
                    status["code"] = message["status"]
                    message.setdefault("headers", []).append(
                        (b"x-correlation-id", correlation_id.encode())
                    )
                await send(message)

            await self.asgi_app(scope, receive, send_with_correlation)
            log = (
                logger.debug if scope.get("path") == "/guardrail/check" else logger.info
            )
            log(
                "request",
                extra={
                    "correlationId": correlation_id,
                    "method": scope.get("method"),
                    "path": scope.get("path"),
                    "status": status["code"],
                    "durationMs": round((time.perf_counter() - start) * 1000, 2),
                },
            )

    # Request body cap: FastAPI/uvicorn impose none by default, so a huge
    # ingest payload could exhaust memory before validation runs.
    MAX_BODY_BYTES = int(os.environ.get("MAX_BODY_BYTES", str(2 * 1024 * 1024)))

    class BodyLimitMiddleware:
        def __init__(self, asgi_app: ASGIApp) -> None:
            self.asgi_app = asgi_app

        async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
            if scope["type"] != "http" or scope.get("method") in ("GET", "HEAD"):
                await self.asgi_app(scope, receive, send)
                return
            headers = dict(scope.get("headers") or [])
            declared = headers.get(b"content-length")
            if declared and declared.isdigit() and int(declared) > MAX_BODY_BYTES:
                await self._reject(send)
                return
            chunks, total = [], 0
            while True:
                message = await receive()
                if message["type"] == "http.disconnect":
                    return
                body = message.get("body", b"")
                total += len(body)
                if total > MAX_BODY_BYTES:
                    await self._reject(send)
                    return
                chunks.append(body)
                if not message.get("more_body"):
                    break
            replayed = False

            async def replay() -> Message:
                nonlocal replayed
                if not replayed:
                    replayed = True
                    return {
                        "type": "http.request",
                        "body": b"".join(chunks),
                        "more_body": False,
                    }
                return await receive()

            await self.asgi_app(scope, replay, send)

        @staticmethod
        async def _reject(send: Send) -> None:
            payload = b'{"detail":"request body too large"}'
            await send(
                {
                    "type": "http.response.start",
                    "status": 413,
                    "headers": [
                        (b"content-type", b"application/json"),
                        (b"content-length", str(len(payload)).encode()),
                    ],
                }
            )
            await send({"type": "http.response.body", "body": payload})

    # Per-IP fixed-window rate limiting. The authenticated guardrail hot
    # path and health/metrics are exempt (gateway throughput + probes);
    # expensive graph reads get a tighter bucket than general traffic.
    class RateLimitMiddleware:
        EXPENSIVE = (
            "/graph",
            "/graph/search",
            "/graph/path",
            "/contradictions",
            "/stats",
        )
        EXEMPT = ("/health", "/metrics", "/guardrail/check")

        def __init__(self, asgi_app: ASGIApp) -> None:
            self.asgi_app = asgi_app
            self.buckets: dict[tuple[str, bool], tuple[float, int]] = {}
            self.lock = threading.Lock()

        async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
            if scope["type"] != "http":
                await self.asgi_app(scope, receive, send)
                return
            path = scope.get("path", "")
            if path in self.EXEMPT:
                await self.asgi_app(scope, receive, send)
                return
            expensive = path in self.EXPENSIVE or path.startswith(
                ("/trust/", "/timeline/")
            )
            limit = 300 if expensive else 1200
            client = (scope.get("client") or ("unknown",))[0]
            key = (client, expensive)
            now = time.time()
            with self.lock:
                start, count = self.buckets.get(key, (now, 0))
                if now - start >= 60:
                    start, count = now, 0
                    if len(self.buckets) > 10000:
                        self.buckets = {
                            k: v for k, v in self.buckets.items() if now - v[0] < 60
                        }
                count += 1
                self.buckets[key] = (start, count)
            if count > limit:
                payload = b'{"detail":"rate limited"}'
                await send(
                    {
                        "type": "http.response.start",
                        "status": 429,
                        "headers": [
                            (b"content-type", b"application/json"),
                            (b"content-length", str(len(payload)).encode()),
                        ],
                    }
                )
                await send({"type": "http.response.body", "body": payload})
                return
            await self.asgi_app(scope, receive, send)

    app.add_middleware(BodyLimitMiddleware)
    app.add_middleware(RateLimitMiddleware)
    app.add_middleware(CorrelationMiddleware)

    # Guardrail hot-path cache: node/trust/open-contradiction lookups.
    # Invalidated on every recompute (ingest/admin/remediation all recompute).
    cache: _AppCache = {
        "nodes": {},
        "trust": {},
        "contradictions": None,
        "adjacency": None,
    }
    cache_lock = threading.Lock()
    app.state.cache = cache

    def cached_node(node_id: str) -> dict[str, Any] | None:
        with cache_lock:
            if node_id in cache["nodes"]:
                return cache["nodes"][node_id]
        node = store.get_node(node_id)
        with cache_lock:
            if len(cache["nodes"]) > 20000:  # bound memory under id rotation
                cache["nodes"].clear()
            cache["nodes"][node_id] = node
        return node

    def cached_trust(node_id: str) -> dict[str, Any] | None:
        with cache_lock:
            if node_id in cache["trust"]:
                return cache["trust"][node_id]
        trust = store.get_trust(node_id)
        with cache_lock:
            if len(cache["trust"]) > 20000:
                cache["trust"].clear()
            cache["trust"][node_id] = trust
        return trust

    def cached_contradictions(node_ids: list[str]) -> list[dict[str, Any]]:
        with cache_lock:
            open_list = cache["contradictions"]
        if open_list is None:
            open_list = store.list_contradictions("open")
            with cache_lock:
                cache["contradictions"] = open_list
        ids = set(node_ids)
        return [c for c in open_list if ids.intersection(c["nodeIds"])]

    # -- guardrail hot-path state ----------------------------------------
    # Velocity is tracked in memory (seeded once per agent from SQLite so
    # restarts keep the rolling window), and attempt events are buffered
    # and flushed to SQLite in batches by a background thread. A check
    # therefore does no SQLite write and no per-node edge queries: node,
    # trust, contradiction and adjacency lookups are all cached and are
    # invalidated on recompute.
    velocity_state: dict[str, deque[tuple[float, str | None, int | None]]] = {}
    velocity_loaded: set[str] = set()
    velocity_lock = threading.Lock()
    event_buffer: list[dict[str, Any]] = []
    event_buffer_lock = threading.Lock()
    event_flush_lock = threading.Lock()
    event_buffer_cap = int(os.environ.get("EVENT_BUFFER_CAP", "10000"))
    if event_buffer_cap < 1:
        raise ValueError("EVENT_BUFFER_CAP must be >= 1")

    def flush_events() -> None:
        """Write and remove a batch only after SQLite commits it.

        A failed write puts the batch back at the front of the queue. The
        flush lock also prevents concurrent manual/background flushes from
        reordering batches.
        """
        with event_flush_lock:
            with event_buffer_lock:
                if not event_buffer:
                    return
                batch = event_buffer[:]
                event_buffer.clear()
            try:
                store.add_events_batch(batch)
            except Exception:
                with event_buffer_lock:
                    event_buffer[:0] = batch
                raise

    event_stop = threading.Event()

    def _event_flusher() -> None:
        ticks = 0
        while not event_stop.wait(0.05):
            ticks += 1
            try:
                flush_events()
                if ticks % 200 == 0:  # ~every 10s, off the request path
                    store.checkpoint()
            except Exception:
                logger.exception("event flush failed; batch retained for retry")

    event_thread = threading.Thread(
        target=_event_flusher, daemon=True, name="aegis-event-flusher"
    )
    event_thread.start()

    def close_event_flusher() -> None:
        event_stop.set()
        if event_thread.is_alive():
            event_thread.join(timeout=2)
        try:
            flush_events()
        except Exception:
            # The batch remains queued for inspection/retry if the process
            # is kept alive; shutdown must not hide a storage failure.
            logger.exception("final event flush failed during shutdown")

    app.router.add_event_handler("shutdown", close_event_flusher)
    app.state.flush_events = flush_events
    # Internal inspection hooks for health tooling and reliability tests;
    # the buffer itself is never exposed through an HTTP response.
    app.state.event_buffer = event_buffer
    app.state.event_buffer_capacity = event_buffer_cap
    app.state.event_thread = event_thread
    app.state.close_event_flusher = close_event_flusher

    def _ensure_velocity_loaded(agent_addr: str, now: float) -> None:
        # Seed and mark loaded while holding the same lock used by snapshot
        # and append. Otherwise two cold requests can both seed or overwrite
        # each other's in-memory window.
        with velocity_lock:
            if agent_addr in velocity_loaded:
                return
            seeded = deque(
                (ts, seller, amount)
                for amount, ts, seller in store.recent_attempts(agent_addr, now)
            )
            existing = velocity_state.get(agent_addr)
            if existing:
                seeded.extend(existing)
            velocity_state[agent_addr] = seeded
            velocity_loaded.add(agent_addr)

    def _velocity_snapshot_locked(
        agent_addr: str, seller_addr: str, now: float
    ) -> tuple[dict[str, int], list[int]]:
        attempts = velocity_state.setdefault(agent_addr, deque())
        while attempts and attempts[0][0] < now - 3600:
            attempts.popleft()
        attempts_60s = sum(1 for ts, _, _ in attempts if ts >= now - 60)
        pair_60s = sum(
            1 for ts, seller, _ in attempts if seller == seller_addr and ts >= now - 60
        )
        recent = [amount for _, _, amount in list(attempts)[-50:] if amount is not None]
        return {
            "attempts_60s": attempts_60s,
            "attempts_1h": len(attempts),
            "pair_60s": pair_60s,
        }, recent

    def velocity_snapshot(
        agent_addr: str, seller_addr: str, now: float
    ) -> tuple[dict[str, int], list[int]]:
        _ensure_velocity_loaded(agent_addr, now)
        with velocity_lock:
            return _velocity_snapshot_locked(agent_addr, seller_addr, now)

    def record_attempt(
        agent_addr: str,
        seller_addr: str,
        amount: int,
        resource_url: str | None,
        correlation_id: str | None,
        now: float,
    ) -> tuple[dict[str, int], list[int]]:
        # Return the pre-attempt snapshot and append the attempt atomically.
        # The endpoint must not take a snapshot and record in separate critical
        # sections: concurrent requests would otherwise all observe the same
        # velocity count and bypass the burst threshold.
        _ensure_velocity_loaded(agent_addr, now)
        with velocity_lock:
            if len(velocity_state) > 10000:
                for addr in [
                    a
                    for a, dq in velocity_state.items()
                    if not dq or dq[-1][0] < now - 3600
                ]:
                    del velocity_state[addr]
                    velocity_loaded.discard(addr)
            velocity, recent = _velocity_snapshot_locked(agent_addr, seller_addr, now)
            velocity_state.setdefault(agent_addr, deque()).append(
                (now, seller_addr, amount)
            )
        event = {
            "kind": "guardrail_attempt",
            "agent": agent_addr,
            "seller": seller_addr,
            "amount_atomic": amount,
            "resource_url": resource_url,
            "correlation_id": correlation_id,
            "ts": now,
            "props": {},
        }
        # Keep one overflow slot so the attempt that triggered the flush is
        # retained even when SQLite is down. Once over the cap, new attempts
        # are rejected rather than silently evicting older audit events.
        while True:
            with event_buffer_lock:
                if len(event_buffer) > event_buffer_cap:
                    overflow, appended = True, False
                else:
                    event_buffer.append(event)
                    overflow = len(event_buffer) > event_buffer_cap
                    appended = True
            if not overflow:
                return velocity, recent
            metrics.observe_event_buffer_overflow()
            logger.warning(
                "guardrail event buffer reached its cap; flushing before accepting more"
            )
            try:
                flush_events()
            except Exception as exc:
                logger.exception("event buffer unavailable; guardrail attempt rejected")
                raise EventBufferUnavailable("event buffer is unavailable") from exc
            if appended:
                # The overflowing event was part of the drained batch.
                return velocity, recent
            # This event was not accepted while the buffer was over cap. Retry
            # after the successful drain, rather than appending blindly and
            # exceeding the bound when other producers added events meanwhile.

    adjacency_lock = threading.Lock()

    def cached_adjacency() -> dict[str, list[str]]:
        # Double-checked locking: without it, every concurrent check that
        # arrives before the first build finishes rebuilds the whole
        # adjacency (10k edges) itself — a cache stampede that collapses
        # guardrail latency under load. run_recompute also builds it
        # eagerly, so this lazy path is only a cold-start fallback.
        with cache_lock:
            adjacency = cache["adjacency"]
        if adjacency is not None:
            return adjacency
        with adjacency_lock:
            with cache_lock:
                adjacency = cache["adjacency"]
            if adjacency is None:
                adjacency = {}
                for e in store.list_edges():
                    if e["type"] in ("PAYS", "ENDORSES"):
                        adjacency.setdefault(e["source"], []).append(e["target"])
                with cache_lock:
                    cache["adjacency"] = adjacency
            return adjacency

    # -- analytics core ---------------------------------------------------
    def run_recompute(ts: float | None = None) -> dict[str, Any]:
        with recompute_lock:
            start = time.perf_counter()
            nodes = store.all_nodes()
            edges = store.list_edges()
            contradicted = set()
            for c in store.list_contradictions("open"):
                contradicted.update(c["nodeIds"])
            result = algorithms.recompute_all(nodes, edges, contradicted)
            store.save_analytics(result["scores"], result["clusters"], ts=ts)
            found = contradictions_mod.scan_contradictions(store, now=ts)
            # Contradiction scan may add mirror nodes; refresh risk/trust
            # once so contradicted nodes get riskDistance 0 immediately.
            nodes2 = store.all_nodes()
            if len(nodes2) != len(nodes) or found:
                contradicted2 = set()
                for c in store.list_contradictions("open"):
                    contradicted2.update(c["nodeIds"])
                result = algorithms.recompute_all(
                    nodes2, store.list_edges(), contradicted2
                )
                store.save_analytics(result["scores"], result["clusters"], ts=ts)
                nodes = nodes2
            duration = time.perf_counter() - start
            metrics.observe_recompute(duration)
            with cache_lock:
                cache["nodes"].clear()
                cache["trust"].clear()
                cache["contradictions"] = None
                adjacency: dict[str, list[str]] = {}
                for e in store.list_edges():
                    if e["type"] in ("PAYS", "ENDORSES"):
                        adjacency.setdefault(e["source"], []).append(e["target"])
                cache["adjacency"] = adjacency
            return {
                "nodes": len(nodes),
                "edges": len(store.list_edges()),
                "sybilClusters": [
                    {
                        "id": c["id"],
                        "size": c["size"],
                        "conductance": c["conductance"],
                        "avgTrust": c["avg_trust"],
                        "density": c["density"],
                        "members": c["members"],
                    }
                    for c in result["sybil_clusters"]
                ],
                "contradictions": len(store.list_contradictions("open")),
                "durationMs": round(duration * 1000, 2),
            }

    app.state.recompute = run_recompute

    # -- endpoints ---------------------------------------------------------
    @app.get(
        "/health", tags=["ops"], summary="Service health", response_model=HealthResponse
    )
    def health() -> Any:
        stats = store.stats()
        return {
            "status": "ok",
            "service": "graph-engine",
            "nodes": stats["nodes"],
            "edges": stats["edges"],
        }

    @app.get(
        "/metrics",
        tags=["ops"],
        summary="Prometheus metrics",
        response_class=PlainTextResponse,
    )
    def prometheus_metrics() -> Any:
        return PlainTextResponse(
            metrics.render(store), media_type="text/plain; version=0.0.4"
        )

    @app.get(
        "/stats", tags=["ops"], summary="Graph statistics", response_model=StatsResponse
    )
    def stats() -> Any:
        flush_events()
        return store.stats()

    @app.post(
        "/ingest/policies",
        tags=["ingest"],
        response_model=IngestPoliciesResponse,
        summary="Ingest policy markdown + agent cards from a directory (admin)",
        dependencies=[Depends(remediation.require_admin)],
    )
    def ingest_policies(req: IngestPoliciesRequest) -> Any:
        # Ingest writes trust state (verified flags, caps, sellers), so it
        # is admin-authenticated, and the directory is confined to the
        # configured policies root (no arbitrary filesystem reads).
        root = Path(default_policies_dir()).resolve()
        requested = Path(req.path).resolve() if req.path else root
        if requested != root and root not in requested.parents:
            raise HTTPException(
                status_code=403, detail="path is outside the policies directory"
            )
        try:
            counts = ingest.ingest_policies_dir(store, str(requested))
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="policies path not found")
        run_recompute()
        return counts

    @app.post(
        "/ingest/events",
        tags=["ingest"],
        response_model=IngestEventsResponse,
        summary="Ingest payment/reputation/validation/agent-card events (admin)",
        dependencies=[Depends(remediation.require_admin)],
    )
    def ingest_events(req: IngestEventsRequest) -> Any:
        counts = ingest.ingest_events(store, req.events)
        run_recompute()
        return counts

    @app.post(
        "/ingest/chain",
        tags=["ingest"],
        response_model=IngestChainResponse,
        response_model_exclude_none=True,
        summary="Read vault/registry state via JSON-RPC (admin; 503 if unconfigured)",
        dependencies=[Depends(remediation.require_admin)],
    )
    def ingest_chain(req: IngestChainRequest) -> Any:
        try:
            counts = ingest.ingest_chain(
                store,
                req.agents,
                req.escrowIds,
                req.agentIds,
                validation_request_ids=req.validationRequestIds,
            )
        except ChainUnavailable as exc:
            logger.warning("chain ingest unavailable: %s", exc)
            raise HTTPException(
                status_code=503,
                detail="chain state unavailable (RPC/contracts unconfigured or unreachable)",
            )
        run_recompute()
        return counts

    @app.get(
        "/graph",
        tags=["graph"],
        summary="Graph snapshot (nodes + edges)",
        response_model=GraphResponse,
    )
    def graph(
        limit: int = Query(1000, ge=1, le=10000),
        types: str | None = Query(None, description="Comma-separated node types"),
    ) -> Any:
        type_list = (
            [t.strip() for t in types.split(",") if t.strip()] if types else None
        )
        nodes = store.list_nodes(limit=limit, types=type_list)
        edges = store.list_edges(node_ids={n["id"] for n in nodes})
        return {"nodes": nodes, "edges": edges}

    @app.get(
        "/graph/search",
        tags=["graph"],
        summary="FTS5 full-text node search",
        response_model=GraphSearchResponse,
    )
    def graph_search(
        q: str = Query("", max_length=200, description="Search text (sanitized)"),
        limit: int = Query(50, ge=1, le=100),
    ) -> Any:
        return {"results": store.search(q, limit=limit)}

    @app.get(
        "/graph/node/{node_id}",
        tags=["graph"],
        summary="Node detail with inbound/outbound edges, trust, cluster",
        response_model=NodeDetailResponse,
    )
    def graph_node(node_id: str) -> Any:
        node = store.get_node(node_id)
        if not node:
            raise HTTPException(status_code=404, detail="node not found")
        inbound, outbound = store.edges_for(node_id)
        trust = store.get_trust(node_id) or {
            "trust": None,
            "sybil": False,
            "cluster": None,
            "riskDistance": None,
        }
        return {**node, **trust, "inbound": inbound, "outbound": outbound}

    @app.get(
        "/graph/path",
        tags=["graph"],
        summary="Shortest weighted path",
        response_model=GraphPathResponse,
    )
    def graph_path(from_: str = Query(..., alias="from"), to: str = Query(...)) -> Any:
        nodes = store.all_nodes()
        path, distance = algorithms.shortest_path(
            [n["id"] for n in nodes], store.list_edges(), from_, to
        )
        return {"path": path, "distance": distance}

    @app.post(
        "/analytics/recompute",
        tags=["analytics"],
        summary="PageRank + Louvain + Sybil + contradiction scan (admin)",
        response_model=RecomputeResponse,
        dependencies=[Depends(remediation.require_admin)],
    )
    def analytics_recompute() -> Any:
        return run_recompute()

    @app.get(
        "/trust/{address}",
        tags=["analytics"],
        summary="Trust for an address",
        response_model=TrustResponse,
    )
    def trust(address: str) -> Any:
        for nid in (agent_id(address), seller_id(address)):
            node = store.get_node(nid)
            if node:
                t = store.get_trust(nid) or {
                    "trust": 0.0,
                    "sybil": False,
                    "cluster": None,
                    "riskDistance": None,
                }
                return {"address": norm_addr(address), "nodeId": nid, **t}
        raise HTTPException(status_code=404, detail="unknown address")

    @app.post(
        "/guardrail/check",
        tags=["guardrail"],
        summary="Pre-flight payment guardrail check (admin/service auth)",
        response_model=GuardrailCheckResponse,
        dependencies=[Depends(remediation.require_admin)],
    )
    async def guardrail_check(req: GuardrailCheckRequest, request: Request) -> Any:
        # Async on purpose: the hot path is cache/in-memory only (velocity
        # tracker, node/trust caches, buffered event append; SQLite only on
        # a cold cache miss), so running on the event loop avoids Starlette
        # threadpool queueing (40 tokens) at 100 concurrent checks, which
        # dominated client-observed p95 in docs/BENCHMARKS.md.
        start = time.perf_counter()
        now = time.time()
        agent_addr, seller_addr = norm_addr(req.agent), norm_addr(req.seller)
        aid, sid = agent_id(agent_addr), seller_id(seller_addr)
        try:
            amount = int(req.amountAtomic)
        except (TypeError, ValueError):
            raise HTTPException(
                status_code=422, detail="amountAtomic must be an integer string"
            )
        correlation_id = req.correlationId or getattr(
            request.state, "correlation_id", None
        )

        # Snapshot and record are one atomic operation. The returned snapshot
        # is strictly before this attempt, so subsequent checks see it.
        try:
            velocity, recent_all = record_attempt(
                agent_addr, seller_addr, amount, req.resourceUrl, correlation_id, now
            )
        except EventBufferUnavailable as exc:
            raise HTTPException(
                status_code=503, detail="event recording unavailable"
            ) from exc
        recent = recent_all if velocity["attempts_1h"] >= 5 else []

        reasons: list[str] = []
        agent_node = cached_node(aid)
        seller_node = cached_node(sid)
        agent_trust = cached_trust(aid) or {
            "trust": 0.0,
            "sybil": False,
            "cluster": None,
            "riskDistance": None,
        }
        seller_trust = cached_trust(sid) or {
            "trust": 0.0,
            "sybil": False,
            "cluster": None,
            "riskDistance": None,
        }
        sybil_flag = bool(agent_trust["sybil"] or seller_trust["sybil"])

        if agent_node is None:
            reasons.append("unknown_agent")
        else:
            props = agent_node["props"]
            if props.get("frozen"):
                reasons.append("agent_frozen")
            cap = props.get("perTxCapAtomic")
            if cap is not None and amount > int(cap):
                reasons.append("per_tx_cap_exceeded")
        if seller_node is None:
            reasons.append("unknown_seller")
        else:
            sprops = seller_node["props"]
            if sprops.get("quarantined"):
                reasons.append("seller_quarantined")
            if sprops.get("denied"):
                reasons.append("seller_denied")

        if sybil_flag:
            reasons.append("sybil_cluster")
        if (
            agent_node is not None
            and agent_trust["trust"] < 0.02
            and not (agent_node["props"].get("verified"))
        ):
            reasons.append("low_agent_trust")

        # Velocity: burst rate, pair rate, and amount spike vs recent median.
        velocity_anomaly = False
        if velocity["attempts_60s"] >= 20 or velocity["pair_60s"] >= 15:
            velocity_anomaly = True
            reasons.append("velocity_anomaly")
        if len(recent) >= 5 and amount > 0:
            median = statistics.median(recent)
            if median > 0 and amount > 20 * median and amount > 1_000_000:
                velocity_anomaly = True
                if "velocity_anomaly" not in reasons:
                    reasons.append("amount_spike")

        # Loop detection: bounded BFS over cached PAYS/ENDORSES adjacency
        # from the seller — if value can flow back to the agent, this
        # closes a cycle. Visited cap keeps worst case O(cap), not O(E).
        if agent_node is not None and seller_node is not None:
            adjacency = cached_adjacency()
            seen, frontier = {sid}, [sid]
            for _depth in range(4):
                nxt = []
                for nid in frontier:
                    for target in adjacency.get(nid, ()):
                        if target == aid:
                            reasons.append("payment_loop")
                            frontier = []
                            break
                        if target not in seen and len(seen) < 2000:
                            seen.add(target)
                            nxt.append(target)
                    if not frontier:
                        break
                frontier = nxt
                if not frontier or "payment_loop" in reasons:
                    break

        open_contradictions = cached_contradictions([aid, sid])
        for c in open_contradictions:
            if c["severity"] == "critical":
                reasons.append(f"critical_contradiction:{c['kind']}")
                break

        risk_distance = agent_trust.get("riskDistance")
        seller_risk = seller_trust.get("riskDistance")
        if seller_risk is not None:
            risk_distance = (
                seller_risk
                if risk_distance is None
                else min(risk_distance, seller_risk)
            )

        allowed = not reasons
        metrics.observe_guardrail(time.perf_counter() - start, allowed)
        return GuardrailCheckResponse(
            allowed=allowed,
            reasons=reasons,
            agentTrust=float(agent_trust["trust"] or 0.0),
            sellerTrust=float(seller_trust["trust"] or 0.0),
            sybilFlag=sybil_flag,
            velocityAnomaly=velocity_anomaly,
            contradictions=len(open_contradictions),
            riskDistance=risk_distance,
        )

    @app.get(
        "/contradictions",
        tags=["contradictions"],
        summary="List contradictions (default: open)",
        response_model=ContradictionsResponse,
    )
    def list_contradictions(status: str | None = Query("open")) -> Any:
        items = store.list_contradictions(status if status else None)
        return {"contradictions": items}

    @app.post(
        "/remediation/plan",
        tags=["remediation"],
        summary="Generate a remediation plan for a contradiction (admin)",
        response_model=RemediationPlanResponse,
        dependencies=[Depends(remediation.require_admin)],
    )
    def remediation_plan(req: RemediationPlanRequest) -> Any:
        contradiction = store.get_contradiction(req.contradictionId)
        if not contradiction:
            raise HTTPException(status_code=404, detail="contradiction not found")
        return remediation.build_plan(store, contradiction)

    @app.post(
        "/remediation/apply",
        tags=["remediation"],
        summary="Apply remediation (admin token; on-chain when configured)",
        response_model=RemediationApplyResponse,
        response_model_exclude_none=True,
        dependencies=[Depends(remediation.require_admin)],
    )
    def remediation_apply(req: RemediationApplyRequest) -> Any:
        contradiction = store.get_contradiction(req.contradictionId)
        if not contradiction:
            raise HTTPException(status_code=404, detail="contradiction not found")
        if contradiction["status"] == "resolved":
            # Idempotency: re-applying would repeat on-chain actions.
            raise HTTPException(
                status_code=409, detail="contradiction already resolved"
            )
        result = remediation.apply_plan(store, contradiction)
        run_recompute()
        return result

    @app.post(
        "/admin/quarantine",
        tags=["admin"],
        summary="Quarantine a seller",
        response_model=QuarantineResponse,
        response_model_exclude_none=True,
        dependencies=[Depends(remediation.require_admin)],
    )
    def admin_quarantine(req: QuarantineRequest) -> Any:
        result = remediation.quarantine_seller(store, req.seller)
        run_recompute()
        return result

    @app.post(
        "/admin/freeze",
        tags=["admin"],
        summary="Freeze an agent",
        response_model=FreezeResponse,
        response_model_exclude_none=True,
        dependencies=[Depends(remediation.require_admin)],
    )
    def admin_freeze(req: FreezeRequest) -> Any:
        result = remediation.freeze_agent(store, req.agent)
        run_recompute()
        return result

    @app.post(
        "/admin/unfreeze",
        tags=["admin"],
        summary="Unfreeze an agent",
        response_model=FreezeResponse,
        response_model_exclude_none=True,
        dependencies=[Depends(remediation.require_admin)],
    )
    def admin_unfreeze(req: FreezeRequest) -> Any:
        result = remediation.unfreeze_agent(store, req.agent)
        run_recompute()
        return result

    # -- Time-Travel Incident Replay -------------------------------------
    # Public reads, like /graph and /contradictions: replay exposes the
    # same graph state those endpoints already serve, just as of T.
    def _parse_ts(value: str | None, field: str) -> float:
        try:
            return timeline_mod.parse_timestamp(value, field)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc))

    @app.get(
        "/timeline/range",
        tags=["timeline"],
        summary="Recorded history bounds for replay scrubbing",
        response_model=TimelineRangeResponse,
    )
    def timeline_range() -> Any:
        start = time.perf_counter()
        try:
            flush_events()
            return timeline.range()
        finally:
            metrics.observe_timeline("range", time.perf_counter() - start)

    @app.get(
        "/timeline/snapshot",
        tags=["timeline"],
        summary="Graph/trust/Sybil/contradiction state as of a timestamp",
        response_model=TimelineSnapshotResponse,
    )
    def timeline_snapshot(
        at: str = Query(..., description="ISO-8601 timestamp or epoch milliseconds"),
    ) -> Any:
        start = time.perf_counter()
        try:
            flush_events()
            # JSONResponse skips response-model re-validation of the
            # ~10k-edge payload (schema remains in OpenAPI); the snapshot
            # dict is constructed to TimelineSnapshotResponse's shape.
            return JSONResponse(timeline.snapshot(_parse_ts(at, "at")))
        finally:
            metrics.observe_timeline("snapshot", time.perf_counter() - start)

    @app.get(
        "/timeline/diff",
        tags=["timeline"],
        summary="What changed between two instants (nodes/edges/trust/"
        "contradictions/Sybil clusters)",
        response_model=TimelineDiffResponse,
    )
    def timeline_diff(
        from_: str = Query(..., alias="from", description="ISO-8601 or epoch ms"),
        to: str = Query(..., description="ISO-8601 or epoch ms"),
    ) -> Any:
        start = time.perf_counter()
        try:
            flush_events()
            from_ts = _parse_ts(from_, "from")
            to_ts = _parse_ts(to, "to")
            if from_ts > to_ts:
                raise HTTPException(status_code=422, detail="from must be <= to")
            return JSONResponse(timeline.diff(from_ts, to_ts))
        finally:
            metrics.observe_timeline("diff", time.perf_counter() - start)

    @app.get(
        "/timeline/events",
        tags=["timeline"],
        summary="Chronological replay markers (events + graph mutations)",
        response_model=TimelineEventsResponse,
    )
    def timeline_events(
        from_: str | None = Query(
            None, alias="from", description="ISO-8601 or epoch ms; default: earliest"
        ),
        to: str | None = Query(
            None, description="ISO-8601 or epoch ms; default: latest"
        ),
        limit: int = Query(1000, ge=1, le=10000),
    ) -> Any:
        start = time.perf_counter()
        try:
            flush_events()
            from_ts = _parse_ts(from_, "from") if from_ is not None else None
            to_ts = _parse_ts(to, "to") if to is not None else None
            if from_ts is not None and to_ts is not None and from_ts > to_ts:
                raise HTTPException(status_code=422, detail="from must be <= to")
            return timeline.events(from_ts, to_ts, limit)
        finally:
            metrics.observe_timeline("events", time.perf_counter() - start)

    @app.post(
        "/stress/seed",
        tags=["stress"],
        summary="Seed deterministic synthetic graph (admin token)",
        response_model=StressSeedResponse,
        dependencies=[Depends(remediation.require_admin)],
    )
    def stress_seed(req: StressSeedRequest) -> Any:
        counts = stress.generate(store, req.nodes, req.events, req.seed)
        # The seeded history ends at timelineEnd; stamp analytics and
        # contradiction findings there so replay sees them appear at the
        # end of the incident, not at wall-clock seed time.
        analytics = run_recompute(ts=counts["timelineEnd"])
        return {
            **counts,
            "sybilClusters": analytics["sybilClusters"],
            "openContradictions": analytics["contradictions"],
            "recomputeMs": analytics["durationMs"],
        }

    return app


app = create_app()
