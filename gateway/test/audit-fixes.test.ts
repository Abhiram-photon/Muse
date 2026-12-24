import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Interface, Wallet, keccak256, toUtf8Bytes } from "ethers";
import { createGateway, type Gateway } from "../src/app.js";
import { loadConfig, ANVIL, type GatewayConfig } from "../src/config.js";
import {
  decodePaymentRequired, encodeHeader, signExact, signOpenEscrow,
  signVoucher, type PaymentPayload, type PaymentRequired,
} from "../src/x402.js";
import { ChainLedger, LocalLedger, VAULT_ABI } from "../src/ledger.js";
import { SessionKeyStore } from "../src/controls.js";
import { Metrics } from "../src/metrics.js";
import { openapiSpec } from "../src/openapi.js";
import type { GraphChecker } from "../src/guardrail.js";
import { devWallet } from "../src/simulators.js";

const allowGraph: GraphChecker = async () => ({
  allowed: true, reasons: [], agentTrust: 0.9, sellerTrust: 0.9,
  sybilFlag: false, velocityAnomaly: false, contradictions: 0, riskDistance: null,
});
const ZERO = "0x0000000000000000000000000000000000000000";

interface Running { base: string; gw: Gateway; server: Server }
let running: Running | null = null;
async function start(overrides: Partial<GatewayConfig> = {},
                     deps: { ledger?: LocalLedger; fetchFn?: typeof fetch } = {},
): Promise<Running> {
  const cfg = loadConfig({}, { quiet: true, graphEngineUrl: "http://127.0.0.1:9",
                               hitlSweepMs: 50, ...overrides });
  const gw = createGateway({ cfg, graphChecker: allowGraph, ...deps });
  const server = createServer(gw.app);
  gw.attachTelemetry(server);
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const addr = server.address() as { port: number };
  running = { base: `http://127.0.0.1:${addr.port}`, gw, server };
  return running;
}
afterEach(async () => {
  vi.useRealTimers();
  if (running) {
    running.gw.close();
    await new Promise<void>(r => running!.server.close(() => r()));
  }
  running = null;
});
const admin = (gw: Gateway) => ({ "x-admin-token": gw.cfg.adminToken,
                                   "content-type": "application/json" });
async function quote(base: string): Promise<PaymentRequired> {
  const res = await fetch(`${base}/api/market-alpha`, { headers: { Prefer: "x402" } });
  expect(res.status).toBe(402);
  return decodePaymentRequired(res.headers.get("payment-required")!);
}

describe("config: deployments fallback + numeric validation (G1/G16)", () => {
  it("zero env addresses fall back to DEPLOYMENTS_PATH JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "aegis-deploy-"));
    const path = join(dir, "local.json");
    const usdc = Wallet.createRandom().address;
    const vault = Wallet.createRandom().address;
    writeFileSync(path, JSON.stringify(
      { chainId: 31337, mockUsdc: usdc, allowanceVault: vault }));
    const cfg = loadConfig({
      SETTLEMENT_MODE: "chain", MOCK_USDC_ADDRESS: ZERO,
      ALLOWANCE_VAULT_ADDRESS: ZERO, DEPLOYMENTS_PATH: path,
    }, { quiet: true });
    expect(cfg.mockUsdcAddress).toBe(usdc);
    expect(cfg.allowanceVaultAddress).toBe(vault);
    // Non-zero env wins over the deployments file.
    const envUsdc = Wallet.createRandom().address;
    const cfg2 = loadConfig({
      MOCK_USDC_ADDRESS: envUsdc, DEPLOYMENTS_PATH: path,
    }, { quiet: true });
    expect(cfg2.mockUsdcAddress).toBe(envUsdc);
    expect(cfg2.allowanceVaultAddress).toBe(vault);
  });
  it("chain mode fails startup on still-zero addresses; bad deployments path errors", () => {
    expect(() => loadConfig({ SETTLEMENT_MODE: "chain" },
      { quiet: true, mockUsdcAddress: ZERO })).toThrow(/zero contract/);
    expect(() => loadConfig({
      MOCK_USDC_ADDRESS: ZERO, DEPLOYMENTS_PATH: "/nonexistent/local.json",
    }, { quiet: true })).toThrow(/DEPLOYMENTS_PATH/);
  });
  it("integer/range validation for chainId/port/velocity/timeouts", () => {
    for (const env of [
      { CHAIN_ID: "1.5" }, { CHAIN_ID: "0" }, { GATEWAY_PORT: "70000" },
      { GATEWAY_PORT: "40.5" }, { VELOCITY_LIMIT_PER_MIN: "-1" },
      { VELOCITY_LIMIT_PER_MIN: "2.5" }, { GRAPH_TIMEOUT_MS: "0" },
      { PAYMENT_LOCK_TTL_MS: "1.5" }, { HITL_MIN_AGENT_TRUST: "2" },
    ]) {
      expect(() => loadConfig(env, { quiet: true }), JSON.stringify(env))
        .toThrow(/Invalid number/);
    }
  });
});

describe("chain ledger with mocked RPC (G6/G16)", () => {
  const cfg = loadConfig({ SETTLEMENT_MODE: "chain" }, { quiet: true });
  const vaultIface = new Interface(VAULT_ABI);
  const topic = (sig: string) => keccak256(toUtf8Bytes(sig));
  const idTopic = (id: bigint) => "0x" + id.toString(16).padStart(64, "0");

  function mockRpc(handler: (method: string, params: any[]) => unknown) {
    const calls: { method: string; params: any[] }[] = [];
    const fetchFn = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      calls.push({ method: body.method, params: body.params });
      const result = handler(body.method, body.params);
      const payload = result instanceof Error
        ? { jsonrpc: "2.0", id: body.id,
            error: { message: result.message,
                     data: (result as Error & { data?: string }).data } }
        : { jsonrpc: "2.0", id: body.id, result };
      return new Response(JSON.stringify(payload),
        { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    return { fetchFn, calls };
  }

  it("openEscrow encodes, preflights, and reads the id from the vault's own log", async () => {
    const { fetchFn, calls } = mockRpc((method) => {
      if (method === "eth_call") return "0x";
      if (method === "eth_sendTransaction") return "0x" + "ab".repeat(32);
      if (method === "eth_getTransactionReceipt") return {
        status: "0x1",
        logs: [
          // Lookalike log from another contract must be ignored.
          { address: ANVIL.attacker,
            topics: [topic("EscrowOpened(uint256,address,address,uint256,uint256)"),
                     idTopic(999n)] },
          { address: cfg.allowanceVaultAddress,
            topics: [topic("EscrowOpened(uint256,address,address,uint256,uint256)"),
                     idTopic(7n)] },
        ] };
      throw new Error(method);
    });
    const ledger = new ChainLedger(cfg, fetchFn);
    const id = await ledger.openEscrow(ANVIL.agent, ANVIL.seller, 2000n,
                                       BigInt(Math.floor(Date.now() / 1000) + 3600));
    expect(id).toBe("7");
    // Preflight eth_call precedes the send, from the operator.
    expect(calls.map(c => c.method)).toEqual(
      ["eth_call", "eth_sendTransaction", "eth_getTransactionReceipt"]);
    expect(calls[0].params[0].from).toBe(cfg.operatorAddress);
    const decoded = vaultIface.decodeFunctionData("openEscrow", calls[1].params[0].data);
    expect(decoded[0]).toBe(ANVIL.agent);
    expect(decoded[2]).toBe(2000n);
  });

  it("preflight custom errors surface as stable reason codes", async () => {
    const errData = vaultIface.encodeErrorResult("AgentNotConfigured", [ANVIL.agent]);
    const { fetchFn } = mockRpc((method) => {
      if (method === "eth_call") {
        const e = new Error("execution reverted") as Error & { data?: string };
        e.data = errData;
        return e;
      }
      throw new Error("must not send after preflight revert");
    });
    const ledger = new ChainLedger(cfg, fetchFn);
    await expect(ledger.freezeAgent(ANVIL.agent))
      .rejects.toThrow(/AGENT_NOT_CONFIGURED/);
  });

  it("getEscrow distinguishes RPC failure from not-found; parses state", async () => {
    const zero = vaultIface.encodeFunctionResult("escrowState",
      [ZERO, ZERO, 0n, 0n, 0n, 0n, false]);
    const found = vaultIface.encodeFunctionResult("escrowState",
      [ANVIL.agent, ANVIL.seller, 4000n, 1000n, 1n, 9999999999n, false]);
    let mode: "zero" | "found" | "error" = "zero";
    const { fetchFn } = mockRpc(() => mode === "error"
      ? new Error("connection refused") : mode === "zero" ? zero : found);
    const ledger = new ChainLedger(cfg, fetchFn);
    expect(await ledger.getEscrow("5")).toBeNull();
    mode = "found";
    const esc = await ledger.getEscrow("5");
    expect(esc?.maxAmount).toBe(4000n);
    expect(esc?.settledAmount).toBe(1000n);
    mode = "error";
    await expect(ledger.getEscrow("5")).rejects.toThrow(/ESCROW_RPC_ERROR/);
  });

  it("reservePayment encodes reserveExact and parses ReservationCreated", async () => {
    const { fetchFn, calls } = mockRpc((method) => {
      if (method === "eth_call") return "0x";
      if (method === "eth_sendTransaction") return "0x" + "cd".repeat(32);
      return { status: "0x1", logs: [{ address: cfg.allowanceVaultAddress,
        topics: [topic("ReservationCreated(uint256,address,address,uint256,uint256,bool,bytes32,uint256)"),
                 idTopic(42n)] }] };
    });
    const ledger = new ChainLedger(cfg, fetchFn);
    const res = await ledger.reservePayment({
      scheme: "exact", agent: ANVIL.agent, seller: ANVIL.seller,
      amountAtomic: 2000n, ttlMs: 60_000, paymentRef: "0x" + "11".repeat(32),
      hold: false, signature: "0x" + "22".repeat(65),
      authorization: { from: ANVIL.agent, to: ANVIL.seller, value: "2000",
        validAfter: "0", validBefore: "9999999999",
        nonce: "0x" + "33".repeat(32) },
    });
    expect(res.lockId).toBe("42");
    const send = calls.find(c => c.method === "eth_sendTransaction")!;
    const decoded = vaultIface.decodeFunctionData("reserveExact", send.params[0].data);
    expect(decoded[2]).toBe(2000n);
    expect(decoded[7]).toBe(60n); // ttlSeconds
  });
});

describe("local ledger escrow/reservation rechecks (G3)", () => {
  const voucher = (escrowId: string, over: Record<string, string> = {}) => ({
    agent: ANVIL.agent, seller: ANVIL.seller, escrowId, sequence: "1",
    cumulativeAmount: "1000",
    validBefore: String(Math.floor(Date.now() / 1000) + 3600), ...over });
  let refSeq = 0;
  const reserve = (ledger: LocalLedger, v: ReturnType<typeof voucher>,
                   amount = 1000n) => ledger.reservePayment({
    scheme: "upto", agent: v.agent, seller: v.seller, amountAtomic: amount,
    ttlMs: 600_000,
    paymentRef: "0x" + (++refSeq).toString(16).padStart(64, "0"), hold: false,
    voucher: v, signature: "0x" + "55".repeat(65) });

  it("closeEscrow rejects while a reservation is active/held", async () => {
    const ledger = new LocalLedger();
    const id = await ledger.openEscrow(ANVIL.agent, ANVIL.seller, 4000n,
      BigInt(Math.floor(Date.now() / 1000) + 3600));
    const r = await reserve(ledger, voucher(id));
    await expect(ledger.closeEscrow(id)).rejects.toThrow(/ESCROW_RESERVATION_PENDING/);
    await ledger.releaseReservation(r.lockId);
    await expect(ledger.closeEscrow(id)).resolves.toMatchObject({ settledAmount: 0n });
  });

  it("does not mint funds for an unconfigured agent", async () => {
    const ledger = new LocalLedger();
    const unknown = Wallet.createRandom().address;
    await expect(ledger.openEscrow(unknown, ANVIL.seller, 1000n,
      BigInt(Math.floor(Date.now() / 1000) + 3600)))
      .rejects.toThrow(/AGENT_NOT_CONFIGURED/);
    await expect(ledger.reservePayment({
      scheme: "exact", agent: unknown, seller: ANVIL.seller, amountAtomic: 1000n,
      ttlMs: 600_000, paymentRef: "0x" + "77".repeat(32), hold: false,
      signature: "0x" + "55".repeat(65),
      authorization: { from: unknown, to: ANVIL.seller, value: "1000",
        validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 3600),
        nonce: "0x" + "88".repeat(32) },
    })).rejects.toThrow(/AGENT_NOT_CONFIGURED/);
    const snapshot = await ledger.snapshot() as { balances: Record<string, string> };
    expect(snapshot.balances[unknown.toLowerCase()]).toBeUndefined();
  });

  it("rejects expired vouchers at reserve and settlement", async () => {
    vi.useFakeTimers();
    const start = new Date("2027-01-01T00:00:00Z");
    vi.setSystemTime(start);
    const nowSec = Math.floor(start.getTime() / 1000);
    const ledger = new LocalLedger();
    const id = await ledger.openEscrow(ANVIL.agent, ANVIL.seller, 4000n,
      BigInt(nowSec + 3600));
    await expect(reserve(ledger, voucher(id, { validBefore: String(nowSec - 1) })))
      .rejects.toThrow(/VOUCHER_EXPIRED/);

    const locked = await reserve(ledger, voucher(id, { validBefore: String(nowSec + 2) }));
    vi.setSystemTime(new Date((nowSec + 3) * 1000));
    await expect(ledger.settleReservation(locked.lockId)).rejects.toThrow(/VOUCHER_EXPIRED/);
    await ledger.releaseReservation(locked.lockId);
  });

  it("rejects expired exact authorizations at reserve and settlement", async () => {
    vi.useFakeTimers();
    const start = new Date("2027-01-01T00:00:00Z");
    vi.setSystemTime(start);
    const nowSec = Math.floor(start.getTime() / 1000);
    const ledger = new LocalLedger();
    const input = (validBefore: string, nonce: string) => ({
      scheme: "exact" as const, agent: ANVIL.agent, seller: ANVIL.seller,
      amountAtomic: 1000n, ttlMs: 600_000,
      paymentRef: "0x" + nonce, hold: false,
      signature: "0x" + "55".repeat(65),
      authorization: { from: ANVIL.agent, to: ANVIL.seller, value: "1000",
        validAfter: "0", validBefore, nonce: "0x" + nonce },
    });
    await expect(ledger.reservePayment(input(String(nowSec - 1), "88".repeat(32))))
      .rejects.toThrow(/AUTHORIZATION_EXPIRED/);
    const locked = await ledger.reservePayment(input(String(nowSec + 2), "89".repeat(32)));
    vi.setSystemTime(new Date((nowSec + 3) * 1000));
    await expect(ledger.settleReservation(locked.lockId)).rejects.toThrow(/AUTHORIZATION_EXPIRED/);
    await ledger.releaseReservation(locked.lockId);
  });

  it("reserve upto rechecks seller/cumulative/expiry; settle rechecks escrow expiry", async () => {
    const ledger = new LocalLedger();
    const id = await ledger.openEscrow(ANVIL.agent, ANVIL.seller, 4000n,
      BigInt(Math.floor(Date.now() / 1000) + 3600));
    await expect(reserve(ledger, voucher(id, { seller: ANVIL.attacker })))
      .rejects.toThrow(/ESCROW_MISMATCH/);
    await expect(reserve(ledger, voucher(id, { cumulativeAmount: "5000" }), 5000n))
      .rejects.toThrow(/OVER_CLAIM/);

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-01T00:00:00Z"));
    const short = await ledger.openEscrow(ANVIL.agent, ANVIL.seller, 4000n,
      BigInt(Math.floor(Date.now() / 1000) + 10));
    const r = await reserve(ledger, voucher(short, {
      validBefore: String(Math.floor(Date.now() / 1000) + 10) }));
    vi.setSystemTime(new Date("2027-01-01T00:00:11Z")); // escrow expired, lock not
    await expect(ledger.settleReservation(r.lockId)).rejects.toThrow(/ESCROW_EXPIRED/);
    await expect(reserve(ledger, voucher(short, { sequence: "2" })))
      .rejects.toThrow(/ESCROW_EXPIRED|ESCROW_RESERVATION_PENDING/);
  });
});

describe("HITL + idempotency (G7/G13/G14)", () => {
  it("held /verify is not replayed from the idempotency store after approval", async () => {
    const { base, gw } = await start({ hitlAmountThresholdAtomic: 1000 });
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const body = JSON.stringify({ paymentPayload: payload,
                                  paymentRequirements: required.accepts[0] });
    const headers = { "content-type": "application/json",
                      "Idempotency-Key": "hitl-verify-1" };
    const v1 = await fetch(`${base}/verify`, { method: "POST", headers, body });
    const b1 = await v1.json() as any;
    expect(b1.extra.hitlPending).toBe(true);
    const approve = await fetch(
      `${base}/admin/approvals/${b1.extra.approvalId}/approve`,
      { method: "POST", headers: admin(gw), body: "{}" });
    expect((await approve.json()).status).toBe("approved");
    const v2 = await fetch(`${base}/verify`, { method: "POST", headers, body });
    expect(v2.headers.get("idempotent-replay")).toBeNull();
    const b2 = await v2.json() as any;
    expect(b2.isValid).toBe(false); // settled lock, not the stale held result
  });

  it("malformed Idempotency-Key is 400, extensions pass through", async () => {
    const { base, gw } = await start();
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const bad = await fetch(`${base}/api/market-alpha`, { headers: {
      "PAYMENT-SIGNATURE": encodeHeader(payload),
      "Idempotency-Key": "bad key with spaces!" } });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe("INVALID_IDEMPOTENCY_KEY");
    const withExt: PaymentPayload = { ...payload,
      extensions: { "eip2612-gas-sponsoring": { info: {} } } };
    const ok = await fetch(`${base}/api/market-alpha`, { headers: {
      "PAYMENT-SIGNATURE": encodeHeader(withExt),
      "Idempotency-Key": "good-key-1" } });
    expect(ok.status).toBe(200);
  });

  it("plain lock TTL is capped by maxTimeoutSeconds", async () => {
    const { base, gw } = await start();
    const required = await quote(base);
    const shortReq = { ...required.accepts[0], maxTimeoutSeconds: 5 };
    const payload = await signExact(devWallet(1), gw.cfg, required,
                                    { acceptedOverride: shortReq });
    const before = Date.now();
    const v = await (await fetch(`${base}/verify`, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paymentPayload: payload,
                             paymentRequirements: shortReq }) })).json() as any;
    expect(v.isValid).toBe(true);
    expect(Date.parse(v.extra.lockExpiresAt)).toBeLessThanOrEqual(before + 5_500);
  });
});

describe("HITL approve cap + MCP fixed price (G14/G2)", () => {
  it("approve extension is capped at authorization validBefore minus margin", async () => {
    const { base, gw } = await start({ hitlAmountThresholdAtomic: 1000 });
    const required = await quote(base);
    const validBefore = Math.floor(Date.now() / 1000) + 45;
    const payload = await signExact(devWallet(1), gw.cfg, required,
                                    { validBefore });
    const v = await (await fetch(`${base}/verify`, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paymentPayload: payload,
                             paymentRequirements: required.accepts[0] }) }))
      .json() as any;
    expect(v.extra.hitlPending).toBe(true);
    await fetch(`${base}/admin/approvals/${v.extra.approvalId}/approve`,
      { method: "POST", headers: admin(gw), body: "{}" });
    const state = await (await fetch(`${base}/admin/state`,
      { headers: admin(gw) })).json() as any;
    const lock = state.locks.find((l: any) => l.lockId === v.extra.lockId);
    expect(lock.state).toBe("settled");
    expect(Date.parse(lock.expiresAt)).toBeLessThanOrEqual((validBefore - 5) * 1000);
  });

  it("MCP tools/call rejects a partial upto delta for a fixed-price tool", async () => {
    const { base, gw } = await start();
    const agent = devWallet(1);
    const required = await quote(base);
    const openReq = await signOpenEscrow(agent, gw.cfg, {
      seller: ANVIL.seller, maxAmount: "2000",
      validBefore: String(Math.floor(Date.now() / 1000) + 3600) });
    const opened = await fetch(`${base}/escrows`, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(openReq) });
    const { escrowId } = await opened.json() as any;
    const half = await signVoucher(agent, gw.cfg, required,
      { escrowId, sequence: "1", cumulativeAmount: "1000" });
    const res = await (await fetch(`${base}/mcp`, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "market_alpha", arguments: {},
                  _meta: { paymentSignature: encodeHeader(half) } } }) }))
      .json() as any;
    expect(res.result.isError).toBe(true);
    expect(res.result.structuredContent.reasons).toContain("AMOUNT_MISMATCH");
  });
});

describe("session-key issuance guards (G8)", () => {
  it("empty scope needs unrestricted:true; collisions and duplicates rejected", async () => {
    const { base, gw } = await start();
    const issue = (body: Record<string, unknown>) =>
      fetch(`${base}/admin/session-keys`, { method: "POST", headers: admin(gw),
        body: JSON.stringify({ agent: ANVIL.agent, maxCalls: 5,
                               maxSpendAtomic: "100000", ttlSeconds: 3600,
                               ...body }) });
    expect((await issue({})).status).toBe(400); // empty scope, no flag
    const unrestricted = await issue({ unrestricted: true });
    expect(unrestricted.status).toBe(201);
    expect((await issue({ sessionKey: ANVIL.agent,
      allowedTools: ["market_alpha"] })).status).toBe(400);
    expect((await issue({ sessionKey: gw.cfg.operatorAddress,
      allowedTools: ["market_alpha"] })).status).toBe(400);
    const key = Wallet.createRandom().address;
    const first = await issue({ sessionKey: key, allowedTools: ["market_alpha"] });
    expect(first.status).toBe(201);
    const dup = await issue({ sessionKey: key, allowedTools: ["market_alpha"] });
    expect(dup.status).toBe(409);
    const firstBody = await first.json() as any;
    await fetch(`${base}/admin/session-keys/${firstBody.sessionId}/revoke`,
      { method: "POST", headers: admin(gw), body: "{}" });
    expect((await issue({ sessionKey: key,
      allowedTools: ["market_alpha"] })).status).toBe(201);
  });

  it("implicit detection ignores revoked and prefers the active record", () => {
    const store = new SessionKeyStore();
    const key = Wallet.createRandom().address;
    const mk = () => store.create({ agent: ANVIL.agent, sessionKey: key,
      allowedSellers: [], allowedTools: [], maxCalls: 5,
      maxSpendAtomic: 1000n, expiresAt: Date.now() + 60_000,
      onChainId: null, registrationTx: null });
    const a = mk();
    store.revoke(a.id);
    expect(store.findBySessionKey(key)).toBeNull();
    const b = mk();
    expect(store.findBySessionKey(key)?.id).toBe(b.id);
  });
});

describe("escrow nonce + freeze partials (G12/G15)", () => {
  it("frozen check does not burn the escrow nonce; definitive failure releases it", async () => {
    const { base, gw } = await start();
    const agent = devWallet(1);
    const openReq = await signOpenEscrow(agent, gw.cfg, {
      seller: ANVIL.seller, maxAmount: "2000",
      validBefore: String(Math.floor(Date.now() / 1000) + 3600) });
    await fetch(`${base}/admin/freeze`, { method: "POST", headers: admin(gw),
      body: JSON.stringify({ agent: ANVIL.agent }) });
    const frozen = await fetch(`${base}/escrows`, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(openReq) });
    expect(frozen.status).toBe(403);
    await fetch(`${base}/admin/unfreeze`, { method: "POST", headers: admin(gw),
      body: JSON.stringify({ agent: ANVIL.agent }) });
    const opened = await fetch(`${base}/escrows`, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(openReq) });
    expect(opened.status).toBe(201); // same nonce still usable

    // Definitive local failure (insufficient balance) releases the nonce:
    // retrying the same signed request fails the same way, not 409.
    const bigReq = await signOpenEscrow(agent, gw.cfg, {
      seller: ANVIL.seller, maxAmount: "999999999999",
      validBefore: String(Math.floor(Date.now() / 1000) + 3600) });
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${base}/escrows`, { method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(bigReq) });
      expect(r.status).toBe(502);
    }
  });

  it("ambiguous chain escrow failure does not release the nonce", async () => {
    class AmbiguousLedger extends LocalLedger {
      override async openEscrow(): Promise<string> {
        throw new Error("RPC eth_sendTransaction: socket hang up");
      }
    }
    const { base, gw } = await start({ settlementMode: "chain" },
                                     { ledger: new AmbiguousLedger() });
    const openReq = await signOpenEscrow(devWallet(1), gw.cfg, {
      seller: ANVIL.seller, maxAmount: "2000",
      validBefore: String(Math.floor(Date.now() / 1000) + 3600) });
    const first = await fetch(`${base}/escrows`, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(openReq) });
    expect(first.status).toBe(502);
    const retry = await fetch(`${base}/escrows`, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(openReq) });
    expect(retry.status).toBe(409); // nonce kept: escrow may exist on-chain
  });

  it("freeze reports partial state; unconfigured chain agent skips gracefully", async () => {
    class FailingFreeze extends LocalLedger {
      override async freezeAgent(): Promise<string> {
        throw new Error("RPC down");
      }
    }
    const graphOk = (async () => new Response("{}", { status: 200 })) as typeof fetch;
    const a = await start({ settlementMode: "chain" },
                          { ledger: new FailingFreeze(), fetchFn: graphOk });
    const partial = await fetch(`${a.base}/admin/freeze`, { method: "POST",
      headers: admin(a.gw), body: JSON.stringify({ agent: ANVIL.agent }) });
    expect(partial.status).toBe(502);
    expect(await partial.json()).toMatchObject({
      localApplied: true, graphApplied: true, chainApplied: false });
    a.gw.close();
    await new Promise<void>(r => a.server.close(() => r()));
    running = null;

    class Unconfigured extends LocalLedger {
      override async isAgentConfigured(): Promise<boolean> { return false; }
    }
    const b = await start({ settlementMode: "chain" },
                          { ledger: new Unconfigured(), fetchFn: graphOk });
    const skipped = await fetch(`${b.base}/admin/freeze`, { method: "POST",
      headers: admin(b.gw), body: JSON.stringify({ agent: ANVIL.agent }) });
    expect(skipped.status).toBe(200);
    expect(await skipped.json()).toMatchObject({
      localApplied: true, chainApplied: false,
      chainSkipped: "AGENT_NOT_CONFIGURED" });
  });

  it("price-spike set-state is idempotent, invalid state 400s", async () => {
    const { base, gw } = await start();
    const set = (q: string) => fetch(`${base}/api/chaos/price-spike?state=${q}`,
                                      { headers: admin(gw) });
    expect((await (await set("on")).json()).priceSpike).toBe(true);
    expect((await (await set("on")).json()).priceSpike).toBe(true);
    expect((await (await set("off")).json()).priceSpike).toBe(false);
    expect((await set("bogus")).status).toBe(400);
  });
});

describe("metrics + openapi parity (G11/G16)", () => {
  it("reason label allowlist collapses free-form values", () => {
    const m = new Metrics();
    m.inc("x_total", { reason: "AGENT_FROZEN" });
    m.inc("x_total", { reason: "agent_frozen" });
    m.inc("x_total", { reason: "free form error!! with spaces" });
    expect(m.get("x_total", { reason: "AGENT_FROZEN" })).toBe(2);
    expect(m.get("x_total", { reason: "OTHER" })).toBe(1);
  });

  it("docs/gateway-openapi.json matches the served spec and covers error responses", () => {
    const exported = JSON.parse(readFileSync(
      join(process.cwd(), "../docs/gateway-openapi.json"), "utf8"));
    expect(exported).toEqual(JSON.parse(JSON.stringify(openapiSpec)));
    const paths = (openapiSpec as any).paths;
    const has = (p: string, m: string, codes: string[]) => {
      for (const c of codes)
        expect(paths[p][m].responses[c], `${m} ${p} ${c}`).toBeTruthy();
    };
    has("/escrows", "post", ["400", "403", "502", "429"]);
    expect(paths["/escrows"].post.parameters[0].name).toBe("x-admin-token");
    has("/admin/freeze", "post", ["400", "500", "502", "429"]);
    has("/admin/unfreeze", "post", ["400", "500", "502", "429"]);
    has("/admin/settle-batch", "post", ["400", "500", "502", "429"]);
    has("/admin/session-keys/{id}", "get", ["401"]);
    has("/admin/session-keys/{id}", "delete", ["401"]);
    has("/admin/approvals/{id}", "get", ["401"]);
    has("/verify", "post", ["400", "429"]);
    has("/settle", "post", ["400", "429"]);
    has("/api/market-alpha", "get", ["400", "429"]);
    has("/mcp", "post", ["400", "429"]);
    has("/chaos/normal", "post", ["500", "429"]);
  });
});
