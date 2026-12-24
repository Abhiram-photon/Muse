"""Reliability regressions for the guardrail attempt event buffer."""

import threading
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from tests.conftest import ADMIN, AGENT, SELLER


def make_client(monkeypatch, tmp_path, cap="2"):
    """Create an app without its background flusher for deterministic tests."""
    monkeypatch.setenv("EVENT_BUFFER_CAP", cap)
    real_start = threading.Thread.start
    monkeypatch.setattr(threading.Thread, "start", lambda self: None)
    app = create_app(str(tmp_path / "events.db"))
    monkeypatch.setattr(threading.Thread, "start", real_start)
    return app, TestClient(app)


def attempt(correlation_id):
    return {
        "agent": AGENT,
        "seller": SELLER,
        "amountAtomic": "2000",
        "correlationId": correlation_id,
    }


def test_failed_flush_restores_the_whole_batch(monkeypatch, tmp_path):
    app, _ = make_client(monkeypatch, tmp_path)
    store = app.state.store
    event = {
        "kind": "guardrail_attempt",
        "agent": AGENT,
        "seller": SELLER,
        "amount_atomic": 2000,
        "correlation_id": "flush-retry",
        "ts": 1.0,
        "props": {},
    }
    app.state.event_buffer.append(event)
    original = store.add_events_batch

    def fail_batch(_events):
        raise RuntimeError("sqlite unavailable")

    monkeypatch.setattr(store, "add_events_batch", fail_batch)
    with pytest.raises(RuntimeError, match="sqlite unavailable"):
        app.state.flush_events()
    assert app.state.event_buffer == [event]

    monkeypatch.setattr(store, "add_events_batch", original)
    app.state.flush_events()
    assert app.state.event_buffer == []
    assert store.event_count(AGENT, 0) == 1


def test_shutdown_stops_event_flusher(tmp_path):
    app = create_app(str(tmp_path / "shutdown.db"))
    with TestClient(app):
        pass
    assert not app.state.event_thread.is_alive()


def test_failed_final_flush_retains_batch(monkeypatch, tmp_path):
    app, _ = make_client(monkeypatch, tmp_path)
    event = {
        "kind": "guardrail_attempt",
        "agent": AGENT,
        "seller": SELLER,
        "amount_atomic": 2000,
        "correlation_id": "shutdown-retry",
        "ts": 1.0,
        "props": {},
    }
    app.state.event_buffer.append(event)

    def fail_batch(_events):
        raise RuntimeError("sqlite unavailable during shutdown")

    monkeypatch.setattr(app.state.store, "add_events_batch", fail_batch)
    app.state.close_event_flusher()
    assert app.state.event_buffer == [event]


def test_concurrent_attempts_snapshot_and_record_atomically(tmp_path):
    app = create_app(str(tmp_path / "concurrent.db"))
    with TestClient(app) as client:
        barrier = threading.Barrier(21)

        def check(index):
            # Distinct sellers isolate the per-agent 20-attempt threshold from
            # the separate per-pair threshold.
            seller = f"0x{index + 1:040x}"
            barrier.wait(timeout=10)
            response = client.post(
                "/guardrail/check",
                headers=ADMIN,
                json={
                    "agent": AGENT,
                    "seller": seller,
                    "amountAtomic": "2000",
                },
            )
            assert response.status_code == 200, response.text
            return response.json()["velocityAnomaly"]

        with ThreadPoolExecutor(max_workers=21) as pool:
            anomalies = list(pool.map(check, range(21)))
    # Exactly the request whose pre-attempt count is 20 crosses the threshold;
    # a stale-snapshot implementation can let all 21 through.
    assert sum(anomalies) == 1


def test_overflow_fails_closed_without_evicting_buffered_attempts(
    monkeypatch, tmp_path
):
    app, client = make_client(monkeypatch, tmp_path)
    store = app.state.store
    for correlation_id in ("a", "b"):
        response = client.post(
            "/guardrail/check", headers=ADMIN, json=attempt(correlation_id)
        )
        assert response.status_code == 200, response.text
    assert len(app.state.event_buffer) == 2
    original = store.add_events_batch

    def fail_batch(_events):
        raise RuntimeError("sqlite unavailable")

    monkeypatch.setattr(store, "add_events_batch", fail_batch)
    # The third attempt occupies the one overflow slot, then its flush fails.
    response = client.post("/guardrail/check", headers=ADMIN, json=attempt("c"))
    assert response.status_code == 503
    assert len(app.state.event_buffer) == 3

    # Further attempts cannot grow the buffer or silently displace events.
    response = client.post("/guardrail/check", headers=ADMIN, json=attempt("d"))
    assert response.status_code == 503
    assert len(app.state.event_buffer) == 3

    # Recovery drains the retained batch, then accepts the new attempt.
    monkeypatch.setattr(store, "add_events_batch", original)
    response = client.post("/guardrail/check", headers=ADMIN, json=attempt("e"))
    assert response.status_code == 200, response.text
    app.state.flush_events()
    assert app.state.event_buffer == []
    events = store.events_range(0, 4_000_000_000, 100)
    assert [event["correlation_id"] for event in events] == ["a", "b", "c", "e"]
