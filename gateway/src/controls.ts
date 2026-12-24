import { createHash, randomUUID } from "node:crypto";
import { getAddress } from "ethers";

/**
 * Upgrade controls for the gateway:
 *  1. IdempotencyStore — Idempotency-Key replay/conflict/concurrent dedupe.
 *  2. SessionKeyStore — ephemeral task-scoped session-key policies with
 *     atomic (synchronous check-and-charge) call/spend accounting.
 *  4. HitlStore — human-in-the-loop approval queue with an atomic
 *     exactly-one-terminal-outcome claim and a decision audit log.
 *
 * All stores are in-memory and per-instance, matching the existing
 * NonceStore/SpendAccountant model; the vault mirrors locks, session
 * policies and HITL holds on-chain in chain mode.
 */

/** Canonical JSON (sorted keys) so payload fingerprints are stable. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}
export const sha256Hex = (text: string): string =>
  createHash("sha256").update(text).digest("hex");
export const fingerprintOf = (value: unknown): string => sha256Hex(canonicalJson(value));

// ------------------------------------------------------------- idempotency
export interface StoredResponse {
  status: number;
  body: unknown;
  headers?: Record<string, string | undefined>;
}
interface IdempotencyRecord {
  fingerprint: string;
  expiresAt: number;
  promise: Promise<StoredResponse> | null;
  response: StoredResponse | null;
}
export type IdempotencyOutcome =
  | { kind: "executed"; response: StoredResponse }
  | { kind: "replayed"; response: StoredResponse }
  | { kind: "conflict" };

export class IdempotencyStore {
  private records = new Map<string, IdempotencyRecord>();
  constructor(private ttlMs: number) {}

  private prune(now = Date.now()): void {
    for (const [k, r] of this.records)
      if (r.response && r.expiresAt <= now) this.records.delete(k);
  }
  get size(): number { this.prune(); return this.records.size; }

  /**
   * Run `fn` at most once per (scope, key):
   *  - same key + same payload fingerprint -> stored response replayed
   *    (concurrent callers await the single in-flight execution);
   *  - same key + different fingerprint -> conflict, fn never runs.
   * Responses with `store: false` (e.g. HITL 202 pending) dedupe while
   * in flight but are not replayed afterwards, so a retry after the
   * approval decision can observe the terminal outcome.
   */
  async execute(
    scope: string,
    key: string,
    fingerprint: string,
    fn: () => Promise<{ response: StoredResponse; store?: boolean }>,
  ): Promise<IdempotencyOutcome> {
    this.prune();
    const mapKey = `${scope}:${key}`;
    const existing = this.records.get(mapKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) return { kind: "conflict" };
      if (existing.response) return { kind: "replayed", response: existing.response };
      const response = await existing.promise!;
      // The in-flight execution may have been non-storable (HITL pending):
      // concurrent duplicates still share that single outcome.
      return { kind: "replayed", response };
    }
    const record: IdempotencyRecord = {
      fingerprint, expiresAt: Date.now() + this.ttlMs, promise: null, response: null,
    };
    record.promise = (async () => {
      const { response, store } = await fn();
      if (store !== false) {
        record.response = response;
        record.expiresAt = Date.now() + this.ttlMs;
      } else if (this.records.get(mapKey) === record) {
        this.records.delete(mapKey);
      }
      return response;
    })();
    this.records.set(mapKey, record);
    try {
      const response = await record.promise;
      return { kind: "executed", response };
    } catch (e) {
      if (this.records.get(mapKey) === record) this.records.delete(mapKey);
      throw e;
    }
  }
}

// ------------------------------------------------------------ session keys
export interface SessionKeyRecord {
  id: string;
  agent: string;
  sessionKey: string;
  allowedSellers: string[];
  allowedTools: string[];
  maxCalls: number;
  callsUsed: number;
  maxSpendAtomic: bigint;
  spentAtomic: bigint;
  expiresAt: number; // epoch ms
  revoked: boolean;
  createdAt: number;
  onChainId: string | null;
  registrationTx: string | null;
}
export type SessionDenyReason =
  | "SESSION_NOT_FOUND" | "SESSION_REVOKED" | "SESSION_EXPIRED"
  | "SESSION_AGENT_MISMATCH" | "SESSION_SELLER_NOT_ALLOWED"
  | "SESSION_TOOL_NOT_ALLOWED" | "SESSION_CALL_LIMIT_EXCEEDED"
  | "SESSION_SPEND_LIMIT_EXCEEDED" | "SESSION_PROOF_INVALID"
  | "SESSION_REQUIRED" | "SESSION_SCOPE_ESCALATION";
export type SessionChargeResult =
  | { ok: true; record: SessionKeyRecord }
  | { ok: false; reason: SessionDenyReason };

const lc = (a: string) => getAddress(a).toLowerCase();

export class SessionKeyStore {
  private sessions = new Map<string, SessionKeyRecord>();

  create(input: Omit<SessionKeyRecord, "id" | "callsUsed" | "spentAtomic" | "revoked" | "createdAt">):
      SessionKeyRecord {
    const record: SessionKeyRecord = {
      ...input,
      id: `sess-${randomUUID()}`,
      agent: getAddress(input.agent),
      sessionKey: getAddress(input.sessionKey),
      allowedSellers: input.allowedSellers.map(a => getAddress(a)),
      callsUsed: 0,
      spentAtomic: 0n,
      revoked: false,
      createdAt: Date.now(),
    };
    this.sessions.set(record.id, record);
    return record;
  }
  get(id: string): SessionKeyRecord | null { return this.sessions.get(id) ?? null; }
  list(agent?: string): SessionKeyRecord[] {
    return [...this.sessions.values()]
      .filter(r => !agent || lc(r.agent) === lc(agent))
      .sort((a, b) => a.createdAt - b.createdAt);
  }
  /** Instant revocation; returns false when unknown/already revoked. */
  revoke(id: string): boolean {
    const r = this.sessions.get(id);
    if (!r || r.revoked) return false;
    r.revoked = true;
    return true;
  }
  /**
   * Implicit session detection: only a live (non-revoked, unexpired)
   * registration counts. Revoked/expired records are ignored so a key
   * re-issued after revocation resolves to the active policy, never to
   * a stale one.
   */
  findBySessionKey(address: string, now = Date.now()): SessionKeyRecord | null {
    const target = lc(address);
    let active: SessionKeyRecord | null = null;
    for (const r of this.sessions.values()) {
      if (lc(r.sessionKey) !== target || r.revoked || now >= r.expiresAt) continue;
      if (!active || r.createdAt > active.createdAt) active = r;
    }
    return active;
  }
  /** Live registration for a session key, if any (duplicate-issuance check). */
  findActiveBySessionKey(address: string, now = Date.now()): SessionKeyRecord | null {
    return this.findBySessionKey(address, now);
  }

  /**
   * Validate scope and charge one call + amount atomically. Synchronous
   * check-and-charge means concurrent payments cannot over-commit the
   * call/spend budgets (same pattern as NonceStore.consume).
   */
  validateAndCharge(input: {
    id: string; agent: string; seller: string;
    toolCandidates: string[]; amountAtomic: bigint; now?: number;
  }): SessionChargeResult {
    const now = input.now ?? Date.now();
    const r = this.sessions.get(input.id);
    if (!r) return { ok: false, reason: "SESSION_NOT_FOUND" };
    if (r.revoked) return { ok: false, reason: "SESSION_REVOKED" };
    if (now >= r.expiresAt) return { ok: false, reason: "SESSION_EXPIRED" };
    if (lc(r.agent) !== lc(input.agent)) return { ok: false, reason: "SESSION_AGENT_MISMATCH" };
    if (r.allowedSellers.length > 0 &&
        !r.allowedSellers.some(s => lc(s) === lc(input.seller)))
      return { ok: false, reason: "SESSION_SELLER_NOT_ALLOWED" };
    if (r.allowedTools.length > 0 &&
        !input.toolCandidates.some(t => r.allowedTools.includes(t)))
      return { ok: false, reason: "SESSION_TOOL_NOT_ALLOWED" };
    if (r.callsUsed + 1 > r.maxCalls) return { ok: false, reason: "SESSION_CALL_LIMIT_EXCEEDED" };
    if (r.spentAtomic + input.amountAtomic > r.maxSpendAtomic)
      return { ok: false, reason: "SESSION_SPEND_LIMIT_EXCEEDED" };
    r.callsUsed += 1;
    r.spentAtomic += input.amountAtomic;
    return { ok: true, record: r };
  }
  /** Refund a charge when the locked payment never settles. */
  refund(id: string, amountAtomic: bigint): void {
    const r = this.sessions.get(id);
    if (!r) return;
    if (r.callsUsed > 0) r.callsUsed -= 1;
    r.spentAtomic = r.spentAtomic >= amountAtomic ? r.spentAtomic - amountAtomic : 0n;
  }
}

export function publicSession(r: SessionKeyRecord): Record<string, unknown> {
  return {
    sessionId: r.id,
    agent: r.agent,
    sessionKey: r.sessionKey,
    allowedSellers: r.allowedSellers,
    allowedTools: r.allowedTools,
    maxCalls: r.maxCalls,
    callsUsed: r.callsUsed,
    maxSpendAtomic: r.maxSpendAtomic.toString(),
    spentAtomic: r.spentAtomic.toString(),
    expiresAt: new Date(r.expiresAt).toISOString(),
    revoked: r.revoked,
    createdAt: new Date(r.createdAt).toISOString(),
    onChainId: r.onChainId,
    registrationTx: r.registrationTx,
  };
}

// -------------------------------------------------------------------- HITL
export type HitlStatus = "pending" | "approved" | "rejected" | "timed_out" | "approved_failed";
export interface HitlEntry {
  id: string;
  lockId: string;
  fingerprint: string;
  payer: string;
  seller: string;
  amountAtomic: string;
  resourceUrl: string;
  tool: string | null;
  scheme: string;
  reason: "AMOUNT_THRESHOLD" | "TRUST_BAND";
  agentTrust: number | null;
  status: HitlStatus;
  createdAt: number;
  expiresAt: number;
  correlationId: string;
  decidedBy: string | null;
  decidedAt: number | null;
  decisionReason: string | null;
  settlement: Record<string, unknown> | null;
  error: string | null;
}
export interface HitlAuditEntry {
  approvalId: string;
  action: "created" | "approved" | "rejected" | "timed_out" | "approved_failed";
  actor: string;
  reason: string | null;
  ts: string;
}

export class HitlStore {
  private entries = new Map<string, HitlEntry>();
  private auditLog: HitlAuditEntry[] = [];

  create(input: Omit<HitlEntry, "id" | "status" | "decidedBy" | "decidedAt" |
      "decisionReason" | "settlement" | "error">): HitlEntry {
    const entry: HitlEntry = {
      ...input,
      id: `appr-${randomUUID()}`,
      status: "pending",
      decidedBy: null,
      decidedAt: null,
      decisionReason: null,
      settlement: null,
      error: null,
    };
    this.entries.set(entry.id, entry);
    this.audit(entry.id, "created", "gateway", entry.reason);
    return entry;
  }
  get(id: string): HitlEntry | null { return this.entries.get(id) ?? null; }
  list(status?: string): HitlEntry[] {
    return [...this.entries.values()]
      .filter(e => !status || e.status === status)
      .sort((a, b) => a.createdAt - b.createdAt);
  }
  get pendingCount(): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.status === "pending") n++;
    return n;
  }
  audit(approvalId: string, action: HitlAuditEntry["action"], actor: string,
        reason: string | null): void {
    this.auditLog.push({ approvalId, action, actor, reason, ts: new Date().toISOString() });
    if (this.auditLog.length > 5000) this.auditLog.splice(0, this.auditLog.length - 5000);
  }
  auditEntries(): HitlAuditEntry[] { return [...this.auditLog]; }

  /**
   * Atomically claim the single terminal outcome. Synchronous
   * check-and-set: an approve racing the timeout sweeper (or a reject)
   * yields exactly one winner; losers observe the terminal status.
   */
  claim(id: string, status: Exclude<HitlStatus, "pending">, actor: string,
        reason: string | null): HitlEntry | null {
    const entry = this.entries.get(id);
    if (!entry || entry.status !== "pending") return null;
    entry.status = status;
    entry.decidedBy = actor;
    entry.decidedAt = Date.now();
    entry.decisionReason = reason;
    this.audit(id, status, actor, reason);
    return entry;
  }
  /** Record a settlement failure after an approval claim (still terminal). */
  markApprovedFailed(id: string, error: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.status !== "approved") return;
    entry.status = "approved_failed";
    entry.error = error;
    this.audit(id, "approved_failed", entry.decidedBy ?? "gateway", error);
  }
}

export function publicHitl(e: HitlEntry): Record<string, unknown> {
  return {
    approvalId: e.id,
    lockId: e.lockId,
    payer: e.payer,
    seller: e.seller,
    amountAtomic: e.amountAtomic,
    resourceUrl: e.resourceUrl,
    tool: e.tool,
    scheme: e.scheme,
    reason: e.reason,
    agentTrust: e.agentTrust,
    status: e.status,
    createdAt: new Date(e.createdAt).toISOString(),
    expiresAt: new Date(e.expiresAt).toISOString(),
    correlationId: e.correlationId,
    decidedBy: e.decidedBy,
    decidedAt: e.decidedAt ? new Date(e.decidedAt).toISOString() : null,
    decisionReason: e.decisionReason,
    settlement: e.settlement,
    error: e.error,
  };
}
