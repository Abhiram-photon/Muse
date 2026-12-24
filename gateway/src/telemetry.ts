import type { Server as HttpServer, IncomingMessage } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import type { GatewayConfig } from "./config.js";
import { tokenEquals } from "./auth.js";

/** WS subprotocol carrying the telemetry token, so browsers never put the
 *  token in the URL (URLs land in logs/history): the client offers
 *  `aegis-telemetry.<base64url(token)>` and the server echoes it back. */
export const TELEMETRY_PROTOCOL_PREFIX = "aegis-telemetry.";
export function telemetryProtocol(token: string): string {
  return TELEMETRY_PROTOCOL_PREFIX + Buffer.from(token, "utf8").toString("base64url");
}
const MAX_CLIENTS = 100;
const MAX_BUFFERED_BYTES = 1_048_576;

export type TelemetryType =
  | "payment.required" | "payment.verified" | "payment.settled"
  | "guardrail.blocked" | "voucher.accumulated" | "batch.settled"
  | "agent.frozen" | "agent.unfrozen" | "chaos.report"
  | "payment.locked" | "payment.lock_released" | "payment.lock_release_failed"
  | "session.denied"
  | "session.issued" | "session.revoked"
  | "hitl.pending" | "hitl.approved" | "hitl.rejected" | "hitl.timeout"
  | "idempotency.conflict";

export interface TelemetryEvent {
  type: TelemetryType; ts: string; correlationId: string;
  data: Record<string, unknown>;
}

export class TelemetryHub {
  private clients = new Set<WebSocket>();
  private history: TelemetryEvent[] = [];
  constructor(private cfg: GatewayConfig) {}

  broadcast(type: TelemetryType, correlationId: string, data: Record<string, unknown>): TelemetryEvent {
    const event: TelemetryEvent = { type, ts: new Date().toISOString(), correlationId, data };
    this.history.push(event);
    if (this.history.length > 500) this.history.shift();
    const msg = JSON.stringify(event);
    for (const c of this.clients) {
      if (c.readyState !== WebSocket.OPEN) continue;
      // Slow/dead consumers must not buffer unboundedly in gateway memory.
      if (c.bufferedAmount > MAX_BUFFERED_BYTES) { c.terminate(); this.clients.delete(c); continue; }
      c.send(msg);
    }
    return event;
  }
  recent(): TelemetryEvent[] { return [...this.history]; }
  get clientCount(): number { return this.clients.size; }

  /** Attach to an HTTP server; unauthenticated upgrades are rejected 401.
   *  Token sources, in order: Sec-WebSocket-Protocol (browser-safe, no URL
   *  leakage), x-telemetry-token / Authorization headers (non-browser),
   *  ?token= query (legacy; still accepted for local tooling). A present
   *  Origin header must be in the CORS allowlist (blocks cross-site WS
   *  hijacking from arbitrary web pages when dev tokens are in use). */
  attach(server: HttpServer): WebSocketServer {
    const wss = new WebSocketServer({
      noServer: true,
      // Select the auth subprotocol so browsers accept the upgrade.
      handleProtocols: (protocols) =>
        [...protocols].find(x => x.startsWith(TELEMETRY_PROTOCOL_PREFIX)) ?? false,
    });
    server.on("upgrade", (req: IncomingMessage, socket, head) => {
      const reject = (code: number, label: string) => {
        socket.write(`HTTP/1.1 ${code} ${label}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
      };
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== "/ws/telemetry") { socket.destroy(); return; }
      const origin = req.headers.origin;
      if (origin && !this.cfg.corsOrigins.includes(origin)) {
        reject(403, "Forbidden"); return;
      }
      if (this.clients.size >= MAX_CLIENTS) { reject(503, "Service Unavailable"); return; }
      const protocols = String(req.headers["sec-websocket-protocol"] ?? "")
        .split(",").map(x => x.trim()).filter(Boolean);
      const protoToken = protocols
        .find(x => x.startsWith(TELEMETRY_PROTOCOL_PREFIX))
        ?.slice(TELEMETRY_PROTOCOL_PREFIX.length);
      const presented = protoToken !== undefined
        ? Buffer.from(protoToken, "base64url").toString("utf8")
        : (req.headers["x-telemetry-token"] as string | undefined)
          ?? req.headers.authorization?.replace(/^Bearer\s+/i, "")
          ?? url.searchParams.get("token")
          ?? undefined;
      if (!tokenEquals(presented, this.cfg.telemetryToken)) {
        reject(401, "Unauthorized"); return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.clients.add(ws);
        ws.on("close", () => this.clients.delete(ws));
        ws.on("error", () => this.clients.delete(ws));
      });
    });
    return wss;
  }
}
