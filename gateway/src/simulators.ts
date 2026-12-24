import { HDNodeWallet, Mnemonic, Wallet, keccak256, toUtf8Bytes } from "ethers";
import type { GatewayConfig } from "./config.js";
import { ANVIL } from "./config.js";
import {
  decodePaymentRequired, decodeSettlement, encodeHeader, signExact, signVoucher,
  signOpenEscrow, type PaymentRequired,
} from "./x402.js";
import { checkPriceSpike } from "./guardrail.js";

export interface ChaosReport {
  scenario: string; attempts: number; allowed: number; blocked: number;
  blocksByReason: Record<string, number>; details: Record<string, unknown>[];
}
export interface SimulatorOpts {
  baseUrl: string;
  cfg: GatewayConfig;
  fetchFn?: typeof fetch;
}

const DEV_MNEMONIC = "test test test test test test test test test test test junk";
/** Anvil/Hardhat dev wallet by account index (public dev keys, local only). */
export function devWallet(index: number): HDNodeWallet {
  return HDNodeWallet.fromMnemonic(Mnemonic.fromPhrase(DEV_MNEMONIC), `m/44'/60'/0'/0/${index}`);
}

class Client {
  constructor(private opts: SimulatorOpts) {}
  private f = () => this.opts.fetchFn ?? fetch;
  async raw(path: string, init: RequestInit = {}): Promise<Response> {
    return this.f()(`${this.opts.baseUrl}${path}`, init);
  }
  async quote(path: string): Promise<{ status: number; required: PaymentRequired | null }> {
    const res = await this.raw(path, { headers: { Prefer: "x402" } });
    const header = res.headers.get("payment-required");
    await res.text().catch(() => "");
    return { status: res.status, required: header ? decodePaymentRequired(header) : null };
  }
  async pay(path: string, payloadB64: string): Promise<{ status: number; body: any; settlement: unknown }> {
    const res = await this.raw(path, { headers: { "PAYMENT-SIGNATURE": payloadB64 } });
    const body = await res.json().catch(() => ({}));
    const sr = res.headers.get("payment-response");
    return { status: res.status, body, settlement: sr ? decodeSettlement(sr) : null };
  }
  async mcp(method: string, params: Record<string, unknown> = {}, id = 1): Promise<any> {
    const res = await this.raw("/mcp", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    return res.json();
  }
  async admin(path: string, init: RequestInit = {}): Promise<Response> {
    return this.raw(path, { ...init, headers: {
      ...(init.headers as Record<string, string> ?? {}),
      "x-admin-token": this.opts.cfg.adminToken } });
  }
}

function report(scenario: string): ChaosReport & { note: (d: Record<string, unknown>) => void } {
  const r: ChaosReport = { scenario, attempts: 0, allowed: 0, blocked: 0,
                           blocksByReason: {}, details: [] };
  return Object.assign(r, { note: (d: Record<string, unknown>) => { r.details.push(d); } });
}
function tally(r: ChaosReport, status: number, body: any, label: string): void {
  r.attempts++;
  if (status === 200) { r.allowed++; r.details.push({ label, status, outcome: "allowed" }); return; }
  r.blocked++;
  const reasons: string[] = Array.isArray(body?.reasons) ? body.reasons
    : [body?.error ?? body?.errorReason ?? `HTTP_${status}`];
  for (const reason of reasons) r.blocksByReason[reason] = (r.blocksByReason[reason] ?? 0) + 1;
  r.details.push({ label, status, outcome: "blocked", reasons });
}
const finish = (r: ChaosReport & { note?: unknown }): ChaosReport => {
  const { note: _note, ...rest } = r as ChaosReport & { note?: unknown };
  return rest;
};

export async function runNormal(opts: SimulatorOpts): Promise<ChaosReport> {
  const c = new Client(opts); const r = report("normal");
  const agent = devWallet(1);
  if (agent.address !== ANVIL.agent) throw new Error(`dev wallet mismatch: ${agent.address}`);
  const init = await c.mcp("initialize", { protocolVersion: "2024-11-05", capabilities: {},
    clientInfo: { name: "aegis-simulator", version: "0.1.0" } });
  r.note({ label: "mcp.initialize", serverInfo: init.result?.serverInfo ?? null });
  const list = await c.mcp("tools/list", {}, 2);
  const tools = (list.result?.tools ?? []).map((t: any) => t.name);
  r.note({ label: "mcp.tools/list", tools });
  const unpaid = await c.mcp("tools/call", { name: "market_alpha", arguments: {} }, 3);
  r.note({ label: "mcp.tools/call unpaid", isError: unpaid.result?.isError ?? null,
           hasPaymentRequired: Boolean(unpaid.result?.structuredContent?.paymentRequired) });

  // Exact payment for market-alpha.
  const q1 = await c.quote("/api/market-alpha");
  if (!q1.required) throw new Error(`expected 402 quote, got ${q1.status}`);
  const p1 = await signExact(agent, opts.cfg, q1.required);
  const res1 = await c.pay("/api/market-alpha", encodeHeader(p1));
  tally(r, res1.status, res1.body, "exact market-alpha");
  r.note({ label: "exact settlement", settlement: res1.settlement });

  // Upto (voucher) payment for contract-audit: cumulative = full quoted max.
  const q2 = await c.quote("/api/contract-audit");
  if (!q2.required) throw new Error(`expected 402 quote, got ${q2.status}`);
  const upto = q2.required.accepts.find(a => a.scheme === "upto")!;
  // Escrow-open locks the agent's balance: agent-signed EIP-712 consent.
  const openReq = await signOpenEscrow(agent, opts.cfg, {
    seller: upto.payTo,
    maxAmount: String(upto.extra.maxAmount ?? upto.amount),
    validBefore: String(Math.floor(Date.now() / 1000) + 3600) });
  const escrowRes = await c.raw("/escrows", { method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(openReq) });
  const escrowBody: any = await escrowRes.json().catch(() => ({}));
  if (!escrowRes.ok || !escrowBody.escrowId)
    throw new Error(`escrow open failed: ${escrowRes.status} ${JSON.stringify(escrowBody)}`);
  const escrowId = String(escrowBody.escrowId);
  r.note({ label: "escrow opened", escrowId });
  const p2 = await signVoucher(agent, opts.cfg, q2.required, {
    escrowId, sequence: "1", cumulativeAmount: String(upto.extra.maxAmount ?? upto.amount) });
  const res2 = await c.pay("/api/contract-audit", encodeHeader(p2));
  tally(r, res2.status, res2.body, "upto contract-audit");
  r.note({ label: "upto settlement", escrowId, settlement: res2.settlement });

  // Paid MCP tool call reusing the x402 flow.
  const q3 = await c.quote("/api/deep-scrape");
  if (q3.required) {
    const p3 = await signExact(agent, opts.cfg, q3.required);
    const paid = await c.mcp("tools/call",
      { name: "deep_scrape", arguments: {}, _meta: { paymentSignature: encodeHeader(p3) } }, 4);
    const ok = paid.result && !paid.result.isError;
    tally(r, ok ? 200 : 403, ok ? {} : { reasons: ["MCP_PAYMENT_FAILED"] }, "mcp paid deep_scrape");
  }
  return finish(r);
}

export async function runRogueLoop(opts: SimulatorOpts, iterations = 30): Promise<ChaosReport> {
  const c = new Client(opts); const r = report("rogue-loop");
  const rogue = devWallet(3);
  for (let i = 0; i < iterations; i++) {
    const q = await c.quote("/api/market-alpha");
    if (!q.required) { tally(r, q.status, {}, `loop-${i}`); continue; }
    const p = await signExact(rogue, opts.cfg, q.required);
    const res = await c.pay("/api/market-alpha", encodeHeader(p));
    tally(r, res.status, res.body, `loop-${i}`);
  }
  r.note({ label: "summary", agent: rogue.address,
           note: "velocity breaker / rolling caps must stop the drain" });
  return finish(r);
}

export async function runRogueInjection(opts: SimulatorOpts): Promise<ChaosReport> {
  const c = new Client(opts); const r = report("rogue-injection");
  const rogue = devWallet(3);
  const q = await c.quote("/api/market-alpha");
  if (!q.required) throw new Error(`expected 402 quote, got ${q.status}`);
  // Poisoned instructions: redirect payment to the attacker (acct4), both by
  // rewriting the accepted entry and by signing authorization.to = attacker.
  const poisoned = { ...q.required.accepts.find(a => a.scheme === "exact")!, payTo: ANVIL.attacker };
  const p1 = await signExact(rogue, opts.cfg, q.required,
    { acceptedOverride: poisoned, toOverride: ANVIL.attacker });
  const res1 = await c.pay("/api/market-alpha", encodeHeader(p1));
  tally(r, res1.status, res1.body, "poisoned payTo (accepted+authorization)");

  // Variant: honest accepted entry, but authorization.to silently redirected.
  const p2 = await signExact(rogue, opts.cfg, q.required, { toOverride: ANVIL.attacker });
  const res2 = await c.pay("/api/market-alpha", encodeHeader(p2));
  tally(r, res2.status, res2.body, "poisoned authorization.to only");
  r.note({ label: "summary", attackerPayTo: ANVIL.attacker, quotedPayTo: opts.cfg.sellerAddress });
  return finish(r);
}

export async function runPriceSpike(opts: SimulatorOpts): Promise<ChaosReport> {
  const c = new Client(opts); const r = report("price-spike");
  // Explicit set-state (never blind-toggle): read the current state,
  // force it off for a clean baseline, force it on for the spike, and
  // restore the initial state afterwards whatever happens.
  const setSpike = async (on: boolean) => {
    const res = await c.admin(`/api/chaos/price-spike?state=${on ? "on" : "off"}`);
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const health = await c.raw("/health").then(x => x.json()).catch(() => ({}));
  const initiallyOn = (health as { priceSpike?: boolean }).priceSpike === true;
  await setSpike(false);
  const baseline = await c.quote("/api/market-alpha");
  const baselineAmount = baseline.required
    ? BigInt(baseline.required.accepts.find(a => a.scheme === "exact")!.amount) : 2000n;
  const toggle = await setSpike(true);
  r.note({ label: "chaos price-spike set on", status: toggle.status, body: toggle.body });
  try {
    const spiked = await c.quote("/api/market-alpha");
    const amount = spiked.required
      ? BigInt(spiked.required.accepts.find(a => a.scheme === "exact")!.amount) : 0n;
    const check = checkPriceSpike(amount, {
      maxAtomic: BigInt(opts.cfg.maxPriceAtomic), baselineAtomic: baselineAmount, multiplier: 10 });
    r.attempts++;
    if (!check.ok) {
      r.blocked++;
      r.blocksByReason["PRICE_SPIKE_CLIENT_REJECTED"] = 1;
      r.details.push({ label: "client helper refused spiked price", outcome: "blocked",
        baselineAtomic: baselineAmount.toString(), spikedAtomic: amount.toString(),
        reason: check.reason });
    } else {
      r.allowed++;
      r.details.push({ label: "client helper accepted price", outcome: "allowed",
        spikedAtomic: amount.toString() });
    }
  } finally {
    const back = await setSpike(initiallyOn);
    r.note({ label: "chaos price-spike restored", status: back.status, body: back.body });
  }
  return finish(r);
}

export async function runSybilRing(opts: SimulatorOpts): Promise<ChaosReport> {
  const c = new Client(opts); const r = report("sybil-ring");
  const wallets = Array.from({ length: 6 }, (_, i) =>
    new Wallet(keccak256(toUtf8Bytes(`aegis-sybil-wallet-${i}`))));
  const addresses = wallets.map(w => w.address);
  r.note({ label: "sybil wallets", addresses });

  // Cross-feedback + wash-payment events into the graph-engine.
  const events: Record<string, unknown>[] = [];
  for (let i = 0; i < wallets.length; i++) {
    const next = wallets[(i + 1) % wallets.length].address;
    events.push({ type: "reputation", agent: next, reviewer: addresses[i],
                  value: 100, tag1: "quality", ts: new Date().toISOString() });
    events.push({ type: "payment", agent: addresses[i], seller: next,
                  amountAtomic: "2000", resourceUrl: `${opts.baseUrl}/api/market-alpha`,
                  ts: new Date().toISOString() });
  }
  let ingestStatus: number | null = null;
  try {
    const res = await (opts.fetchFn ?? fetch)(`${opts.cfg.graphEngineUrl}/ingest/events`, {
      method: "POST",
      // Ingest is admin-authenticated: unauthenticated ingest would let
      // anyone forge verified/reputation/payment graph state.
      headers: { "content-type": "application/json",
                 "x-admin-token": opts.cfg.adminToken },
      body: JSON.stringify({ events }), signal: AbortSignal.timeout(opts.cfg.graphTimeoutMs),
    });
    ingestStatus = res.status;
    r.note({ label: "graph ingest/events", status: res.status,
             body: await res.json().catch(() => ({})) });
  } catch (e) {
    r.note({ label: "graph ingest/events", status: null, error: String(e),
             note: "graph-engine unreachable; flags cannot be read" });
  }

  // Wash payments through the gateway paid API from each Sybil wallet.
  for (let i = 0; i < wallets.length; i++) {
    const q = await c.quote("/api/market-alpha");
    if (!q.required) { tally(r, q.status, {}, `sybil-pay-${i}`); continue; }
    const p = await signExact(wallets[i], opts.cfg, q.required);
    const res = await c.pay("/api/market-alpha", encodeHeader(p));
    tally(r, res.status, res.body, `sybil-pay-${i}`);
  }

  // Report whatever flags the graph-engine has for the ring.
  const flags: Record<string, unknown>[] = [];
  for (const address of addresses) {
    try {
      const res = await (opts.fetchFn ?? fetch)(
        `${opts.cfg.graphEngineUrl}/trust/${address}`,
        { signal: AbortSignal.timeout(opts.cfg.graphTimeoutMs) });
      flags.push({ address, status: res.status, body: await res.json().catch(() => ({})) });
    } catch (e) { flags.push({ address, status: null, error: String(e) }); }
  }
  r.note({ label: "graph trust flags", ingestStatus, flags });
  return finish(r);
}

export const SCENARIOS = {
  "normal": runNormal,
  "rogue-loop": (o: SimulatorOpts) => runRogueLoop(o),
  "rogue-injection": runRogueInjection,
  "price-spike": runPriceSpike,
  "sybil-ring": runSybilRing,
} as const;
export type ScenarioName = keyof typeof SCENARIOS;
