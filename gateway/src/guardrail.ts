import { getAddress } from "ethers";
import type { GatewayConfig } from "./config.js";

export interface GraphCheckRequest {
  agent: string; seller: string; amountAtomic: string;
  resourceUrl: string; correlationId: string;
}
export interface GraphCheckResult {
  allowed: boolean; reasons: string[]; agentTrust: number; sellerTrust: number;
  sybilFlag: boolean; velocityAnomaly: boolean; contradictions: number;
  riskDistance: number | null;
}
export type GraphChecker = (req: GraphCheckRequest) => Promise<GraphCheckResult>;

/** Pre-flight client to graph-engine /guardrail/check. Fails CLOSED by default. */
export function createGraphChecker(cfg: GatewayConfig, fetchFn: typeof fetch = fetch): GraphChecker {
  return async (req) => {
    try {
      const res = await fetchFn(`${cfg.graphEngineUrl}/guardrail/check`, {
        method: "POST",
        // Service-to-service auth: /guardrail/check records velocity
        // attempts, so it must not be callable by unauthenticated clients
        // spoofing a victim agent address.
        headers: { "content-type": "application/json",
                   "x-admin-token": cfg.adminToken },
        body: JSON.stringify(req),
        signal: AbortSignal.timeout(cfg.graphTimeoutMs),
      });
      if (!res.ok) throw new Error(`graph-engine HTTP ${res.status}`);
      const body = (await res.json()) as Partial<GraphCheckResult>;
      return {
        allowed: body.allowed === true,
        reasons: Array.isArray(body.reasons) ? body.reasons.map(String) : [],
        agentTrust: Number(body.agentTrust ?? 0), sellerTrust: Number(body.sellerTrust ?? 0),
        sybilFlag: body.sybilFlag === true, velocityAnomaly: body.velocityAnomaly === true,
        contradictions: Number(body.contradictions ?? 0),
        riskDistance: body.riskDistance === null || body.riskDistance === undefined
          ? null : Number(body.riskDistance),
      };
    } catch (e) {
      if (cfg.guardrailFailOpen) {
        return { allowed: true, reasons: ["GUARDRAIL_FAIL_OPEN"], agentTrust: 0, sellerTrust: 0,
                 sybilFlag: false, velocityAnomaly: false, contradictions: 0, riskDistance: null };
      }
      return { allowed: false, reasons: ["GRAPH_ENGINE_UNREACHABLE"], agentTrust: 0,
               sellerTrust: 0, sybilFlag: false, velocityAnomaly: false,
               contradictions: 0, riskDistance: null };
    }
  };
}

export interface Reservation { id: string; agent: string; amountAtomic: number }
export type ReserveResult =
  | { ok: true; reservation: Reservation }
  | { ok: false; reasons: string[] };

interface SpendEntry { ts: number; amount: number; state: "reserved" | "committed"; id: string }
interface AgentState {
  entries: SpendEntry[]; attempts: number[]; cooldownUntil: number; frozen: boolean;
}

const HOUR = 3_600_000, DAY = 86_400_000, MIN = 60_000;

/**
 * Atomic rolling spend accounting. All mutations for an agent run inside a
 * per-agent serialized queue, and reservations count against caps immediately,
 * so concurrent requests cannot race past per-tx/hourly/daily caps.
 * Semantics: reserve → commit (settled) | release (failed/blocked downstream).
 */
export class SpendAccountant {
  private agents = new Map<string, AgentState>();
  private queues = new Map<string, Promise<unknown>>();
  private seq = 0;
  constructor(private cfg: GatewayConfig) {}

  private state(agent: string): AgentState {
    const k = getAddress(agent).toLowerCase();
    let s = this.agents.get(k);
    if (!s) { s = { entries: [], attempts: [], cooldownUntil: 0, frozen: false }; this.agents.set(k, s); }
    return s;
  }
  private enqueue<T>(agent: string, fn: () => T): Promise<T> {
    const k = getAddress(agent).toLowerCase();
    const prev = this.queues.get(k) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    this.queues.set(k, run.catch(() => undefined));
    return run;
  }
  private windowSum(s: AgentState, now: number, windowMs: number): number {
    return s.entries.filter(e => now - e.ts < windowMs).reduce((a, e) => a + e.amount, 0);
  }
  private prune(s: AgentState, now: number): void {
    s.entries = s.entries.filter(e => now - e.ts < DAY);
    s.attempts = s.attempts.filter(t => now - t < MIN);
  }

  reserve(agent: string, amountAtomic: number, now = Date.now()): Promise<ReserveResult> {
    return this.enqueue(agent, (): ReserveResult => {
      // Bound memory under address rotation: drop idle agent state.
      if (this.agents.size > 10_000) {
        for (const [k, st] of this.agents) {
          this.prune(st, now);
          if (!st.frozen && st.entries.length === 0 && st.attempts.length === 0 &&
              st.cooldownUntil <= now) this.agents.delete(k);
        }
      }
      const s = this.state(agent);
      this.prune(s, now);
      if (s.frozen) return { ok: false, reasons: ["AGENT_FROZEN"] };
      // Velocity circuit breaker: >limit paid calls/min trips a cooldown.
      if (now < s.cooldownUntil) return { ok: false, reasons: ["VELOCITY_CIRCUIT_BREAKER"] };
      if (s.attempts.length >= this.cfg.velocityLimitPerMin) {
        s.cooldownUntil = now + this.cfg.velocityCooldownMs;
        return { ok: false, reasons: ["VELOCITY_CIRCUIT_BREAKER"] };
      }
      s.attempts.push(now);
      const reasons: string[] = [];
      if (amountAtomic > this.cfg.perTxCapAtomic) reasons.push("PER_TX_CAP_EXCEEDED");
      if (this.windowSum(s, now, HOUR) + amountAtomic > this.cfg.hourlyCapAtomic)
        reasons.push("HOURLY_CAP_EXCEEDED");
      if (this.windowSum(s, now, DAY) + amountAtomic > this.cfg.dailyCapAtomic)
        reasons.push("DAILY_CAP_EXCEEDED");
      if (reasons.length) return { ok: false, reasons };
      const id = `rsv-${++this.seq}`;
      s.entries.push({ ts: now, amount: amountAtomic, state: "reserved", id });
      return { ok: true, reservation: { id, agent: getAddress(agent), amountAtomic } };
    });
  }
  commit(r: Reservation): Promise<void> {
    return this.enqueue(r.agent, () => {
      const e = this.state(r.agent).entries.find(x => x.id === r.id);
      if (e) { e.state = "committed"; e.ts = Date.now(); }
    });
  }
  release(r: Reservation): Promise<void> {
    return this.enqueue(r.agent, () => {
      const s = this.state(r.agent);
      s.entries = s.entries.filter(x => x.id !== r.id);
    });
  }
  freeze(agent: string): void { this.state(agent).frozen = true; }
  unfreeze(agent: string): void {
    const s = this.state(agent); s.frozen = false; s.cooldownUntil = 0;
  }
  isFrozen(agent: string): boolean { return this.state(agent).frozen; }

  snapshot(now = Date.now()): Record<string, unknown> {
    const agents: Record<string, unknown> = {};
    for (const [k, s] of this.agents) {
      this.prune(s, now);
      agents[k] = {
        frozen: s.frozen,
        spentLastHourAtomic: this.windowSum(s, now, HOUR),
        spentLastDayAtomic: this.windowSum(s, now, DAY),
        hourlyCapAtomic: this.cfg.hourlyCapAtomic,
        dailyCapAtomic: this.cfg.dailyCapAtomic,
        perTxCapAtomic: this.cfg.perTxCapAtomic,
        hourlyUtilization: this.cfg.hourlyCapAtomic
          ? this.windowSum(s, now, HOUR) / this.cfg.hourlyCapAtomic : 0,
        attemptsLastMinute: s.attempts.length,
        cooldownUntil: s.cooldownUntil > now ? new Date(s.cooldownUntil).toISOString() : null,
        committedCount: s.entries.filter(e => e.state === "committed").length,
      };
    }
    return { agents };
  }
  /** Max hourly utilization across agents, for the Prometheus gauge. */
  maxHourlyUtilization(now = Date.now()): number {
    let m = 0;
    for (const s of this.agents.values())
      m = Math.max(m, this.cfg.hourlyCapAtomic
        ? this.windowSum(s, now, HOUR) / this.cfg.hourlyCapAtomic : 0);
    return m;
  }
}

/** Injection defence: the payTo a client presents must equal the quoted payTo. */
export function checkPayToAllowlist(presentedPayTo: string, quotedPayTo: string): string[] {
  try {
    return getAddress(presentedPayTo) === getAddress(quotedPayTo) ? [] : ["PAYTO_MISMATCH"];
  } catch { return ["PAYTO_MISMATCH"]; }
}

export interface PriceCheck { ok: boolean; reason: string | null }
/**
 * Client-side price-spike protection: refuse amounts above a configured max,
 * or above `multiplier`× the previously quoted baseline for the resource.
 */
export function checkPriceSpike(
  amountAtomic: bigint,
  opts: { maxAtomic: bigint; baselineAtomic?: bigint; multiplier?: number },
): PriceCheck {
  if (amountAtomic > opts.maxAtomic)
    return { ok: false, reason: `PRICE_SPIKE: amount ${amountAtomic} exceeds configured max ${opts.maxAtomic}` };
  if (opts.baselineAtomic !== undefined && opts.baselineAtomic > 0n &&
      amountAtomic > opts.baselineAtomic * BigInt(opts.multiplier ?? 10))
    return { ok: false, reason: `PRICE_SPIKE: amount ${amountAtomic} exceeds ${opts.multiplier ?? 10}x baseline ${opts.baselineAtomic}` };
  return { ok: true, reason: null };
}
export function assertPriceAcceptable(
  amountAtomic: bigint,
  opts: { maxAtomic: bigint; baselineAtomic?: bigint; multiplier?: number },
): void {
  const r = checkPriceSpike(amountAtomic, opts);
  if (!r.ok) throw new Error(r.reason ?? "PRICE_SPIKE");
}
