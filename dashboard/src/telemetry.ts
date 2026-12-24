export const TELEMETRY_TYPES = [
  'payment.required',
  'payment.verified',
  'payment.settled',
  'guardrail.blocked',
  'voucher.accumulated',
  'batch.settled',
  'agent.frozen',
  'chaos.report',
] as const;

export type TelemetryType = (typeof TELEMETRY_TYPES)[number];

export interface TelemetryEvent {
  type: TelemetryType;
  ts: string;
  correlationId: string;
  data: Record<string, unknown>;
}

export type WsStatus = 'connecting' | 'open' | 'closed' | 'error';

export function buildTelemetryUrl(gatewayUrl: string): string {
  // Resolve relative gateway prefixes against the actual dashboard origin.
  // This is required when the dashboard is served through a preview host or
  // a reverse proxy; a browser must not assume that localhost is the API.
  const base = gatewayUrl.replace(/\/$/, '');
  const url = new URL(base, globalThis.location?.href ?? 'http://dashboard.invalid');
  if (url.protocol === 'http:') url.protocol = 'ws:';
  else if (url.protocol === 'https:') url.protocol = 'wss:';
  url.pathname = `${url.pathname.replace(/\/$/, '')}/ws/telemetry`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

/** Token travels in the Sec-WebSocket-Protocol header, not the URL: URLs
 *  are written to proxy/server logs and browser history. The gateway
 *  accepts `aegis-telemetry.<base64url(token)>` and echoes it back. */
export function telemetryProtocol(token: string): string {
  const bytes = new TextEncoder().encode(token);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return 'aegis-telemetry.' + btoa(binary)
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function parseTelemetryMessage(raw: unknown): TelemetryEvent | null {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { return null; }
  }
  if (!value || typeof value !== 'object') return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.type !== 'string' || !(TELEMETRY_TYPES as readonly string[]).includes(rec.type)) {
    return null;
  }
  return {
    type: rec.type as TelemetryType,
    ts: typeof rec.ts === 'string' ? rec.ts : new Date().toISOString(),
    correlationId: typeof rec.correlationId === 'string' ? rec.correlationId : '',
    data: rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data)
      ? (rec.data as Record<string, unknown>)
      : {},
  };
}

/** Bounded in-memory event buffer with subscribers. */
export class EventBuffer {
  private events: TelemetryEvent[] = [];
  private listeners = new Set<(events: TelemetryEvent[]) => void>();
  constructor(private readonly max = 300) {}
  push(event: TelemetryEvent): void {
    this.events = [...this.events.slice(-(this.max - 1)), event];
    for (const fn of this.listeners) fn(this.events);
  }
  clear(): void {
    this.events = [];
    for (const fn of this.listeners) fn(this.events);
  }
  get snapshot(): TelemetryEvent[] { return this.events; }
  subscribe(fn: (events: TelemetryEvent[]) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

export function nextBackoffMs(attempt: number, baseMs = 500, capMs = 15_000): number {
  return Math.min(capMs, baseMs * 2 ** Math.max(0, attempt));
}

interface WebSocketLike {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  close(): void;
  readyState: number;
}

export interface TelemetryClientOptions {
  onEvent?: (event: TelemetryEvent) => void;
  onStatus?: (status: WsStatus) => void;
  webSocketFactory?: (url: string, protocols: string[]) => WebSocketLike;
  baseBackoffMs?: number;
  capBackoffMs?: number;
  /** Injectable timer for tests. Returns a cancel function. */
  schedule?: (fn: () => void, ms: number) => () => void;
}

export class TelemetryClient {
  readonly buffer = new EventBuffer();
  private ws: WebSocketLike | null = null;
  private attempt = 0;
  private stopped = true;
  private cancelTimer: (() => void) | null = null;
  status: WsStatus = 'closed';

  constructor(
    private readonly gatewayUrl: string,
    private readonly token: string,
    private readonly opts: TelemetryClientOptions = {},
  ) {}

  get url(): string { return buildTelemetryUrl(this.gatewayUrl); }
  get protocols(): string[] { return [telemetryProtocol(this.token)]; }

  connect(): void {
    this.stopped = false;
    this.openSocket();
  }

  disconnect(): void {
    this.stopped = true;
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.ws?.close();
    this.ws = null;
    this.setStatus('closed');
  }

  private setStatus(s: WsStatus): void {
    this.status = s;
    this.opts.onStatus?.(s);
  }

  private openSocket(): void {
    if (this.stopped) return;
    this.setStatus('connecting');
    const factory = this.opts.webSocketFactory
      ?? ((url: string, protocols: string[]) =>
        new WebSocket(url, protocols) as unknown as WebSocketLike);
    let ws: WebSocketLike;
    try {
      ws = factory(this.url, this.protocols);
    } catch {
      this.setStatus('error');
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => { this.attempt = 0; this.setStatus('open'); };
    ws.onmessage = (ev) => {
      const parsed = parseTelemetryMessage(ev.data);
      if (!parsed) return;
      this.buffer.push(parsed);
      this.opts.onEvent?.(parsed);
    };
    ws.onerror = () => { this.setStatus('error'); };
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      this.setStatus('closed');
      if (!this.stopped) this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    const delay = nextBackoffMs(this.attempt, this.opts.baseBackoffMs ?? 500, this.opts.capBackoffMs ?? 15_000);
    this.attempt += 1;
    const schedule = this.opts.schedule ?? ((fn, ms) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    });
    this.cancelTimer?.();
    this.cancelTimer = schedule(() => this.openSocket(), delay);
  }
}
