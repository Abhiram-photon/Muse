import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import WebSocket from "ws";
import { createGateway, type Gateway } from "../src/app.js";
import { loadConfig, ANVIL, type GatewayConfig } from "../src/config.js";
import {
  decodePaymentRequired, decodeSettlement, encodeHeader, signExact, signVoucher,
  signOpenEscrow, type PaymentPayload, type PaymentRequired,
} from "../src/x402.js";
import { createGraphChecker, type GraphChecker } from "../src/guardrail.js";
import { devWallet } from "../src/simulators.js";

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
  expect(res.status).toBe(402);
  return decodePaymentRequired(res.headers.get("payment-required")!);
}
async function pay(base: string, payload: PaymentPayload, path = "/api/market-alpha") {
  const res = await fetch(`${base}${path}`,
    { headers: { "PAYMENT-SIGNATURE": encodeHeader(payload) } });
  return { status: res.status, body: await res.json().catch(() => ({})) as any,
           paymentResponse: res.headers.get("payment-response") };
}
const admin = (gw: Gateway) => ({ "x-admin-token": gw.cfg.adminToken,
                                   "content-type": "application/json" });

describe("facilitator + paid APIs", () => {
  it("health, supported, openapi, unpaid 402 shape, CORS", async () => {
    const { base } = await start();
    expect((await (await fetch(`${base}/health`)).json()).status).toBe("ok");
    const supported = await (await fetch(`${base}/supported`)).json();
    expect(supported.kinds.map((k: any) => k.scheme)).toEqual(["exact", "upto"]);
    expect(supported.signers["eip155:31337"]).toEqual([ANVIL.operator]);
    const spec = await (await fetch(`${base}/openapi.json`)).json();
    expect(spec.openapi).toBe("3.1.0");
    expect(Object.keys(spec.paths)).toContain("/chaos/sybil-ring");

    const required = await quote(base);
    expect(required.x402Version).toBe(2);
    expect(required.accepts.map(a => [a.scheme, a.amount]))
      .toEqual([["exact", "2000"], ["upto", "2000"]]);
    expect(required.accepts[0].payTo).toBe(ANVIL.seller);
    expect(required.accepts[1].extra.vault).toBeTruthy();

    const cors = await fetch(`${base}/health`, { headers: { Origin: "http://localhost:5173" } });
    expect(cors.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
  });

  it("exact happy path settles; replay, expiry, wrong amount/payTo are rejected", async () => {
    const { base, gw } = await start();
    const agent = devWallet(1);
    const required = await quote(base);
    const payload = await signExact(agent, gw.cfg, required);
    const ok = await pay(base, payload);
    expect(ok.status).toBe(200);
    const settlement = decodeSettlement(ok.paymentResponse!);
    expect(settlement).toMatchObject({ success: true, amount: "2000", payer: ANVIL.agent,
                                       network: "eip155:31337" });
    expect(settlement.transaction).toMatch(/^0x[0-9a-f]{64}$/);

    const replay = await pay(base, payload);
    expect(replay.status).toBe(402);
    expect(replay.body.error).toBe("NONCE_REPLAY");

    const expired = await signExact(agent, gw.cfg, required,
      { validBefore: Math.floor(Date.now() / 1000) - 5 });
    expect((await pay(base, expired)).body.error).toBe("EXPIRED");

    const cheap = await signExact(agent, gw.cfg, required, { valueOverride: "1" });
    expect((await pay(base, cheap)).body.error).toBe("AMOUNT_MISMATCH");

    const poisoned = await signExact(devWallet(3), gw.cfg, required,
      { acceptedOverride: { ...required.accepts[0], payTo: ANVIL.attacker },
        toOverride: ANVIL.attacker });
    const blocked = await pay(base, poisoned);
    expect(blocked.status).toBe(403);
    expect(blocked.body).toMatchObject({ error: "GUARDRAIL_BLOCKED",
                                        reasons: ["PAYTO_MISMATCH"] });
    expect(blocked.body.correlationId).toBeTruthy();
  });

  it("/verify and /settle facilitator endpoints", async () => {
    const { base, gw } = await start();
    const required = await quote(base, "/api/deep-scrape");
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const body = JSON.stringify({ paymentPayload: payload,
                                  paymentRequirements: required.accepts[0] });
    const v = await (await fetch(`${base}/verify`, { method: "POST",
      headers: { "content-type": "application/json" }, body })).json();
    expect(v).toMatchObject({ isValid: true, invalidReason: null, payer: ANVIL.agent });
    const s = await (await fetch(`${base}/settle`, { method: "POST",
      headers: { "content-type": "application/json" }, body })).json();
    expect(s).toMatchObject({ success: true, amount: "5000", network: "eip155:31337" });
    const s2 = await (await fetch(`${base}/settle`, { method: "POST",
      headers: { "content-type": "application/json" }, body })).json();
    expect(s2.success).toBe(false);
    expect(s2.errorReason).toBe("NONCE_REPLAY");
  });

  it("upto fixed-price paid API requires exact delta; facilitator metering allows partial", async () => {
    const { base, gw } = await start();
    const agent = devWallet(1);
    const required = await quote(base); // market-alpha fixed price 2000
    const openEscrow = async (maxAmount: string) => {
      const openReq = await signOpenEscrow(agent, gw.cfg, {
        seller: ANVIL.seller, maxAmount,
        validBefore: String(Math.floor(Date.now() / 1000) + 3600) });
      const opened = await fetch(`${base}/escrows`, { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify(openReq) });
      expect(opened.status).toBe(201);
      return (await opened.json() as any).escrowId as string;
    };
    const escrowId = await openEscrow("2000");
    // Half-price voucher against a fixed-price resource: rejected, and
    // the escrow sequence is not consumed.
    const half = await signVoucher(agent, gw.cfg, required,
      { escrowId, sequence: "1", cumulativeAmount: "1000" });
    const rHalf = await pay(base, half);
    expect(rHalf.status).toBe(402);
    expect(rHalf.body.error).toBe("AMOUNT_MISMATCH");
    // Full-price delta settles.
    const full = await signVoucher(agent, gw.cfg, required,
      { escrowId, sequence: "1", cumulativeAmount: "2000" });
    const r1 = await pay(base, full);
    expect(r1.status).toBe(200);
    expect(decodeSettlement(r1.paymentResponse!).amount).toBe("2000");
    expect((await pay(base, full)).body.error).toBe("SEQUENCE_REGRESSION");
    const over = await signVoucher(agent, gw.cfg, required,
      { escrowId, sequence: "2", cumulativeAmount: "3000" });
    expect((await pay(base, over)).body.error).toBe("OVER_CLAIM");

    const batch = await fetch(`${base}/admin/settle-batch`, { method: "POST",
      headers: admin(gw), body: JSON.stringify({ escrowId }) });
    expect(batch.status).toBe(200);
    expect((await batch.json()).settledAmountAtomic).toBe("2000");

    // Generic facilitator /verify + /settle keeps upto metering: a
    // partial cumulative delta against a larger quoted max settles.
    const meterEscrow = await openEscrow("4000");
    const upto = required.accepts.find(a => a.scheme === "upto")!;
    const meterReq = { ...upto, amount: "4000",
                       extra: { ...upto.extra, maxAmount: "4000" } };
    const meterPayload = await signVoucher(agent, gw.cfg, required,
      { escrowId: meterEscrow, sequence: "1", cumulativeAmount: "1000",
        acceptedOverride: meterReq });
    const meterBody = JSON.stringify({ paymentPayload: meterPayload,
                                       paymentRequirements: meterReq });
    const mv = await (await fetch(`${base}/verify`, { method: "POST",
      headers: { "content-type": "application/json" }, body: meterBody })).json();
    expect(mv.isValid).toBe(true);
    const ms = await (await fetch(`${base}/settle`, { method: "POST",
      headers: { "content-type": "application/json" }, body: meterBody })).json();
    expect(ms).toMatchObject({ success: true, amount: "1000" });
  });
});

describe("guardrail", () => {
  it("fails closed when graph-engine is unreachable; fail-open only when configured", async () => {
    const deadCfg = loadConfig({}, { quiet: true, graphEngineUrl: "http://127.0.0.1:9",
                                     graphTimeoutMs: 300 });
    const { base, gw } = await start({}, createGraphChecker(deadCfg));
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const res = await pay(base, payload);
    expect(res.status).toBe(403);
    expect(res.body.reasons).toContain("GRAPH_ENGINE_UNREACHABLE");
  });

  it("propagates graph-engine block reasons", async () => {
    const { base, gw } = await start({}, async () => ({
      allowed: false, reasons: ["SYBIL_FLAGGED"], agentTrust: 0.1, sellerTrust: 0.5,
      sybilFlag: true, velocityAnomaly: false, contradictions: 1, riskDistance: 2 }));
    const required = await quote(base);
    const res = await pay(base, await signExact(devWallet(1), gw.cfg, required));
    expect(res.status).toBe(403);
    expect(res.body.reasons).toEqual(["SYBIL_FLAGGED"]);
  });

  it("100 concurrent paid requests never settle past the hourly cap", async () => {
    const { base, gw } = await start({
      hourlyCapAtomic: 20_000, dailyCapAtomic: 1_000_000,
      perTxCapAtomic: 1_000_000, velocityLimitPerMin: 1000 });
    const required = await quote(base);
    const agent = devWallet(1);
    const payloads = await Promise.all(Array.from({ length: 100 },
      () => signExact(agent, gw.cfg, required)));
    const results = await Promise.all(payloads.map(p => pay(base, p)));
    const allowed = results.filter(r => r.status === 200);
    const blockedRes = results.filter(r => r.status === 403);
    expect(allowed.length).toBe(10); // 10 × 2000 = 20000 hourly cap exactly
    expect(blockedRes.length).toBe(90);
    expect(blockedRes.every(r => r.body.reasons.includes("HOURLY_CAP_EXCEEDED"))).toBe(true);
    const state = await (await fetch(`${base}/admin/state`, { headers: admin(gw) })).json();
    const agentState = state.spend.agents[ANVIL.agent.toLowerCase()];
    expect(agentState.spentLastHourAtomic).toBe(20_000);
    expect(agentState.spentLastHourAtomic).toBeLessThanOrEqual(20_000);
  });

  it("velocity circuit breaker trips after 20 paid calls/min", async () => {
    const { base, gw } = await start({ hourlyCapAtomic: 10_000_000,
                                       dailyCapAtomic: 10_000_000 });
    const required = await quote(base);
    const rogue = devWallet(3);
    let last: Awaited<ReturnType<typeof pay>> | null = null;
    for (let i = 0; i < 21; i++)
      last = await pay(base, await signExact(rogue, gw.cfg, required));
    expect(last!.status).toBe(403);
    expect(last!.body.reasons).toContain("VELOCITY_CIRCUIT_BREAKER");
  });
});

describe("MCP, metrics, WS, admin", () => {
  it("MCP initialize/tools/list/tools/call unpaid and paid", async () => {
    const { base, gw } = await start();
    const mcp = async (method: string, params: any = {}, id = 1) =>
      (await fetch(`${base}/mcp`, { method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) })).json();
    expect((await mcp("initialize")).result.serverInfo.name).toBe("aegisgraph-gateway");
    const list = await mcp("tools/list");
    expect(list.result.tools.map((t: any) => t.name))
      .toEqual(["market_alpha", "contract_audit", "deep_scrape"]);
    expect(list.result.tools[0]._meta.x402).toMatchObject(
      { priceUsd: "0.002", schemes: ["exact", "upto"], endpoint: "/api/market-alpha" });
    const unpaid = await mcp("tools/call", { name: "market_alpha", arguments: {} });
    expect(unpaid.result.isError).toBe(true);
    expect(unpaid.result.structuredContent.paymentRequired.accepts).toHaveLength(2);
    const required = unpaid.result.structuredContent.paymentRequired as PaymentRequired;
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const paid = await mcp("tools/call", { name: "market_alpha", arguments: {},
      _meta: { paymentSignature: encodeHeader(payload) } });
    expect(paid.result.isError).toBe(false);
    expect(paid.result.structuredContent.settlement.amount).toBe("2000");
  });

  it("metrics endpoint exposes counters, histogram and spend gauge", async () => {
    const { base, gw } = await start();
    const required = await quote(base);
    await pay(base, await signExact(devWallet(1), gw.cfg, required));
    const poisoned = await signExact(devWallet(3), gw.cfg, required,
      { toOverride: ANVIL.attacker });
    await pay(base, poisoned);
    const text = await (await fetch(`${base}/metrics`)).text();
    expect(text).toContain("aegis_verify_total");
    expect(text).toContain('aegis_settle_total{result="success",scheme="exact"} 1');
    expect(text).toContain('aegis_guardrail_blocked_total{reason="PAYTO_MISMATCH"} 1');
    expect(text).toContain("aegis_http_request_duration_seconds_bucket");
    expect(text).toContain("aegis_spend_hourly_utilization");
  });

  it("WS telemetry rejects bad tokens (401) and streams events to good ones", async () => {
    const { base, gw } = await start();
    const wsBase = base.replace("http://", "ws://");
    const badStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsBase}/ws/telemetry?token=wrong`);
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("error", () => resolve(0));
      setTimeout(() => resolve(-1), 3000);
    });
    expect(badStatus).toBe(401);

    const event = await new Promise<any>((resolve, reject) => {
      const ws = new WebSocket(`${wsBase}/ws/telemetry?token=${gw.cfg.telemetryToken}`);
      const timer = setTimeout(() => reject(new Error("no telemetry event")), 5000);
      ws.on("open", () => { void fetch(`${base}/api/market-alpha`); });
      ws.on("message", (data) => {
        const msg = JSON.parse(String(data));
        if (msg.type === "payment.required") {
          clearTimeout(timer); ws.close(); resolve(msg);
        }
      });
      ws.on("error", reject);
    });
    expect(event.data.paymentRequired.accepts).toHaveLength(2);
    expect(event.correlationId).toBeTruthy();
  });

  it("admin auth, freeze/unfreeze enforcement, state shape", async () => {
    const { base, gw } = await start();
    expect((await fetch(`${base}/admin/state`)).status).toBe(401);
    expect((await fetch(`${base}/chaos/normal`, { method: "POST" })).status).toBe(401);
    const freeze = await fetch(`${base}/admin/freeze`, { method: "POST",
      headers: admin(gw), body: JSON.stringify({ agent: ANVIL.agent }) });
    expect(freeze.status).toBe(200);
    const required = await quote(base);
    const blockedRes = await pay(base, await signExact(devWallet(1), gw.cfg, required));
    expect(blockedRes.status).toBe(403);
    expect(blockedRes.body.reasons).toContain("AGENT_FROZEN");
    await fetch(`${base}/admin/unfreeze`, { method: "POST", headers: admin(gw),
      body: JSON.stringify({ agent: ANVIL.agent }) });
    expect((await pay(base, await signExact(devWallet(1), gw.cfg, required))).status).toBe(200);
    const state = await (await fetch(`${base}/admin/state`, { headers: admin(gw) })).json();
    expect(state.spend.agents).toBeTruthy();
    expect(state.ledger.mode).toBe("local-ledger");
    expect(state.counters).toBeTruthy();
  });
});

describe("chaos scenarios (in-process, stubbed graph)", () => {
  const chaos = async (base: string, gw: Gateway, name: string) => {
    const res = await fetch(`${base}/chaos/${name}`,
      { method: "POST", headers: admin(gw) });
    expect(res.status).toBe(200);
    return res.json();
  };
  it("normal agent pays exact + upto + MCP", async () => {
    const { base, gw } = await start();
    const report = await chaos(base, gw, "normal");
    expect(report).toMatchObject({ scenario: "normal", attempts: 3, allowed: 3, blocked: 0 });
  });
  it("uses the gateway listener port instead of a reverse-proxy Host", async () => {
    const { base, gw } = await start();
    const res = await fetch(`${base}/chaos/normal`, {
      method: "POST",
      headers: { ...admin(gw), host: "127.0.0.1:5173" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      scenario: "normal", attempts: 3, allowed: 3, blocked: 0,
    });
  });
  it("rogue injection is blocked by payTo mismatch", async () => {
    const { base, gw } = await start();
    const report = await chaos(base, gw, "rogue-injection");
    expect(report.blocked).toBe(2);
    expect(report.blocksByReason.PAYTO_MISMATCH).toBe(2);
    expect(report.allowed).toBe(0);
  });
  it("price spike is refused client-side and price is restored", async () => {
    const { base, gw } = await start();
    const report = await chaos(base, gw, "price-spike");
    expect(report.blocked).toBe(1);
    expect(report.blocksByReason.PRICE_SPIKE_CLIENT_REJECTED).toBe(1);
    const required = await quote(base);
    expect(required.accepts[0].amount).toBe("2000");
  });
  it("rogue loop is stopped by the velocity breaker", async () => {
    const { base, gw } = await start({ hourlyCapAtomic: 10_000_000,
                                       dailyCapAtomic: 10_000_000 });
    const report = await chaos(base, gw, "rogue-loop");
    expect(report.attempts).toBe(30);
    expect(report.allowed).toBe(20);
    expect(report.blocked).toBe(10);
    expect(report.blocksByReason.VELOCITY_CIRCUIT_BREAKER).toBe(10);
  });
  it("sybil ring reports wallets, ingest outcome and trust flags", async () => {
    const { base, gw } = await start({ graphEngineUrl: "http://127.0.0.1:9",
                                       graphTimeoutMs: 300 });
    const report = await chaos(base, gw, "sybil-ring");
    expect(report.scenario).toBe("sybil-ring");
    expect(report.attempts).toBe(6);
    const wallets = report.details.find((d: any) => d.label === "sybil wallets");
    expect(wallets.addresses).toHaveLength(6);
    const flags = report.details.find((d: any) => d.label === "graph trust flags");
    expect(flags.flags).toHaveLength(6);
  });
});

describe("escrow opening (regression: voucher binds escrowId)", () => {
  it("POST /escrows returns an id the voucher can settle against; bad input 400s", async () => {
    const { base, gw } = await start();
    const agent = devWallet(1);
    const bad = await fetch(`${base}/escrows`, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: "nope", seller: ANVIL.seller,
        maxAmount: "10000", validBefore: "9999999999" }) });
    expect(bad.status).toBe(400);
    const openReq = await signOpenEscrow(agent, gw.cfg, {
      seller: ANVIL.seller, maxAmount: "10000",
      validBefore: String(Math.floor(Date.now() / 1000) + 3600) });
    const opened = await fetch(`${base}/escrows`, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(openReq) });
    expect(opened.status).toBe(201);
    const { escrowId } = await opened.json() as any;
    expect(escrowId).toMatch(/^\d+$/);
    const required = await quote(base, "/api/contract-audit");
    const payload = await signVoucher(agent, gw.cfg, required,
      { escrowId, sequence: "1", cumulativeAmount: "10000" });
    const res = await pay(base, payload, "/api/contract-audit");
    expect(res.status).toBe(200);
    expect(decodeSettlement(res.paymentResponse!).success).toBe(true);
  });
});
