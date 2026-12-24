import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { Wallet } from "ethers";
import { createGateway, type Gateway } from "../src/app.js";
import { loadConfig, ANVIL, type GatewayConfig } from "../src/config.js";
import {
  decodePaymentRequired, encodeHeader, paymentFingerprint, signExact,
  signSessionProof, type PaymentPayload, type PaymentRequired,
} from "../src/x402.js";
import type { GraphChecker } from "../src/guardrail.js";
import { devWallet } from "../src/simulators.js";

const allowGraph: GraphChecker = async () => ({
  allowed: true, reasons: [], agentTrust: 0.9, sellerTrust: 0.9,
  sybilFlag: false, velocityAnomaly: false, contradictions: 0, riskDistance: null,
});
const lowTrustGraph: GraphChecker = async () => ({
  allowed: true, reasons: [], agentTrust: 0.1, sellerTrust: 0.9,
  sybilFlag: false, velocityAnomaly: false, contradictions: 0, riskDistance: null,
});

interface Running { base: string; gw: Gateway; server: Server }
let running: Running | null = null;
async function start(overrides: Partial<GatewayConfig> = {},
                     graphChecker: GraphChecker = allowGraph): Promise<Running> {
  const cfg = loadConfig({}, { quiet: true, graphEngineUrl: "http://127.0.0.1:9",
                               hitlSweepMs: 50, ...overrides });
  const gw = createGateway({ cfg, graphChecker });
  const server = createServer(gw.app);
  gw.attachTelemetry(server);
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const addr = server.address() as { port: number };
  running = { base: `http://127.0.0.1:${addr.port}`, gw, server };
  return running;
}
afterEach(async () => {
  if (running) {
    running.gw.close();
    await new Promise<void>(r => running!.server.close(() => r()));
  }
  running = null;
});
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const admin = (gw: Gateway) => ({ "x-admin-token": gw.cfg.adminToken,
                                   "content-type": "application/json" });

async function quote(base: string, path = "/api/market-alpha"): Promise<PaymentRequired> {
  const res = await fetch(`${base}${path}`, { headers: { Prefer: "x402" } });
  expect(res.status).toBe(402);
  return decodePaymentRequired(res.headers.get("payment-required")!);
}
async function pay(base: string, payload: PaymentPayload, path = "/api/market-alpha",
                   headers: Record<string, string> = {}) {
  const res = await fetch(`${base}${path}`,
    { headers: { "PAYMENT-SIGNATURE": encodeHeader(payload), ...headers } });
  return { status: res.status, body: await res.json().catch(() => ({})) as any,
           headers: res.headers };
}
async function facilitator(base: string, kind: "verify" | "settle",
                           payload: PaymentPayload, required: PaymentRequired,
                           extra: Record<string, unknown> = {},
                           headers: Record<string, string> = {}) {
  const res = await fetch(`${base}/${kind}`, { method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ paymentPayload: payload,
                           paymentRequirements: required.accepts[0], ...extra }) });
  return { status: res.status, body: await res.json().catch(() => ({})) as any,
           headers: res.headers };
}
async function sellerBalance(base: string, gw: Gateway): Promise<bigint> {
  const state = await (await fetch(`${base}/admin/state`, { headers: admin(gw) })).json();
  return BigInt(state.ledger.balances[ANVIL.seller.toLowerCase()] ?? "0");
}

async function issueSession(base: string, gw: Gateway,
                            overrides: Record<string, unknown> = {}) {
  const wallet = Wallet.createRandom();
  const res = await fetch(`${base}/admin/session-keys`, { method: "POST",
    headers: admin(gw),
    body: JSON.stringify({ agent: ANVIL.agent, sessionKey: wallet.address,
      allowedSellers: [ANVIL.seller], allowedTools: ["market_alpha"],
      maxCalls: 10, maxSpendAtomic: "100000", ttlSeconds: 3600, ...overrides }) });
  expect(res.status).toBe(201);
  const body = await res.json() as any;
  return { wallet, sessionId: body.sessionId as string, body };
}
async function sessionHeaders(gw: Gateway, sessionId: string, wallet: Wallet,
                              payload: PaymentPayload, required: PaymentRequired,
                              tool = "market_alpha") {
  const validBefore = Math.floor(Date.now() / 1000) + 300;
  const signature = await signSessionProof(wallet, gw.cfg, {
    agent: ANVIL.agent, sessionId, seller: required.accepts[0].payTo,
    amountAtomic: BigInt(required.accepts[0].amount), tool,
    fingerprint: paymentFingerprint(payload, required.accepts[0]), validBefore });
  return { "x-session-id": sessionId, "x-session-signature": signature,
           "x-session-valid-before": String(validBefore) };
}

describe("upgrade 1: atomic verify->settle fund-locking", () => {
  it("/verify creates a lock, /settle consumes it exactly once", async () => {
    const { base, gw } = await start();
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const before = await sellerBalance(base, gw);
    const v = await facilitator(base, "verify", payload, required);
    expect(v.body.isValid).toBe(true);
    expect(v.body.extra.lockId).toBeTruthy();
    expect(v.body.extra.hitlPending).toBe(false);
    // Funds are locked, not yet paid.
    expect(await sellerBalance(base, gw)).toBe(before);
    const state = await (await fetch(`${base}/admin/state`, { headers: admin(gw) })).json();
    expect(state.locks).toHaveLength(1);
    expect(state.locks[0].state).toBe("active");

    const s = await facilitator(base, "settle", payload, required);
    expect(s.body).toMatchObject({ success: true, amount: "2000" });
    expect(s.body.extensions.lockId).toBe(v.body.extra.lockId);
    expect(await sellerBalance(base, gw)).toBe(before + 2000n);

    const again = await facilitator(base, "settle", payload, required);
    expect(again.body.success).toBe(false);
    expect(again.body.errorReason).toBe("NONCE_REPLAY"); // double-settle
    const v2 = await facilitator(base, "verify", payload, required);
    expect(v2.body.isValid).toBe(false);
    expect(await sellerBalance(base, gw)).toBe(before + 2000n);
  });

  it("concurrent verify race shares one lock; concurrent settle pays once", async () => {
    const { base, gw } = await start();
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const before = await sellerBalance(base, gw);
    const verifies = await Promise.all(Array.from({ length: 10 },
      () => facilitator(base, "verify", payload, required)));
    expect(verifies.every(v => v.body.isValid)).toBe(true);
    expect(new Set(verifies.map(v => v.body.extra.lockId)).size).toBe(1);

    const settles = await Promise.all(Array.from({ length: 10 },
      () => facilitator(base, "settle", payload, required)));
    expect(settles.filter(s => s.body.success)).toHaveLength(1);
    expect(await sellerBalance(base, gw)).toBe(before + 2000n);
  });

  it("expired lock cannot settle; re-verify creates a fresh lock", async () => {
    const { base, gw } = await start({ paymentLockTtlMs: 300 });
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const v = await facilitator(base, "verify", payload, required);
    expect(v.body.isValid).toBe(true);
    await sleep(500);
    const s = await facilitator(base, "settle", payload, required);
    expect(s.body.success).toBe(false);
    expect(s.body.errorReason).toBe("LOCK_EXPIRED");
    const v2 = await facilitator(base, "verify", payload, required);
    expect(v2.body.isValid).toBe(true);
    expect(v2.body.extra.lockId).not.toBe(v.body.extra.lockId);
    const s2 = await facilitator(base, "settle", payload, required);
    expect(s2.body.success).toBe(true);
  });

  it("concurrent paid requests cannot over-commit the hourly cap via locks", async () => {
    const { base, gw } = await start({ hourlyCapAtomic: 6000,
      dailyCapAtomic: 1_000_000, velocityLimitPerMin: 1000 });
    const required = await quote(base);
    const payloads = await Promise.all(Array.from({ length: 10 },
      () => signExact(devWallet(1), gw.cfg, required)));
    const results = await Promise.all(payloads.map(p => pay(base, p)));
    expect(results.filter(r => r.status === 200)).toHaveLength(3);
    expect(results.filter(r => r.status === 403)).toHaveLength(7);
  });
});

describe("upgrade 1: idempotency", () => {
  it("paid API replay returns stored response without re-charging; mismatch 409s", async () => {
    const { base, gw } = await start();
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const before = await sellerBalance(base, gw);
    const key = { "Idempotency-Key": "order-123" };
    const first = await pay(base, payload, "/api/market-alpha", key);
    expect(first.status).toBe(200);
    const replay = await pay(base, payload, "/api/market-alpha", key);
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replay")).toBe("true");
    expect(replay.body.settlement.transaction).toBe(first.body.settlement.transaction);
    expect(await sellerBalance(base, gw)).toBe(before + 2000n);

    const different = await signExact(devWallet(1), gw.cfg, required);
    const conflict = await pay(base, different, "/api/market-alpha", key);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error).toBe("IDEMPOTENCY_KEY_CONFLICT");
    expect(await sellerBalance(base, gw)).toBe(before + 2000n);
  });

  it("concurrent same-key requests dedupe to one execution", async () => {
    const { base, gw } = await start();
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const before = await sellerBalance(base, gw);
    const results = await Promise.all(Array.from({ length: 10 },
      () => pay(base, payload, "/api/market-alpha", { "Idempotency-Key": "race-1" })));
    expect(results.every(r => r.status === 200)).toBe(true);
    expect(new Set(results.map(r => r.body.settlement.transaction)).size).toBe(1);
    expect(await sellerBalance(base, gw)).toBe(before + 2000n);
  });

  it("/verify and /settle honour body idempotencyKey; conflict rejected", async () => {
    const { base, gw } = await start();
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const v1 = await facilitator(base, "verify", payload, required,
                                 { idempotencyKey: "v-1" });
    const v2 = await facilitator(base, "verify", payload, required,
                                 { idempotencyKey: "v-1" });
    expect(v2.headers.get("idempotent-replay")).toBe("true");
    expect(v2.body.extra.lockId).toBe(v1.body.extra.lockId);
    const other = await signExact(devWallet(1), gw.cfg, required);
    const conflict = await facilitator(base, "verify", other, required,
                                       { idempotencyKey: "v-1" });
    expect(conflict.status).toBe(409);

    const s1 = await facilitator(base, "settle", payload, required,
                                 { idempotencyKey: "s-1" });
    const s2 = await facilitator(base, "settle", payload, required,
                                 { idempotencyKey: "s-1" });
    expect(s1.body.success).toBe(true);
    expect(s2.body.success).toBe(true);
    expect(s2.headers.get("idempotent-replay")).toBe("true");
    expect(s2.body.transaction).toBe(s1.body.transaction);
  });
});

describe("upgrade 2: ephemeral task-scoped session keys", () => {
  it("issuance requires admin; scoped payment succeeds and charges the session", async () => {
    const { base, gw } = await start();
    const unauth = await fetch(`${base}/admin/session-keys`, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: ANVIL.agent, maxCalls: 1, maxSpendAtomic: "1" }) });
    expect(unauth.status).toBe(401);

    const { wallet, sessionId } = await issueSession(base, gw);
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const headers = await sessionHeaders(gw, sessionId, wallet, payload, required);
    const res = await pay(base, payload, "/api/market-alpha", headers);
    expect(res.status).toBe(200);
    const got = await (await fetch(`${base}/admin/session-keys/${sessionId}`,
      { headers: admin(gw) })).json();
    expect(got).toMatchObject({ callsUsed: 1, spentAtomic: "2000", revoked: false });
  });

  it("implicit session-key payments debit the registered agent, not the session key", async () => {
    const { base, gw } = await start();
    const sessionWallet = devWallet(4); // funded ANVIL.attacker, not the agent
    await issueSession(base, gw, { sessionKey: sessionWallet.address });
    const required = await quote(base);
    const payload = await signExact(sessionWallet, gw.cfg, required);
    const stateBefore = await (await fetch(`${base}/admin/state`, { headers: admin(gw) })).json();
    const agentBefore = BigInt(stateBefore.ledger.balances[ANVIL.agent.toLowerCase()]);
    const attackerBefore = BigInt(stateBefore.ledger.balances[ANVIL.attacker.toLowerCase()]);

    const result = await pay(base, payload);
    expect(result.status).toBe(200);
    const stateAfter = await (await fetch(`${base}/admin/state`, { headers: admin(gw) })).json();
    expect(BigInt(stateAfter.ledger.balances[ANVIL.agent.toLowerCase()]))
      .toBe(agentBefore - 2000n);
    expect(BigInt(stateAfter.ledger.balances[ANVIL.attacker.toLowerCase()])).toBe(attackerBefore);
  });

  it("wrong tool, wrong seller, bad proof and escalation are denied", async () => {
    const { base, gw } = await start();
    const { wallet, sessionId } = await issueSession(base, gw);

    const scrape = await quote(base, "/api/deep-scrape");
    const p1 = await signExact(devWallet(1), gw.cfg, scrape);
    const h1 = await sessionHeaders(gw, sessionId, wallet, p1, scrape, "deep_scrape");
    const wrongTool = await pay(base, p1, "/api/deep-scrape", h1);
    expect(wrongTool.status).toBe(403);
    expect(wrongTool.body.reasons).toContain("SESSION_TOOL_NOT_ALLOWED");

    const { wallet: w2, sessionId: s2 } = await issueSession(base, gw,
      { allowedSellers: [ANVIL.attacker] });
    const required = await quote(base);
    const p2 = await signExact(devWallet(1), gw.cfg, required);
    const h2 = await sessionHeaders(gw, s2, w2, p2, required);
    const wrongSeller = await pay(base, p2, "/api/market-alpha", h2);
    expect(wrongSeller.status).toBe(403);
    expect(wrongSeller.body.reasons).toContain("SESSION_SELLER_NOT_ALLOWED");

    const p3 = await signExact(devWallet(1), gw.cfg, required);
    const h3 = await sessionHeaders(gw, sessionId, Wallet.createRandom(), p3, required);
    const badProof = await pay(base, p3, "/api/market-alpha", h3);
    expect(badProof.status).toBe(403);
    expect(badProof.body.reasons).toContain("SESSION_PROOF_INVALID");

    const p4 = await signExact(devWallet(1), gw.cfg, required);
    const escalation = await facilitator(base, "settle", p4, required,
      { sessionId, allowedTools: ["deep_scrape"], maxSpendAtomic: "999999999" });
    expect(escalation.body.success).toBe(false);
    expect(escalation.body.errorReason).toBe("SESSION_SCOPE_ESCALATION");
  });

  it("call exhaustion, spend exhaustion, expiry and revocation", async () => {
    const { base, gw } = await start();
    const required = await quote(base);
    const payWith = async (sessionId: string, wallet: Wallet) => {
      const payload = await signExact(devWallet(1), gw.cfg, required);
      return pay(base, payload, "/api/market-alpha",
                 await sessionHeaders(gw, sessionId, wallet, payload, required));
    };
    const oneCall = await issueSession(base, gw, { maxCalls: 1 });
    expect((await payWith(oneCall.sessionId, oneCall.wallet)).status).toBe(200);
    const exhausted = await payWith(oneCall.sessionId, oneCall.wallet);
    expect(exhausted.status).toBe(403);
    expect(exhausted.body.reasons).toContain("SESSION_CALL_LIMIT_EXCEEDED");

    const spend = await issueSession(base, gw, { maxSpendAtomic: "3000" });
    expect((await payWith(spend.sessionId, spend.wallet)).status).toBe(200);
    const spendOut = await payWith(spend.sessionId, spend.wallet);
    expect(spendOut.body.reasons).toContain("SESSION_SPEND_LIMIT_EXCEEDED");

    const short = await issueSession(base, gw, { ttlSeconds: 1 });
    await sleep(1200);
    const expired = await payWith(short.sessionId, short.wallet);
    expect(expired.body.reasons).toContain("SESSION_EXPIRED");

    const revocable = await issueSession(base, gw);
    const revoke = await fetch(`${base}/admin/session-keys/${revocable.sessionId}/revoke`,
      { method: "POST", headers: admin(gw) });
    expect(revoke.status).toBe(200);
    expect((await revoke.json()).revoked).toBe(true);
    const revoked = await payWith(revocable.sessionId, revocable.wallet);
    expect(revoked.body.reasons).toContain("SESSION_REVOKED");
  });

  it("revocation after verify prevents settlement and refunds the lock", async () => {
    const { base, gw } = await start();
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const { wallet, sessionId } = await issueSession(base, gw);
    const before = await sellerBalance(base, gw);
    const verified = await facilitator(base, "verify", payload, required, {},
      await sessionHeaders(gw, sessionId, wallet, payload, required));
    expect(verified.body.isValid).toBe(true);
    const revoked = await fetch(`${base}/admin/session-keys/${sessionId}/revoke`,
      { method: "POST", headers: admin(gw) });
    expect(revoked.status).toBe(200);

    // Deliberately omit session headers on settle: the existing lock must
    // not bypass the revocation merely because it was verified earlier.
    const settled = await facilitator(base, "settle", payload, required);
    expect(settled.body.success).toBe(false);
    expect(settled.body.errorReason).toBe("SESSION_REVOKED");
    expect(await sellerBalance(base, gw)).toBe(before);
    const session = await (await fetch(`${base}/admin/session-keys/${sessionId}`,
      { headers: admin(gw) })).json();
    expect(session).toMatchObject({ callsUsed: 0, spentAtomic: "0", revoked: true });
  });

  it("session expiry after verify prevents a late settlement", async () => {
    const { base, gw } = await start();
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const { wallet, sessionId } = await issueSession(base, gw, { ttlSeconds: 1 });
    const before = await sellerBalance(base, gw);
    const verified = await facilitator(base, "verify", payload, required, {},
      await sessionHeaders(gw, sessionId, wallet, payload, required));
    expect(verified.body.isValid).toBe(true);
    await sleep(1200);
    const settled = await facilitator(base, "settle", payload, required);
    expect(settled.body.success).toBe(false);
    expect(["LOCK_EXPIRED", "SESSION_EXPIRED"]).toContain(settled.body.errorReason);
    expect(await sellerBalance(base, gw)).toBe(before);
  });

  it("session proof expiry bounds an existing lock", async () => {
    const { base, gw } = await start();
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const { wallet, sessionId } = await issueSession(base, gw);
    const validBefore = Math.floor(Date.now() / 1000) + 2;
    const signature = await signSessionProof(wallet, gw.cfg, {
      agent: ANVIL.agent, sessionId, seller: required.accepts[0].payTo,
      amountAtomic: BigInt(required.accepts[0].amount), tool: "market_alpha",
      fingerprint: paymentFingerprint(payload, required.accepts[0]), validBefore,
    });
    const before = await sellerBalance(base, gw);
    const verified = await facilitator(base, "verify", payload, required, {}, {
      "x-session-id": sessionId, "x-session-signature": signature,
      "x-session-valid-before": String(validBefore),
    });
    expect(verified.body.isValid).toBe(true);
    expect(Date.parse(verified.body.extra.lockExpiresAt)).toBeLessThanOrEqual(validBefore * 1000);
    await sleep(2200);
    const settled = await facilitator(base, "settle", payload, required);
    expect(settled.body.success).toBe(false);
    expect(["LOCK_EXPIRED", "SESSION_EXPIRED"]).toContain(settled.body.errorReason);
    expect(await sellerBalance(base, gw)).toBe(before);
  });

  it("SESSION_KEY_REQUIRED enforces a session on every payment", async () => {
    const { base, gw } = await start({ sessionKeyRequired: true });
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const noSession = await pay(base, payload);
    expect(noSession.status).toBe(403);
    expect(noSession.body.reasons).toContain("SESSION_REQUIRED");
    const { wallet, sessionId } = await issueSession(base, gw);
    const payload2 = await signExact(devWallet(1), gw.cfg, required);
    const ok = await pay(base, payload2, "/api/market-alpha",
      await sessionHeaders(gw, sessionId, wallet, payload2, required));
    expect(ok.status).toBe(200);
  });

  it("gateway-generated session key is returned once and usable", async () => {
    const { base, gw } = await start();
    const res = await fetch(`${base}/admin/session-keys`, { method: "POST",
      headers: admin(gw),
      body: JSON.stringify({ agent: ANVIL.agent, allowedTools: ["market_alpha"],
        allowedSellers: [ANVIL.seller], maxCalls: 5, maxSpendUsd: 0.1,
        ttlSeconds: 600 }) });
    expect(res.status).toBe(201);
    const body = await res.json() as any;
    expect(body.sessionPrivateKey).toMatch(/^0x[0-9a-f]{64}$/);
    const wallet = new Wallet(body.sessionPrivateKey);
    expect(wallet.address).toBe(body.sessionKey);
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const ok = await pay(base, payload, "/api/market-alpha",
      await sessionHeaders(gw, body.sessionId, wallet, payload, required));
    expect(ok.status).toBe(200);
    const list = await (await fetch(`${base}/admin/session-keys?agent=${ANVIL.agent}`,
      { headers: admin(gw) })).json();
    expect(list.sessions[0].sessionPrivateKey).toBeUndefined();
  });
});

describe("upgrade 4-backend: HITL step-up approval queue", () => {
  it("amount threshold holds, unauthorized approver rejected, approve settles + audit", async () => {
    const { base, gw } = await start({ hitlAmountThresholdAtomic: 2000 });
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const before = await sellerBalance(base, gw);
    const held = await pay(base, payload, "/api/market-alpha",
                           { "Idempotency-Key": "hitl-1" });
    expect(held.status).toBe(202);
    expect(held.body.error).toBe("APPROVAL_REQUIRED");
    expect(await sellerBalance(base, gw)).toBe(before); // escrowed, not paid

    const queue = await (await fetch(`${base}/admin/approvals?status=pending`,
      { headers: admin(gw) })).json();
    expect(queue.pending).toBe(1);
    expect(queue.approvals[0].approvalId).toBe(held.body.approvalId);
    expect(queue.approvals[0].reason).toBe("AMOUNT_THRESHOLD");
    expect((await fetch(`${base}/admin/approvals`)).status).toBe(401);

    const unauth = await fetch(`${base}/admin/approvals/${held.body.approvalId}/approve`,
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(unauth.status).toBe(401);

    const approve = await fetch(`${base}/admin/approvals/${held.body.approvalId}/approve`,
      { method: "POST",
        headers: { ...admin(gw), "x-approver-id": "alice@example.com" },
        body: JSON.stringify({ reason: "looks legit" }) });
    expect(approve.status).toBe(200);
    const decided = await approve.json() as any;
    expect(decided).toMatchObject({ status: "approved", decidedBy: "alice@example.com",
                                    decisionReason: "looks legit" });
    expect(decided.settlement.amount).toBe("2000");
    expect(await sellerBalance(base, gw)).toBe(before + 2000n);

    const audit = await (await fetch(`${base}/admin/approvals/audit`,
      { headers: admin(gw) })).json();
    expect(audit.audit.map((a: any) => a.action)).toEqual(["created", "approved"]);
    expect(audit.audit[1].actor).toBe("alice@example.com");

    // Retry with the same idempotency key observes the settled outcome.
    const retry = await pay(base, payload, "/api/market-alpha",
                            { "Idempotency-Key": "hitl-1" });
    expect(retry.status).toBe(200);
    expect(retry.body.settlement.amount).toBe("2000");
    expect(await sellerBalance(base, gw)).toBe(before + 2000n);

    const again = await fetch(`${base}/admin/approvals/${held.body.approvalId}/approve`,
      { method: "POST", headers: admin(gw), body: "{}" });
    expect(again.status).toBe(409);
  });

  it("reject refunds the lock; approve-after-reject conflicts", async () => {
    const { base, gw } = await start({ hitlAmountThresholdAtomic: 2000 });
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const before = await sellerBalance(base, gw);
    const held = await pay(base, payload);
    expect(held.status).toBe(202);
    const reject = await fetch(`${base}/admin/approvals/${held.body.approvalId}/reject`,
      { method: "POST", headers: { ...admin(gw), "x-approver-id": "bob" },
        body: JSON.stringify({ reason: "too risky" }) });
    expect(reject.status).toBe(200);
    expect((await reject.json()).status).toBe("rejected");
    expect(await sellerBalance(base, gw)).toBe(before);
    const approve = await fetch(`${base}/admin/approvals/${held.body.approvalId}/approve`,
      { method: "POST", headers: admin(gw), body: "{}" });
    expect(approve.status).toBe(409);
    // The payment can be re-presented: it locks again into a new approval.
    const again = await pay(base, payload);
    expect(again.status).toBe(202);
    expect(again.body.approvalId).not.toBe(held.body.approvalId);
  });

  it("timeout auto-rejects and refunds; late approve conflicts", async () => {
    const { base, gw } = await start({ hitlAmountThresholdAtomic: 2000,
                                       hitlTtlMs: 400 });
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const before = await sellerBalance(base, gw);
    const held = await pay(base, payload);
    expect(held.status).toBe(202);
    await sleep(800);
    const entry = await (await fetch(`${base}/admin/approvals/${held.body.approvalId}`,
      { headers: admin(gw) })).json();
    expect(entry.status).toBe("timed_out");
    expect(entry.decidedBy).toBe("system");
    expect(await sellerBalance(base, gw)).toBe(before);
    const approve = await fetch(`${base}/admin/approvals/${held.body.approvalId}/approve`,
      { method: "POST", headers: admin(gw), body: "{}" });
    expect(approve.status).toBe(409);
    const audit = await (await fetch(`${base}/admin/approvals/audit`,
      { headers: admin(gw) })).json();
    expect(audit.audit.map((a: any) => a.action)).toEqual(["created", "timed_out"]);
  });

  it("approve-vs-reject race yields exactly one terminal outcome", async () => {
    const { base, gw } = await start({ hitlAmountThresholdAtomic: 2000 });
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const before = await sellerBalance(base, gw);
    const held = await pay(base, payload);
    const id = held.body.approvalId;
    const attempts = await Promise.all([
      ...Array.from({ length: 5 }, () => fetch(`${base}/admin/approvals/${id}/approve`,
        { method: "POST", headers: admin(gw), body: "{}" })),
      ...Array.from({ length: 5 }, () => fetch(`${base}/admin/approvals/${id}/reject`,
        { method: "POST", headers: admin(gw), body: "{}" })),
    ]);
    expect(attempts.filter(r => r.status === 200)).toHaveLength(1);
    expect(attempts.filter(r => r.status === 409)).toHaveLength(9);
    const entry = await (await fetch(`${base}/admin/approvals/${id}`,
      { headers: admin(gw) })).json();
    expect(["approved", "rejected"]).toContain(entry.status);
    const expected = entry.status === "approved" ? before + 2000n : before;
    expect(await sellerBalance(base, gw)).toBe(expected);
  });

  it("trust-band threshold holds low-trust payments", async () => {
    const { base } = await start({ hitlAmountThresholdAtomic: 0,
                                   hitlMinAgentTrust: 0.5 }, lowTrustGraph);
    const required = await quote(base);
    const payload = await signExact(devWallet(1),
      (running!.gw).cfg, required);
    const held = await pay(base, payload);
    expect(held.status).toBe(202);
    const entry = await (await fetch(
      `${base}/admin/approvals/${held.body.approvalId}`,
      { headers: admin(running!.gw) })).json();
    expect(entry.reason).toBe("TRUST_BAND");
    expect(entry.agentTrust).toBe(0.1);
  });

  it("approver token is enforced when configured", async () => {
    const { base, gw } = await start({ hitlAmountThresholdAtomic: 2000,
                                       approverToken: "approver-secret" });
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    const held = await pay(base, payload);
    const noToken = await fetch(`${base}/admin/approvals/${held.body.approvalId}/approve`,
      { method: "POST", headers: admin(gw), body: "{}" });
    expect(noToken.status).toBe(401);
    const withToken = await fetch(`${base}/admin/approvals/${held.body.approvalId}/approve`,
      { method: "POST", headers: { ...admin(gw), "x-approver-token": "approver-secret" },
        body: "{}" });
    expect(withToken.status).toBe(200);
  });

  it("metrics expose locks, idempotency, session denials and HITL queue", async () => {
    const { base, gw } = await start({ hitlAmountThresholdAtomic: 2000 });
    const required = await quote(base);
    const payload = await signExact(devWallet(1), gw.cfg, required);
    await pay(base, payload, "/api/market-alpha", { "Idempotency-Key": "m-1" });
    const text = await (await fetch(`${base}/metrics`)).text();
    expect(text).toContain("aegis_locks_total");
    expect(text).toContain("aegis_locks_active 1");
    expect(text).toContain("aegis_hitl_queue_depth 1");
    expect(text).toContain('aegis_hitl_decisions_total{decision="pending",reason="AMOUNT_THRESHOLD"} 1');
    expect(text).toContain("aegis_idempotency_total");
    expect(text).toContain("aegis_session_denied_total");
    const spec = await (await fetch(`${base}/openapi.json`)).json();
    for (const path of ["/admin/session-keys", "/admin/session-keys/{id}/revoke",
                        "/admin/approvals", "/admin/approvals/audit",
                        "/admin/approvals/{id}/approve", "/admin/approvals/{id}/reject"])
      expect(Object.keys(spec.paths)).toContain(path);
    expect(gw.cfg.network).toBe("eip155:31337");
  });
});
