import { describe, expect, it, vi } from 'vitest';
import {
  EventBuffer, TelemetryClient, buildTelemetryUrl, nextBackoffMs,
  parseTelemetryMessage, telemetryProtocol,
} from '../src/telemetry';

describe('telemetry parsing', () => {
  it('builds ws URL without token; token rides the subprotocol', () => {
    expect(buildTelemetryUrl('http://localhost:4021'))
      .toBe('ws://localhost:4021/ws/telemetry');
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    expect(buildTelemetryUrl('/gateway'))
      .toBe(`${protocol}//${window.location.host}/gateway/ws/telemetry`);
    expect(buildTelemetryUrl('https://gw.example.com/'))
      .toBe('wss://gw.example.com/ws/telemetry');
    const proto = telemetryProtocol('s3cret-token');
    expect(proto.startsWith('aegis-telemetry.')).toBe(true);
    expect(proto).not.toContain('s3cret-token');
    const b64 = proto.slice('aegis-telemetry.'.length)
      .replace(/-/g, '+').replace(/_/g, '/');
    expect(atob(b64)).toBe('s3cret-token');
  });

  it('parses a valid guardrail.blocked message', () => {
    const ev = parseTelemetryMessage(JSON.stringify({
      type: 'guardrail.blocked', ts: '2026-12-24T00:00:00Z', correlationId: 'c1',
      data: { reasons: ['per-tx cap exceeded'] },
    }));
    expect(ev?.type).toBe('guardrail.blocked');
    expect(ev?.data.reasons).toEqual(['per-tx cap exceeded']);
  });

  it('rejects garbage, unknown types and non-objects', () => {
    expect(parseTelemetryMessage('not json')).toBeNull();
    expect(parseTelemetryMessage(JSON.stringify({ type: 'nope', data: {} }))).toBeNull();
    expect(parseTelemetryMessage(42)).toBeNull();
    expect(parseTelemetryMessage(null)).toBeNull();
  });

  it('defaults missing ts/correlationId/data', () => {
    const ev = parseTelemetryMessage({ type: 'payment.settled' });
    expect(ev?.correlationId).toBe('');
    expect(ev?.data).toEqual({});
    expect(ev?.ts).toBeTruthy();
  });
});

describe('backoff + buffer', () => {
  it('exponential backoff capped', () => {
    expect(nextBackoffMs(0)).toBe(500);
    expect(nextBackoffMs(1)).toBe(1000);
    expect(nextBackoffMs(2)).toBe(2000);
    expect(nextBackoffMs(20)).toBe(15000);
  });

  it('buffer is bounded and notifies subscribers', () => {
    const buf = new EventBuffer(3);
    const seen: number[] = [];
    const unsub = buf.subscribe((evs) => seen.push(evs.length));
    for (let i = 0; i < 5; i++) {
      buf.push({ type: 'payment.settled', ts: String(i), correlationId: '', data: {} });
    }
    expect(buf.snapshot).toHaveLength(3);
    expect(buf.snapshot[0].ts).toBe('2');
    expect(seen).toEqual([1, 2, 3, 3, 3]);
    unsub();
  });
});

describe('TelemetryClient reconnect', () => {
  it('reconnects with backoff after close, stops after disconnect', () => {
    const sockets: Array<{
      url: string;
      protocols?: string[];
      onopen: (() => void) | null;
      onmessage: ((ev: { data: unknown }) => void) | null;
      onclose: (() => void) | null;
      onerror: (() => void) | null;
      close: () => void;
      readyState: number;
    }> = [];
    const scheduled: { fn: () => void; ms: number }[] = [];
    const statuses: string[] = [];
    const events: string[] = [];
    const client = new TelemetryClient('http://localhost:4021', 'tok', {
      onStatus: (s) => statuses.push(s),
      onEvent: (e) => events.push(e.type),
      webSocketFactory: (url, protocols) => {
        const s = {
          url, protocols, onopen: null, onmessage: null, onclose: null,
          onerror: null, close: vi.fn(), readyState: 0,
        };
        sockets.push(s);
        return s;
      },
      schedule: (fn, ms) => { scheduled.push({ fn, ms }); return () => undefined; },
    });

    client.connect();
    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toBe('ws://localhost:4021/ws/telemetry');
    expect(sockets[0].protocols).toEqual([telemetryProtocol('tok')]);
    sockets[0].onopen?.();
    sockets[0].onmessage?.({ data: JSON.stringify({ type: 'payment.required', ts: 't', correlationId: 'c', data: {} }) });
    sockets[0].onmessage?.({ data: 'garbage' });
    expect(events).toEqual(['payment.required']);
    expect(client.buffer.snapshot).toHaveLength(1);

    // Drop -> reconnect scheduled at 500ms; firing it opens a new socket.
    sockets[0].onclose?.();
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].ms).toBe(500);
    scheduled[0].fn();
    expect(sockets).toHaveLength(2);

    // Second drop without a successful open -> backoff doubles.
    sockets[1].onclose?.();
    expect(scheduled[1].ms).toBe(1000);
    scheduled[1].fn();
    expect(sockets).toHaveLength(3);

    // Explicit disconnect: no further reconnect.
    client.disconnect();
    sockets[2].onclose?.();
    expect(scheduled).toHaveLength(2);
    expect(statuses).toContain('open');
    expect(statuses[statuses.length - 1]).toBe('closed');
  });
});
