import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { createGateway, type Gateway, type GatewayDeps } from "../src/app.js";
import { loadConfig, ANVIL } from "../src/config.js";
import { LocalLedger } from "../src/ledger.js";
import {
  decodePaymentRequired, encodeHeader, signExact, type PaymentRequired,
} from "../src/x402.js";
import type { GraphChecker } from "../src/guardrail.js";
import { devWallet } from "../src/simulators.js";

const allowGraph: GraphChecker = async () => ({
  allowed: true, reasons: [], agentTrust: 0.9, sellerTrust: 0.9,
  sybilFlag: false, velocityAnomaly: false, contradictions: 0, riskDistance: null,
});

interface Running { base: string; gw: Gateway; server: Server }
let running: Running | null = null;

async function start(deps: GatewayDeps = {}): Promise<Running> {
  const cfg = loadConfig({}, {
    quiet: true, graphEngineUrl: "http://127.0.0.1:9", hitlSweepMs: 50,
  });
  const gw = createGateway({ cfg, graphChecker: allowGraph, ...deps });
  const server = createServer(gw.app);
  gw.attachTelemetry(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  running = { base: `http://127.0.0.1:${address.port}`, gw, server };
  return running;
}

afterEach(async () => {
  if (running) {
    running.gw.close();
    await new Promise<void>((resolve) => running!.server.close(() => resolve()));
  }
  running = null;
});

const admin = (gw: Gateway) => ({ "x-admin-token": gw.cfg.adminToken });

async function quote(base: string): Promise<PaymentRequired> {
  const response = await fetch(`${base}/api/market-alpha`, { headers: { Prefer: "x402" } });
  expect(response.status).toBe(402);
  return decodePaymentRequired(response.headers.get("payment-required")!);
}

async function pay(base: string, payload: Parameters<typeof encodeHeader>[0]) {
  const response = await fetch(`${base}/api/market-alpha`, {
    headers: { "PAYMENT-SIGNATURE": encodeHeader(payload) },
  });
  return { status: response.status, body: await response.json() as any };
}

describe("request and refund failure lifecycle", () => {
  it("forwards an async route rejection to JSON error handling and stays healthy", async () => {
    class BrokenSnapshotLedger extends LocalLedger {
      override async snapshot(): Promise<Record<string, unknown>> {
        throw new Error("snapshot backend unavailable");
      }
    }
    const { base, gw } = await start({ ledger: new BrokenSnapshotLedger() });
    const response = await fetch(`${base}/admin/state`, { headers: admin(gw) });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: "INTERNAL" });
    expect((await fetch(`${base}/health`)).status).toBe(200);
  });

  it("keeps accounting and nonce reserved on release failure, then retries exactly once", async () => {
    class FlakyLedger extends LocalLedger {
      private settleAttempts = 0;
      private releaseAttempts = 0;
      override async settleReservation(lockId: string) {
        if (this.settleAttempts++ === 0) throw new Error("SETTLEMENT_DOWN");
        return super.settleReservation(lockId);
      }
      override async releaseReservation(lockId: string) {
        if (this.releaseAttempts++ === 0) throw new Error("RELEASE_DOWN");
        return super.releaseReservation(lockId);
      }
    }
    const ledger = new FlakyLedger();
    const { base, gw } = await start({ ledger });
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const before = await (await fetch(`${base}/admin/state`, { headers: admin(gw) })).json();
    const sellerBefore = BigInt(before.ledger.balances[ANVIL.seller.toLowerCase()] ?? "0");

    const first = await pay(base, payload);
    expect(first.status).toBe(502);
    expect(first.body).toMatchObject({ error: "LOCK_RELEASE_FAILED" });
    const failedState = await (await fetch(`${base}/admin/state`, { headers: admin(gw) })).json();
    expect(failedState.locks[0].state).toBe("release_failed");
    expect(failedState.spend.agents[ANVIL.agent.toLowerCase()].spentLastHourAtomic).toBe(2000);
    expect(failedState.ledger.balances[ANVIL.seller.toLowerCase()] ?? "0").toBe(sellerBefore.toString());
    if (!("authorization" in payload.payload)) throw new Error("exact payload expected");
    expect(gw.nonces.has(ANVIL.agent, payload.payload.authorization.nonce)).toBe(true);

    const second = await pay(base, payload);
    expect(second.status).toBe(200);
    expect(second.body.settlement.amount).toBe("2000");
    const finalState = await (await fetch(`${base}/admin/state`, { headers: admin(gw) })).json();
    expect(finalState.locks.filter((lock: any) => lock.state === "settled")).toHaveLength(1);
    expect(finalState.locks.filter((lock: any) => lock.state === "released")).toHaveLength(1);
    expect(finalState.ledger.balances[ANVIL.seller.toLowerCase()]).toBe((sellerBefore + 2000n).toString());
    // The successful retry consumes the nonce again for its new settlement;
    // a replay must still be rejected after that settlement.
    expect(gw.nonces.has(ANVIL.agent, payload.payload.authorization.nonce)).toBe(true);
  });
});
