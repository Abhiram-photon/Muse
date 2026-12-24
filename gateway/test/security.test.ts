import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import WebSocket from "ws";
import { createGateway, type Gateway } from "../src/app.js";
import { loadConfig, ANVIL, type GatewayConfig } from "../src/config.js";
import {
  decodePaymentRequired, encodeHeader, signExact, signVoucher, signOpenEscrow,
  type PaymentPayload, type PaymentRequired,
} from "../src/x402.js";
import type { GraphChecker } from "../src/guardrail.js";
import { devWallet } from "../src/simulators.js";
import { telemetryProtocol } from "../src/telemetry.js";

const allowGraph: GraphChecker = async () => ({
  allowed: true, reasons: [], agentTrust: 0.9, sellerTrust: 0.9,
  sybilFlag: false, velocityAnomaly: false, contradictions: 0, riskDistance: null,
});

interface Running { base: string; gw: Gateway; server: Server }
let running: Running | null = null;
async function start(overrides: Partial<GatewayConfig> = {},
                     graphChecker: GraphChecker = allowGraph): Promise<Running> {
  const cfg = loadConfig({}, { quiet: true, graphEngineUrl: "http://127.0.0.1:9", ...overrides });
  const gw = createGateway({ cfg, graphChecker });
  const server = createServer(gw.app);
  gw.attachTelemetry(server);
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const addr = server.address() as { port: number };
  running = { base: `http://127.0.0.1:${addr.port}`, gw, server };
  return running;
}
afterEach(async () => {
  if (running) await new Promise<void>(r => running!.server.close(() => r()));
  running = null;
});

async function quote(base: string, path = "/api/market-alpha"): Promise<PaymentRequired> {
  const res = await fetch(`${base}${path}`, { headers: { Prefer: "x402" } });
  return decodePaymentRequired(res.headers.get("payment-required")!);
}
async function pay(base: string, payload: PaymentPayload, path = "/api/market-alpha") {
  const res = await fetch(`${base}${path}`,
    { headers: { "PAYMENT-SIGNATURE": encodeHeader(payload) } });
  return { status: res.status, body: await res.json().catch(() => ({})) as any };
}
const future = (sec = 3600) => String(Math.floor(Date.now() / 1000) + sec);

describe("security audit regressions (gateway)", () => {
  it("POST /escrows requires agent signature or admin; nonce is single-use", async () => {
    const { base, gw } = await start();
    const agent = devWallet(1);
    const unsigned = await fetch(`${base}/escrows`, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: agent.address, seller: ANVIL.attacker,
        maxAmount: "1000000", validBefore: future() }) });
    expect(unsigned.status).toBe(401);

    // Signed by the wrong key (rogue signing for the victim agent).
    const rogueSigned = await signOpenEscrow(devWallet(3), gw.cfg, {
      seller: ANVIL.seller, maxAmount: "10000", validBefore: future() });
    const wrong = await fetch(`${base}/escrows`, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...rogueSigned, agent: agent.address }) });
    expect(wrong.status).toBe(401);

    const good = await signOpenEscrow(agent, gw.cfg, {
      seller: ANVIL.seller, maxAmount: "10000", validBefore: future() });
    const opened = await fetch(`${base}/escrows`, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify(good) });
    expect(opened.status).toBe(201);
    // Replay of the same signed open request must not lock funds twice.
    const replay = await fetch(`${base}/escrows`, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify(good) });
    expect(replay.status).toBe(409);

    // Admin token may open on behalf of an agent (operator path).
    const adminOpened = await fetch(`${base}/escrows`, { method: "POST",
      headers: { "content-type": "application/json",
                 "x-admin-token": gw.cfg.adminToken },
      body: JSON.stringify({ agent: agent.address, seller: ANVIL.seller,
        maxAmount: "5000", validBefore: future() }) });
    expect(adminOpened.status).toBe(201);
  });

  it("voucher against unknown escrow fails closed; sequence gaps rejected", async () => {
    const { base, gw } = await start();
    const agent = devWallet(1);
    const required = await quote(base);
    const ghost = await signVoucher(agent, gw.cfg, required,
      { escrowId: "424242", sequence: "1", cumulativeAmount: "1000" });
    expect((await pay(base, ghost)).body.error).toBe("ESCROW_NOT_FOUND");

    const v = await (await fetch(`${base}/verify`, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paymentPayload: ghost,
                             paymentRequirements: required.accepts[1] }) })).json();
    expect(v).toMatchObject({ isValid: false, invalidReason: "ESCROW_NOT_FOUND" });

    const openReq = await signOpenEscrow(agent, gw.cfg, {
      seller: ANVIL.seller, maxAmount: "2000", validBefore: future() });
    const { escrowId } = await (await fetch(`${base}/escrows`, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(openReq) })).json() as any;
    const gap = await signVoucher(agent, gw.cfg, required,
      { escrowId, sequence: "3", cumulativeAmount: "1000" });
    expect((await pay(base, gap)).body.error).toBe("SEQUENCE_GAP");
  });

  it("invalid signatures do not poison graph velocity or local caps", async () => {
    let graphCalls = 0;
    const counting: GraphChecker = async () => { graphCalls++; return allowGraph({} as any); };
    const { base, gw } = await start({}, counting);
    const required = await quote(base);
    // 25 payloads naming the victim as payer but signed by the rogue key.
    for (let i = 0; i < 25; i++) {
      const p = await signExact(devWallet(3), gw.cfg, required);
      (p.payload as any).authorization.from = ANVIL.agent;
      const res = await pay(base, p);
      expect(res.status).toBe(402);
    }
    expect(graphCalls).toBe(0); // guardrail never recorded the garbage
    const ok = await pay(base, await signExact(devWallet(1), gw.cfg, required));
    expect(ok.status).toBe(200); // velocity breaker not tripped for victim
  });

  it("concurrent duplicate voucher/exact settle exactly once", async () => {
    const { base, gw } = await start();
    const agent = devWallet(1);
    const required = await quote(base);
    const openReq = await signOpenEscrow(agent, gw.cfg, {
      seller: ANVIL.seller, maxAmount: "2000", validBefore: future() });
    const { escrowId } = await (await fetch(`${base}/escrows`, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(openReq) })).json() as any;
    const voucher = await signVoucher(agent, gw.cfg, required,
      { escrowId, sequence: "1", cumulativeAmount: "2000" });
    const results = await Promise.all([pay(base, voucher), pay(base, voucher),
                                       pay(base, voucher)]);
    expect(results.filter(r => r.status === 200)).toHaveLength(1);

    const exact = await signExact(agent, gw.cfg, required);
    const exactResults = await Promise.all([pay(base, exact), pay(base, exact)]);
    expect(exactResults.filter(r => r.status === 200)).toHaveLength(1);
  });

  it("rate limits sensitive endpoints per IP", async () => {
    const { base } = await start({ sensitiveRateLimitPerMin: 3 });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await fetch(`${base}/verify`, { method: "POST",
        headers: { "content-type": "application/json" }, body: "{}" });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 3)).toEqual([400, 400, 400]);
    expect(statuses[3]).toBe(429);
  });

  it("metrics route label is allowlisted (no cardinality DoS)", async () => {
    const { base } = await start();
    await fetch(`${base}/nope-${"a".repeat(40)}`);
    await fetch(`${base}/other-${"b".repeat(40)}`);
    const text = await (await fetch(`${base}/metrics`)).text();
    expect(text).toContain('route="other"');
    expect(text).not.toContain("nope-");
    expect(text).not.toContain("other-");
  });

  it("production mode refuses default dev secrets", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(/default dev/);
    const cfg = loadConfig({ NODE_ENV: "production",
      ADMIN_TOKEN: "real-admin", TELEMETRY_TOKEN: "real-telemetry",
      OPERATOR_PRIVATE_KEY: "0x" + "11".repeat(32) });
    expect(cfg.adminToken).toBe("real-admin");
    expect(() => loadConfig({ NODE_ENV: "production",
      GUARDRAIL_FAIL_OPEN: "true", ADMIN_TOKEN: "a", TELEMETRY_TOKEN: "t",
      OPERATOR_PRIVATE_KEY: "0x" + "11".repeat(32) })).toThrow(/FAIL_OPEN/);
  });

  it("WS telemetry accepts subprotocol token, rejects foreign Origin", async () => {
    const { base, gw } = await start();
    const wsBase = base.replace("http://", "ws://");
    const opened = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`${wsBase}/ws/telemetry`,
        [telemetryProtocol(gw.cfg.telemetryToken)]);
      ws.on("open", () => { ws.close(); resolve(true); });
      ws.on("error", () => resolve(false));
      setTimeout(() => resolve(false), 3000);
    });
    expect(opened).toBe(true);

    const foreignStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(
        `${wsBase}/ws/telemetry?token=${gw.cfg.telemetryToken}`,
        { headers: { Origin: "https://evil.example" } });
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("error", () => resolve(0));
      setTimeout(() => resolve(-1), 3000);
    });
    expect(foreignStatus).toBe(403);
  });
});
