import express, { type Express, type Request, type Response, type NextFunction } from "express";
import { randomUUID } from "node:crypto";
import { tokenEquals } from "./auth.js";
import type { Server as HttpServer } from "node:http";
import { isAddress, getAddress, Wallet } from "ethers";
import { loadConfig, type GatewayConfig } from "./config.js";
import {
  AcceptsSchema, PaymentPayloadSchema, decodePaymentPayload, encodeHeader,
  payloadPayer, paymentFingerprint, toolHashOf, truncatedPayload, verifyPayment,
  verifyOpenEscrow, verifySessionProof, verifySessionPayment,
  type Accepts, type PaymentPayload, type PaymentRequired, type SettlementResponse,
} from "./x402.js";
import {
  HitlStore, IdempotencyStore, SessionKeyStore, fingerprintOf, publicHitl,
  publicSession, sha256Hex, type HitlEntry, type SessionKeyRecord,
  type StoredResponse,
} from "./controls.js";
import type { Reservation } from "./guardrail.js";
import {
  createLedger, isDefinitivePreSubmitFailure, NonceStore,
  type SettlementBackend,
} from "./ledger.js";
import {
  SpendAccountant, checkPayToAllowlist, createGraphChecker, type GraphChecker,
} from "./guardrail.js";
import { Metrics } from "./metrics.js";
import { TelemetryHub } from "./telemetry.js";
import { openapiSpec } from "./openapi.js";
import { SCENARIOS, type ScenarioName } from "./simulators.js";

export interface ResourceDef {
  key: string; path: string; tool: string; description: string;
  priceAtomic: number; priceUsd: string; data: () => Record<string, unknown>;
}
export const RESOURCES: ResourceDef[] = [
  { key: "market-alpha", path: "/api/market-alpha", tool: "market_alpha",
    description: "Market alpha signal", priceAtomic: 2000, priceUsd: "0.002",
    data: () => ({ signal: "long", symbol: "ETH/USD", confidence: 0.73,
                   momentum: "positive", horizonMinutes: 60 }) },
  { key: "contract-audit", path: "/api/contract-audit", tool: "contract_audit",
    description: "Smart contract audit summary", priceAtomic: 10000, priceUsd: "0.010",
    data: () => ({ findings: [{ severity: "medium", title: "Unchecked return value" },
                               { severity: "low", title: "Missing event on admin change" }],
                   score: 82 }) },
  { key: "deep-scrape", path: "/api/deep-scrape", tool: "deep_scrape",
    description: "Deep scrape extract", priceAtomic: 5000, priceUsd: "0.005",
    data: () => ({ title: "Extracted page", wordCount: 1843,
                   summary: "Deterministic demo extract of the target page." }) },
];
export const PRICE_SPIKE_ATOMIC = 45_000_000; // $45.00

export interface GatewayDeps {
  cfg?: GatewayConfig;
  configOverrides?: Partial<GatewayConfig>;
  graphChecker?: GraphChecker;
  ledger?: SettlementBackend;
  fetchFn?: typeof fetch;
}

export interface Gateway {
  app: Express; cfg: GatewayConfig; accountant: SpendAccountant;
  ledger: SettlementBackend; metrics: Metrics; telemetry: TelemetryHub;
  nonces: NonceStore; state: { priceSpike: boolean };
  sessions: SessionKeyStore; hitl: HitlStore; idempotency: IdempotencyStore;
  attachTelemetry: (server: HttpServer) => void;
  close: () => void;
}

export interface SessionContext {
  sessionId?: string;
  sessionSignature?: string;
  /** Vault SessionPayment signature for an implicit direct-key payment. */
  sessionPaymentSignature?: string;
  sessionValidBefore?: number;
  escalationAttempt?: boolean;
}

type ProcessResult =
  | { outcome: "settled"; settlement: SettlementResponse; lockId: string }
  | { outcome: "pending"; approvalId: string; lockId: string; expiresAt: string;
      payer: string; amountAtomic: string }
  | { outcome: "blocked"; reasons: string[] }
  | { outcome: "invalid"; reasons: string[]; message: string | null; payer: string | null };

export class LockReleaseError extends Error {
  constructor(readonly lockId: string, cause: unknown) {
    super(`LOCK_RELEASE_FAILED: ${lockId}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "LockReleaseError";
  }
}

interface LockRecord {
  lockId: string;
  fingerprint: string;
  payer: string;
  seller: string;
  amountAtomic: bigint;
  scheme: "exact" | "upto";
  resourceUrl: string;
  tool: string;
  state: "active" | "held" | "settling" | "releasing" | "release_failed" |
    "settled" | "released" | "expired";
  expiresAtMs: number;
  createdAtMs: number;
  accountantReservation: Reservation;
  sessionId: string | null;
  /** Funds owner; differs from payer only for an implicit session key. */
  agent: string;
  /** Earlier of the session policy expiry and the gateway proof expiry. */
  sessionProofExpiresAtMs: number | null;
  approvalId: string | null;
  settlement: SettlementResponse | null;
  idempotencyKeyHash: string | null;
  nonce: { from: string; nonce: string } | null;
  payload: PaymentPayload;
  requirements: Accepts;
  ledgerReleased: boolean;
  accountantReleased: boolean;
  sessionRefunded: boolean;
  nonceReleased: boolean;
}

export function createGateway(deps: GatewayDeps = {}): Gateway {
  const cfg = deps.cfg ?? loadConfig(process.env, deps.configOverrides);
  const fetchFn = deps.fetchFn ?? fetch;
  const graphCheck = deps.graphChecker ?? createGraphChecker(cfg, fetchFn);
  const ledger = deps.ledger ?? createLedger(cfg);
  const accountant = new SpendAccountant(cfg);
  const metrics = new Metrics();
  const telemetry = new TelemetryHub(cfg);
  const nonces = new NonceStore();
  const escrowNonces = new NonceStore();
  const sessions = new SessionKeyStore();
  const hitl = new HitlStore();
  const idempotency = new IdempotencyStore(cfg.idempotencyTtlMs);
  const locksByFingerprint = new Map<string, LockRecord>();
  const locksById = new Map<string, LockRecord>();
  const lockCreations = new Map<string, Promise<LockOutcome>>();
  const state = { priceSpike: false };
  const startedAt = Date.now();

  const priceOf = (r: ResourceDef) =>
    r.key === "market-alpha" && state.priceSpike ? PRICE_SPIKE_ATOMIC : r.priceAtomic;

  function acceptsFor(r: ResourceDef): Accepts[] {
    const amount = String(priceOf(r));
    const base = { network: cfg.network, amount, asset: cfg.mockUsdcAddress,
                   payTo: cfg.sellerAddress, maxTimeoutSeconds: 60 };
    return [
      { ...base, scheme: "exact",
        extra: { name: "Mock USD Coin", version: "2", assetTransferMethod: "eip3009" } },
      { ...base, scheme: "upto",
        extra: { name: "Mock USD Coin", version: "2", assetTransferMethod: "voucher",
                 vault: cfg.allowanceVaultAddress, maxAmount: amount } },
    ];
  }
  function requiredFor(r: ResourceDef): PaymentRequired {
    return { x402Version: 2, error: "PAYMENT_REQUIRED",
      resource: { url: `${cfg.gatewayUrl}${r.path}`, description: r.description,
                  mimeType: "application/json" },
      accepts: acceptsFor(r) };
  }

  function blocked(correlationId: string, reasons: string[], data: Record<string, unknown>): ProcessResult {
    for (const reason of reasons) metrics.inc("aegis_guardrail_blocked_total", { reason });
    telemetry.broadcast("guardrail.blocked", correlationId, { reasons, ...data });
    return { outcome: "blocked", reasons };
  }

  type LockOutcome =
    | { kind: "locked"; lock: LockRecord }
    | { kind: "blocked"; reasons: string[] }
    | { kind: "invalid"; reasons: string[]; message: string | null; payer: string | null };

  const toolForResourceUrl = (url: string): string => {
    const r = RESOURCES.find(x => url.endsWith(x.path));
    return r ? r.tool : url;
  };
  const normalizeTool = (t: string): string => toolForResourceUrl(t);

  function sessionDenied(correlationId: string, reason: string,
                         data: Record<string, unknown>): LockOutcome {
    metrics.inc("aegis_session_denied_total", { reason });
    telemetry.broadcast("session.denied", correlationId, { reason, ...data });
    return { kind: "blocked", reasons: [reason] };
  }

  /** Recheck the policy attached to an existing lock without charging it again. */
  function sessionDenialForLock(lock: LockRecord, now = Date.now()): string | null {
    if (!lock.sessionId) return null;
    const record = sessions.get(lock.sessionId);
    if (!record) return "SESSION_NOT_FOUND";
    if (record.revoked) return "SESSION_REVOKED";
    if (now >= record.expiresAt ||
        (lock.sessionProofExpiresAtMs !== null && now >= lock.sessionProofExpiresAtMs))
      return "SESSION_EXPIRED";
    return null;
  }

  const SESSION_CHAIN_REASONS = [
    "SESSION_OK", "SESSION_NOT_FOUND", "SESSION_REVOKED", "SESSION_EXPIRED",
    "SESSION_AGENT_MISMATCH", "SESSION_SELLER_NOT_ALLOWED",
    "SESSION_TOOL_NOT_ALLOWED", "SESSION_CALL_LIMIT_EXCEEDED",
    "SESSION_SPEND_LIMIT_EXCEEDED",
  ];

  /**
   * Release a lock exactly once: ledger refund + cap/session/nonce refunds.
   * A backend release failure is deliberately not treated as a successful
   * refund. Local accounting stays reserved and the lock enters
   * release_failed so a retry or the sweeper can finish the operation.
   */
  async function releaseLock(lock: LockRecord, reason: string,
                             correlationId: string): Promise<void> {
    if (lock.state !== "active" && lock.state !== "held" &&
        lock.state !== "release_failed") return;
    const wasExpired = reason === "expired" ||
      (reason === "release_retry" && Date.now() >= lock.expiresAtMs);
    lock.state = "releasing";
    const fail = (e: unknown): never => {
      lock.state = "release_failed";
      if (!cfg.quiet) console.error(JSON.stringify({ service: "gateway",
        correlationId, event: "lock-release-failed", lockId: lock.lockId,
        detail: e instanceof Error ? e.message : String(e) }));
      metrics.inc("aegis_locks_total", { result: "release_failed", reason });
      telemetry.broadcast("payment.lock_release_failed", correlationId, {
        lockId: lock.lockId, payer: lock.payer,
        amountAtomic: lock.amountAtomic.toString(), reason });
      throw new LockReleaseError(lock.lockId, e);
    };
    try {
      if (!lock.ledgerReleased) {
        await ledger.releaseReservation(lock.lockId);
        lock.ledgerReleased = true;
      }
      if (!lock.accountantReleased) {
        await accountant.release(lock.accountantReservation);
        lock.accountantReleased = true;
      }
      if (lock.sessionId && !lock.sessionRefunded) {
        sessions.refund(lock.sessionId, lock.amountAtomic);
        lock.sessionRefunded = true;
      }
      if (lock.nonce && !lock.nonceReleased) {
        nonces.release(lock.nonce.from, lock.nonce.nonce);
        lock.nonceReleased = true;
      }
    } catch (e) {
      return fail(e);
    }
    lock.state = wasExpired ? "expired" : "released";
    metrics.inc("aegis_locks_total", { result: wasExpired ? "expired" : "released", reason });
    telemetry.broadcast("payment.lock_released", correlationId, {
      lockId: lock.lockId, payer: lock.payer, amountAtomic: lock.amountAtomic.toString(),
      reason });
  }

  /**
   * Atomic verify -> lock (upgrade 1). Cryptographic verification first
   * (garbage payloads must not poison velocity/cap state), then session
   * proof, graph guardrail, session charge, rolling-cap reservation, nonce
   * consumption and the ledger/vault fund lock. Concurrent requests for
   * the same payment fingerprint share one lock creation; an existing
   * active/held lock is returned instead of locking twice. HITL-threshold
   * payments lock in the held state and enter the approval queue.
   */
  function getOrCreateLock(
    requirements: Accepts, payload: PaymentPayload, correlationId: string,
    resourceUrl: string, opts: { tool?: string; session?: SessionContext;
                                  idempotencyKeyHash?: string | null;
                                  settleExistingOnly?: boolean;
                                  requireExactDelta?: boolean } = {},
  ): Promise<LockOutcome> {
    const fingerprint = paymentFingerprint(payload, requirements);
    const existing = locksByFingerprint.get(fingerprint);
    if (existing?.state === "releasing") {
      return Promise.resolve({ kind: "invalid", reasons: ["LOCK_RELEASE_IN_PROGRESS"],
        message: "fund lock release is already in progress", payer: existing.payer });
    }
    if (existing?.state === "release_failed") {
      const finish = () => ({ kind: "invalid" as const, reasons: ["LOCK_RELEASED"],
        message: "fund lock was released", payer: existing.payer });
      // A retry finishes the refund before creating a new lock. During
      // /settle it must never create a replacement payment.
      return releaseLock(existing, "release_retry", correlationId).then(() => {
        if (opts.settleExistingOnly) return finish();
        return getOrCreateLock(requirements, payload, correlationId, resourceUrl, opts);
      });
    }
    if (opts.settleExistingOnly && existing &&
        (existing.state === "released" || existing.state === "expired" ||
         (existing.state === "active" && Date.now() >= existing.expiresAtMs))) {
      const expired = existing.state === "expired" || Date.now() >= existing.expiresAtMs;
      const finish = () => ({ kind: "invalid" as const,
        reasons: [expired ? "LOCK_EXPIRED" : "LOCK_RELEASED"],
        message: expired ? "fund lock expired before settlement"
                         : "fund lock was released",
        payer: existing.payer });
      return existing.state === "active"
        ? releaseLock(existing, "expired", correlationId).then(finish)
        : Promise.resolve(finish());
    }
    if (existing?.state === "active" && Date.now() >= existing.expiresAtMs) {
      // Lazy expiry: refund the stale lock, then create a fresh one.
      return releaseLock(existing, "expired", correlationId)
        .then(() => getOrCreateLock(requirements, payload, correlationId, resourceUrl, opts));
    }
    if (existing && opts.requireExactDelta &&
        existing.amountAtomic !== BigInt(requirements.amount) &&
        existing.state !== "released" && existing.state !== "expired") {
      // A metering lock created via the generic facilitator must not be
      // reused to unlock a fixed-price resource at a partial delta.
      return Promise.resolve({ kind: "invalid", reasons: ["AMOUNT_MISMATCH"],
        message: `upto delta ${existing.amountAtomic} != fixed price ${requirements.amount}`,
        payer: existing.payer });
    }
    if (existing && (existing.state === "active" || existing.state === "held" ||
                     existing.state === "settled" || existing.state === "settling")) {
      if (opts.session?.sessionId && existing.sessionId !== opts.session.sessionId)
        return Promise.resolve(sessionDenied(correlationId, "SESSION_SCOPE_ESCALATION",
          { payer: existing.payer, lockId: existing.lockId }));
      // A settled lock is only an idempotent response replay. Active/held
      // locks must not remain verifiable after their session is revoked.
      if (existing.state !== "settled") {
        const denial = sessionDenialForLock(existing);
        if (denial) {
          const denied = sessionDenied(correlationId, denial,
            { payer: existing.payer, tool: existing.tool, sessionId: existing.sessionId });
          if (existing.state === "active" || existing.state === "held")
            return releaseLock(existing, "session_denied", correlationId).then(() => denied);
          return Promise.resolve(denied);
        }
      }
      return Promise.resolve({ kind: "locked", lock: existing });
    }
    const inFlight = lockCreations.get(fingerprint);
    if (inFlight) return inFlight;
    const creation = createLock(requirements, payload, correlationId, resourceUrl,
                                fingerprint, opts)
      .finally(() => lockCreations.delete(fingerprint));
    lockCreations.set(fingerprint, creation);
    return creation;
  }

  async function createLock(
    requirements: Accepts, payload: PaymentPayload, correlationId: string,
    resourceUrl: string, fingerprint: string,
    opts: { tool?: string; session?: SessionContext; idempotencyKeyHash?: string | null;
            requireExactDelta?: boolean },
  ): Promise<LockOutcome> {
    const { payer, payTo } = payloadPayer(payload);
    const tool = opts.tool ?? toolForResourceUrl(resourceUrl);
    const payToReasons = [
      ...checkPayToAllowlist(payload.accepted.payTo, requirements.payTo),
      ...checkPayToAllowlist(payTo, requirements.payTo),
    ];
    if (payToReasons.length)
      return { kind: "blocked", reasons: [...new Set(payToReasons)] };
    // blocked() telemetry/metrics for payTo are emitted by callers via
    // processPayment; createLock returns reasons uniformly.

    let escrow;
    if ("voucher" in payload.payload) {
      try {
        escrow = await ledger.getEscrow(payload.payload.voucher.escrowId);
      } catch (e) {
        const raw = e instanceof Error ? e.message : String(e);
        const code = /^[A-Z][A-Z0-9_]+/.exec(raw)?.[0] ?? "ESCROW_RPC_ERROR";
        return { kind: "invalid", reasons: [code],
                 message: "escrow lookup failed", payer };
      }
    }
    const verify = verifyPayment(payload, requirements, cfg, {
      nonceUsed: (from, nonce) => nonces.has(from, nonce), escrow,
      requireExactDelta: opts.requireExactDelta });
    metrics.inc("aegis_verify_total", { result: verify.isValid ? "valid" : "invalid" });
    telemetry.broadcast("payment.verified", correlationId, {
      isValid: verify.isValid, invalidReason: verify.invalidReason, payer: verify.payer,
      paymentPayload: truncatedPayload(payload) });
    if (!verify.isValid)
      return { kind: "invalid", reasons: [verify.invalidReason ?? "INVALID"],
               message: verify.invalidMessage, payer: verify.payer };
    const amountAtomic = verify.amountAtomic;

    // Session-key scope (upgrade 2): proof first, charge after guardrail.
    const sessionCtx = opts.session ?? {};
    if (sessionCtx.escalationAttempt)
      return sessionDenied(correlationId, "SESSION_SCOPE_ESCALATION", { payer, tool });
    let sessionRecord: SessionKeyRecord | null = null;
    let sessionAgent = payer;
    let implicitSession = false;
    let sessionPaymentSignature: string | undefined;
    if (sessionCtx.sessionId) {
      sessionRecord = sessions.get(sessionCtx.sessionId);
      if (!sessionRecord)
        return sessionDenied(correlationId, "SESSION_NOT_FOUND", { payer, tool });
      const validBefore = sessionCtx.sessionValidBefore ?? 0;
      const nowSec = Math.floor(Date.now() / 1000);
      const proofOk = validBefore > nowSec && validBefore <= nowSec + 3600 &&
        !!sessionCtx.sessionSignature && verifySessionProof(cfg, {
          agent: payer, sessionId: sessionRecord.id, seller: requirements.payTo,
          amountAtomic, tool, fingerprint, validBefore,
          sessionKey: sessionRecord.sessionKey, signature: sessionCtx.sessionSignature });
      if (!proofOk)
        return sessionDenied(correlationId, "SESSION_PROOF_INVALID",
          { payer, tool, sessionId: sessionRecord.id });
    } else {
      // A payment signed directly by a registered session key is a
      // session-key payment even without the session headers. The session
      // key is the signer, never the funds owner.
      const implicit = sessions.findBySessionKey(payer);
      if (implicit) {
        if (requirements.scheme !== "exact" || !("authorization" in payload.payload))
          return sessionDenied(correlationId, "SESSION_PROOF_INVALID", { payer, tool });
        sessionRecord = implicit;
        sessionAgent = implicit.agent;
        implicitSession = true;
        if (cfg.settlementMode === "chain") {
          // reserveSessionPayment has its own EIP-712 struct and consumes an
          // on-chain nonce. Reusing the USDC signature here would either
          // fail closed or, worse, spend the wrong account.
          const authorization = payload.payload.authorization;
          const signature = sessionCtx.sessionPaymentSignature ?? sessionCtx.sessionSignature;
          const validBefore = sessionCtx.sessionValidBefore ?? Number(authorization.validBefore);
          const proofOk = !!sessionRecord.onChainId && !!signature &&
            validBefore === Number(authorization.validBefore) && verifySessionPayment(cfg, {
              agent: sessionAgent, sessionId: sessionRecord.onChainId,
              seller: requirements.payTo, amountAtomic, tool, validBefore,
              nonce: authorization.nonce, sessionKey: sessionRecord.sessionKey, signature,
            });
          if (!proofOk)
            return sessionDenied(correlationId, "SESSION_PROOF_INVALID",
              { payer, tool, sessionId: sessionRecord.id });
          sessionPaymentSignature = signature;
        }
      } else if (cfg.sessionKeyRequired)
        return sessionDenied(correlationId, "SESSION_REQUIRED", { payer, tool });
    }

    // Graph-engine pre-flight (fail-closed unless configured otherwise).
    // Session-key signatures authorize a policy, not a different agent's
    // graph identity or spending caps.
    const graph = await graphCheck({
      agent: sessionAgent, seller: requirements.payTo,
      amountAtomic: amountAtomic.toString(), resourceUrl, correlationId });
    if (!graph.allowed)
      return { kind: "blocked",
               reasons: graph.reasons.length ? graph.reasons : ["GRAPH_GUARDRAIL_BLOCKED"] };

    // HITL step-up decision (upgrade 4): amount and/or trust band.
    const hitlReason: HitlEntry["reason"] | null =
      cfg.hitlAmountThresholdAtomic > 0 &&
        amountAtomic >= BigInt(cfg.hitlAmountThresholdAtomic) ? "AMOUNT_THRESHOLD"
      : cfg.hitlMinAgentTrust > 0 && graph.agentTrust < cfg.hitlMinAgentTrust
        ? "TRUST_BAND" : null;

    if (amountAtomic > BigInt(Number.MAX_SAFE_INTEGER))
      return { kind: "blocked", reasons: ["PER_TX_CAP_EXCEEDED"] };

    // On-chain session mirror check (chain mode) before charging locally.
    if (sessionRecord?.onChainId) {
      try {
        const chain = await ledger.checkSessionKeyOnChain(
          sessionRecord.onChainId, sessionAgent, requirements.payTo,
          toolHashOf(tool), amountAtomic);
        if (chain && !chain.ok)
          return sessionDenied(correlationId,
            SESSION_CHAIN_REASONS[chain.reason] ?? "SESSION_PROOF_INVALID",
            { payer, tool, sessionId: sessionRecord.id });
      } catch {
        return sessionDenied(correlationId, "SESSION_PROOF_INVALID",
          { payer, tool, sessionId: sessionRecord.id });
      }
    }
    // Atomic session charge (synchronous check-and-charge).
    if (sessionRecord) {
      const charge = sessions.validateAndCharge({
        id: sessionRecord.id, agent: sessionAgent, seller: requirements.payTo,
        toolCandidates: [tool, resourceUrl,
          ...RESOURCES.filter(r => r.tool === tool).map(r => r.path)],
        amountAtomic });
      if (!charge.ok)
        return sessionDenied(correlationId, charge.reason,
          { payer, tool, sessionId: sessionRecord.id });
    }
    const refundSession = () => {
      if (sessionRecord) sessions.refund(sessionRecord.id, amountAtomic);
    };
    const implicitProofExpiryMs = implicitSession && "authorization" in payload.payload
      ? Number(payload.payload.authorization.validBefore) * 1000
      : Number.POSITIVE_INFINITY;
    const sessionExpiryCapMs = sessionRecord
      ? Math.min(sessionRecord.expiresAt,
          sessionCtx.sessionValidBefore === undefined
            ? implicitProofExpiryMs : sessionCtx.sessionValidBefore * 1000)
      : null;
    if (sessionExpiryCapMs !== null && Date.now() >= sessionExpiryCapMs) {
      refundSession();
      return sessionDenied(correlationId, "SESSION_EXPIRED",
        { payer, tool, sessionId: sessionRecord?.id });
    }

    const reserve = await accountant.reserve(sessionAgent, Number(amountAtomic));
    if (!reserve.ok) { refundSession(); return { kind: "blocked", reasons: reserve.reasons }; }

    let consumedNonce: { from: string; nonce: string } | null = null;
    if ("authorization" in payload.payload) {
      const a = payload.payload.authorization;
      if (!nonces.consume(a.from, a.nonce, Number(a.validBefore) * 1000)) {
        await accountant.release(reserve.reservation);
        refundSession();
        return { kind: "invalid", reasons: ["NONCE_REPLAY"],
                 message: "nonce already used", payer };
      }
      consumedNonce = { from: a.from, nonce: a.nonce };
    }

    // Lock TTL: held (HITL) locks live for the approval window plus one
    // lock TTL to settle after approval; plain locks use the lock TTL,
    // capped by the authorization/voucher expiry.
    const validBeforeSec = "authorization" in payload.payload
      ? Number(payload.payload.authorization.validBefore)
      : Number(payload.payload.voucher.validBefore);
    const remainingMs = validBeforeSec * 1000 - Date.now();
    // The vault rejects locks outliving the authorization/voucher, so cap
    // by remaining validity with a safety margin, floored to whole seconds
    // (chain TTLs are seconds). The HITL approval window is likewise
    // capped so approval + settlement fit inside the authorization.
    const validityCapMs = Math.max(1000,
      Math.floor((remainingMs - 30_000) / 1000) * 1000);
    // Plain locks also respect the quoted maxTimeoutSeconds: a lock must
    // not outlive the settlement window the client was quoted. Held
    // (HITL) locks are the explicit exception — the approval window is
    // bounded by hitlTtlMs and the authorization validBefore instead.
    const timeoutCapMs = Math.max(1000, requirements.maxTimeoutSeconds * 1000);
    let ttlMs = hitlReason
      ? Math.min(cfg.hitlTtlMs + cfg.paymentLockTtlMs, validityCapMs)
      : Math.min(cfg.paymentLockTtlMs, validityCapMs, timeoutCapMs);
    if (sessionExpiryCapMs !== null)
      ttlMs = Math.min(ttlMs, Math.max(1, sessionExpiryCapMs - Date.now()));
    const hitlWindowMs = hitlReason
      ? Math.min(cfg.hitlTtlMs,
          Math.max(1000, ttlMs - Math.min(cfg.paymentLockTtlMs, Math.floor(ttlMs / 2))))
      : 0;
    let reserved;
    try {
      reserved = await ledger.reservePayment({
        scheme: requirements.scheme, agent: sessionAgent, seller: requirements.payTo,
        amountAtomic, ttlMs, paymentRef: "0x" + fingerprint,
        hold: hitlReason !== null,
        sessionVaultBalance: implicitSession,
        sessionPaymentSignature,
        authorization: "authorization" in payload.payload
          ? payload.payload.authorization : undefined,
        voucher: "voucher" in payload.payload ? payload.payload.voucher : undefined,
        signature: payload.payload.signature,
        sessionOnChainId: sessionRecord?.onChainId ?? null,
        toolHash: toolHashOf(tool),
      });
    } catch (e) {
      await accountant.release(reserve.reservation);
      refundSession();
      if (consumedNonce) nonces.release(consumedNonce.from, consumedNonce.nonce);
      const raw = e instanceof Error ? e.message : String(e);
      if (!cfg.quiet) console.error(JSON.stringify({ ts: new Date().toISOString(),
        service: "gateway", correlationId, event: "lock-failed", detail: raw, ttlMs, remainingMs }));
      const code = /^[A-Z][A-Z0-9_]+/.exec(raw)?.[0] ?? "LOCK_FAILED";
      metrics.inc("aegis_locks_total", { result: "failed", reason: code });
      return { kind: "invalid", reasons: [code], message: "fund lock failed", payer };
    }

    const lockCreatedAtMs = Date.now();
    const lock: LockRecord = {
      lockId: reserved.lockId, fingerprint, payer, agent: sessionAgent,
      seller: requirements.payTo, amountAtomic, scheme: requirements.scheme, resourceUrl, tool,
      state: hitlReason ? "held" : "active",
      // The TTL was calculated earlier (and the ledger reservation is
      // asynchronous), so cap the final timestamp as well. Otherwise a
      // few milliseconds of elapsed time can outlive the signed proof.
      expiresAtMs: Math.min(
        lockCreatedAtMs + ttlMs, sessionExpiryCapMs ?? Number.POSITIVE_INFINITY),
      createdAtMs: lockCreatedAtMs,
      accountantReservation: reserve.reservation,
      sessionId: sessionRecord?.id ?? null,
      sessionProofExpiresAtMs: sessionExpiryCapMs, approvalId: null, settlement: null,
      idempotencyKeyHash: opts.idempotencyKeyHash ?? null,
      nonce: consumedNonce, payload, requirements,
      ledgerReleased: false, accountantReleased: false,
      sessionRefunded: false, nonceReleased: false,
    };
    locksByFingerprint.set(fingerprint, lock);
    locksById.set(lock.lockId, lock);
    metrics.inc("aegis_locks_total",
      { result: hitlReason ? "held" : "created", scheme: requirements.scheme });
    telemetry.broadcast("payment.locked", correlationId, {
      lockId: lock.lockId, payer, seller: lock.seller,
      amountAtomic: amountAtomic.toString(), held: hitlReason !== null,
      expiresAt: new Date(lock.expiresAtMs).toISOString() });

    if (hitlReason) {
      const entry = hitl.create({
        lockId: lock.lockId, fingerprint, payer, seller: lock.seller,
        amountAtomic: amountAtomic.toString(), resourceUrl, tool,
        scheme: requirements.scheme, reason: hitlReason,
        agentTrust: graph.agentTrust,
        createdAt: Date.now(), expiresAt: Date.now() + hitlWindowMs,
        correlationId });
      lock.approvalId = entry.id;
      metrics.inc("aegis_hitl_decisions_total", { decision: "pending", reason: hitlReason });
      telemetry.broadcast("hitl.pending", correlationId, {
        approvalId: entry.id, lockId: lock.lockId, payer,
        amountAtomic: amountAtomic.toString(), reason: hitlReason,
        agentTrust: graph.agentTrust,
        expiresAt: new Date(entry.expiresAt).toISOString() });
    }
    return { kind: "locked", lock };
  }

  /** Consume a lock exactly once (upgrade 1 settle side). */
  async function settleLock(lock: LockRecord, correlationId: string): Promise<ProcessResult> {
    if (lock.state === "settled" && lock.settlement)
      return { outcome: "settled", settlement: lock.settlement, lockId: lock.lockId };
    if (lock.state === "active" || lock.state === "held") {
      const denial = sessionDenialForLock(lock);
      if (denial) {
        sessionDenied(correlationId, denial,
          { payer: lock.payer, tool: lock.tool, sessionId: lock.sessionId });
        await releaseLock(lock, "session_denied", correlationId);
        return { outcome: "blocked", reasons: [denial] };
      }
    }
    if (lock.state === "held" && lock.approvalId) {
      const entry = hitl.get(lock.approvalId);
      return { outcome: "pending", approvalId: lock.approvalId, lockId: lock.lockId,
               expiresAt: new Date(entry?.expiresAt ?? lock.expiresAtMs).toISOString(),
               payer: lock.payer, amountAtomic: lock.amountAtomic.toString() };
    }
    if (lock.state === "releasing" || lock.state === "release_failed")
      return { outcome: "invalid", reasons: ["LOCK_RELEASE_IN_PROGRESS"],
               message: `lock release is ${lock.state}`, payer: lock.payer };
    if (lock.state !== "active")
      return { outcome: "invalid",
               reasons: [lock.state === "expired" ? "LOCK_EXPIRED"
                 : lock.scheme === "exact" ? "NONCE_REPLAY" : "ALREADY_SETTLED"],
               message: `lock is ${lock.state}`, payer: lock.payer };
    if (Date.now() >= lock.expiresAtMs) {
      await releaseLock(lock, "expired", correlationId);
      return { outcome: "invalid", reasons: ["LOCK_EXPIRED"],
               message: "fund lock expired before settlement", payer: lock.payer };
    }
    // Synchronous claim: a concurrent settle observes "settling".
    lock.state = "settling";
    if (accountant.isFrozen(lock.agent)) {
      lock.state = "active";
      await releaseLock(lock, "agent_frozen", correlationId);
      return { outcome: "blocked", reasons: ["AGENT_FROZEN"] };
    }
    let settled;
    try {
      settled = await ledger.settleReservation(lock.lockId);
    } catch (e) {
      lock.state = "active";
      await releaseLock(lock, "settle_failed", correlationId);
      metrics.inc("aegis_settle_total", { result: "failed" });
      const raw = e instanceof Error ? e.message : String(e);
      if (!cfg.quiet) console.error(JSON.stringify({ ts: new Date().toISOString(),
        service: "gateway", correlationId, event: "settlement-failed", detail: raw }));
      const code = /^[A-Z][A-Z0-9_]+/.exec(raw)?.[0] ?? "SETTLEMENT_FAILED";
      return { outcome: "invalid", reasons: [code], message: "settlement failed",
               payer: lock.payer };
    }
    await accountant.commit(lock.accountantReservation);
    lock.state = "settled";
    const amount = settled.amountAtomic > 0n ? settled.amountAtomic : lock.amountAtomic;
    const settlement: SettlementResponse = {
      success: true, transaction: settled.transaction, network: cfg.network,
      amount: amount.toString(), payer: lock.payer };
    lock.settlement = settlement;
    metrics.inc("aegis_settle_total", { result: "success", scheme: lock.scheme });
    metrics.inc("aegis_locks_total", { result: "settled", scheme: lock.scheme });
    telemetry.broadcast("payment.settled", correlationId, {
      settlement, lockId: lock.lockId,
      paymentPayload: truncatedPayload(lock.payload) });
    if (lock.scheme === "upto" && "voucher" in lock.payload.payload)
      telemetry.broadcast("voucher.accumulated", correlationId, {
        escrowId: lock.payload.payload.voucher.escrowId,
        sequence: lock.payload.payload.voucher.sequence,
        cumulativeAmount: lock.payload.payload.voucher.cumulativeAmount,
        deltaAtomic: amount.toString(), settlement });
    return { outcome: "settled", settlement, lockId: lock.lockId };
  }

  /**
   * Verify -> lock -> settle (or HITL hold). A settled lock replays its
   * settlement only to the same Idempotency-Key that created it; any other
   * retry is a replay rejection, preserving nonce/sequence semantics.
   */
  async function processPayment(
    requirements: Accepts, payload: PaymentPayload, correlationId: string,
    resourceUrl: string,
    opts: { tool?: string; session?: SessionContext;
            idempotencyKeyHash?: string | null;
            settleExistingOnly?: boolean;
            requireExactDelta?: boolean } = {},
  ): Promise<ProcessResult> {
    const outcome = await getOrCreateLock(requirements, payload, correlationId,
                                          resourceUrl, opts);
    if (outcome.kind === "blocked") {
      const { payer, payTo } = payloadPayer(payload);
      return blocked(correlationId, outcome.reasons,
        { payer, presentedPayTo: payTo, quotedPayTo: requirements.payTo,
          paymentPayload: truncatedPayload(payload) });
    }
    if (outcome.kind === "invalid")
      return { outcome: "invalid", reasons: outcome.reasons,
               message: outcome.message, payer: outcome.payer };
    const lock = outcome.lock;
    if (lock.state === "settled") {
      if (opts.idempotencyKeyHash && lock.idempotencyKeyHash === opts.idempotencyKeyHash
          && lock.settlement)
        return { outcome: "settled", settlement: lock.settlement, lockId: lock.lockId };
      return { outcome: "invalid",
               reasons: [lock.scheme === "exact" ? "NONCE_REPLAY" : "SEQUENCE_REGRESSION"],
               message: "payment already settled", payer: lock.payer };
    }
    if (lock.state === "settling")
      return { outcome: "invalid", reasons: ["SETTLEMENT_IN_PROGRESS"],
               message: "settlement already in progress", payer: lock.payer };
    const result = await settleLock(lock, correlationId);
    if (result.outcome === "blocked")
      return blocked(correlationId, result.reasons, { payer: lock.payer });
    return result;
  }

  // HITL decisions (upgrade 4). claim() is the atomic exactly-one-winner
  // gate shared by approve, reject and the timeout sweeper.
  async function approveHitl(entry: HitlEntry, actor: string, reason: string | null,
                             correlationId: string): Promise<HitlEntry | null> {
    const claimed = hitl.claim(entry.id, "approved", actor, reason);
    if (!claimed) return null;
    metrics.inc("aegis_hitl_decisions_total", { decision: "approved" });
    telemetry.broadcast("hitl.approved", correlationId, {
      approvalId: entry.id, lockId: entry.lockId, decidedBy: actor, reason });
    const lock = locksById.get(entry.lockId);
    if (!lock) { hitl.markApprovedFailed(entry.id, "LOCK_NOT_FOUND"); return claimed; }
    try {
      await ledger.approveReservation(lock.lockId);
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e);
      hitl.markApprovedFailed(entry.id, raw);
      await releaseLock(lock, "hitl_approve_failed", correlationId);
      return claimed;
    }
    lock.state = "active";
    // Extend the settle window after approval, but never past the signed
    // authorization/voucher expiry (minus a settlement margin): settling
    // after validBefore can only fail on-chain.
    const authValidBeforeSec = "authorization" in lock.payload.payload
      ? Number(lock.payload.payload.authorization.validBefore)
      : Number(lock.payload.payload.voucher.validBefore);
    const expiryCapMs = Math.min(authValidBeforeSec * 1000 - 5_000,
      lock.sessionProofExpiresAtMs ?? Number.POSITIVE_INFINITY);
    lock.expiresAtMs = Math.min(
      Math.max(lock.expiresAtMs, Date.now() + cfg.paymentLockTtlMs), expiryCapMs);
    const result = await settleLock(lock, correlationId);
    if (result.outcome === "settled") {
      claimed.settlement = { ...result.settlement };
    } else {
      hitl.markApprovedFailed(entry.id,
        result.outcome === "pending" ? "STILL_PENDING" : result.reasons.join(","));
    }
    return claimed;
  }

  async function rejectHitl(entry: HitlEntry, actor: string, reason: string | null,
                            correlationId: string, timeout = false): Promise<HitlEntry | null> {
    const claimed = hitl.claim(entry.id, timeout ? "timed_out" : "rejected", actor, reason);
    if (!claimed) return null;
    metrics.inc("aegis_hitl_decisions_total",
      { decision: timeout ? "timed_out" : "rejected" });
    telemetry.broadcast(timeout ? "hitl.timeout" : "hitl.rejected", correlationId, {
      approvalId: entry.id, lockId: entry.lockId, decidedBy: actor, reason });
    const lock = locksById.get(entry.lockId);
    if (lock) await releaseLock(lock, timeout ? "hitl_timeout" : "hitl_rejected", correlationId);
    return claimed;
  }

  /** Background sweeper: HITL timeouts auto-reject/refund; stale locks expire. */
  async function sweepExpired(): Promise<void> {
    const now = Date.now();
    for (const entry of hitl.list("pending"))
      if (entry.expiresAt <= now)
        await rejectHitl(entry, "system", "approval window expired",
                         entry.correlationId, true);
    for (const lock of [...locksById.values()]) {
      if (lock.state === "release_failed") {
        try { await releaseLock(lock, "release_retry", "sweeper"); }
        catch { /* releaseLock records the failure; retry on a later sweep. */ }
      } else if ((lock.state === "active" || lock.state === "held") &&
                 lock.expiresAtMs <= now) {
        try { await releaseLock(lock, "expired", "sweeper"); }
        catch { /* Keep the failed lock for the next retry. */ }
      }
    }
    // Bound lock-record memory: drop terminal records past the idempotency
    // horizon (settled records must outlive replay checks within it).
    for (const [fp, lock] of locksByFingerprint)
      if ((lock.state === "settled" || lock.state === "released" || lock.state === "expired")
          && lock.createdAtMs + cfg.idempotencyTtlMs <= now) {
        locksByFingerprint.delete(fp);
        locksById.delete(lock.lockId);
      }
  }
  const sweeper = setInterval(() => {
    void sweepExpired().catch((e) => {
      if (!cfg.quiet) console.error(JSON.stringify({ service: "gateway",
        event: "sweeper-failed", detail: e instanceof Error ? e.message : String(e) }));
    });
  }, cfg.hitlSweepMs);
  sweeper.unref?.();


  const app = express();
  app.disable("x-powered-by");

  // Per-IP fixed-window rate limiting. Sensitive buckets (facilitator,
  // escrow-open, MCP, admin/chaos) get a tighter budget than reads/paid
  // APIs. In-memory and per-instance: a shared limiter belongs at the
  // reverse proxy in production (see docs/SECURITY_AUDIT.md).
  const rateBuckets = new Map<string, { windowStart: number; count: number }>();
  const SENSITIVE = [/^\/verify$/, /^\/settle$/, /^\/escrows$/, /^\/mcp$/,
                     /^\/admin\//, /^\/chaos\//, /^\/api\/chaos\//];
  function rateLimited(req: Request): boolean {
    const sensitive = SENSITIVE.some(r => r.test(req.path));
    const limit = sensitive ? cfg.sensitiveRateLimitPerMin : cfg.rateLimitPerMin;
    if (limit <= 0) return false;
    const now = Date.now();
    const key = `${req.ip ?? "unknown"}:${sensitive ? "s" : "g"}`;
    let bucket = rateBuckets.get(key);
    if (!bucket || now - bucket.windowStart >= 60_000) {
      bucket = { windowStart: now, count: 0 };
      rateBuckets.set(key, bucket);
      if (rateBuckets.size > 10_000) {
        for (const [k, b] of rateBuckets)
          if (now - b.windowStart >= 60_000) rateBuckets.delete(k);
      }
    }
    bucket.count++;
    return bucket.count > limit;
  }

  // Metrics route label allowlist: arbitrary 404 paths must not create
  // unbounded label cardinality (memory DoS via unique URLs).
  const KNOWN_ROUTES = new Set([
    "/health", "/supported", "/verify", "/settle", "/mcp", "/escrows",
    "/metrics", "/openapi.json", "/api/chaos/price-spike",
    "/admin/freeze", "/admin/unfreeze", "/admin/settle-batch", "/admin/state",
    "/admin/session-keys", "/admin/session-keys/:id", "/admin/session-keys/:id/revoke",
    "/admin/approvals", "/admin/approvals/audit", "/admin/approvals/:id",
    "/admin/approvals/:id/approve", "/admin/approvals/:id/reject",
    ...RESOURCES.map(r => r.path),
    ...Object.keys(SCENARIOS).map(n => `/chaos/${n}`),
  ]);

  // CORS + correlation IDs + structured logs + latency metrics.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const presentedCid = req.headers["x-correlation-id"];
    const correlationId = typeof presentedCid === "string" &&
        /^[A-Za-z0-9._-]{1,64}$/.test(presentedCid) ? presentedCid : randomUUID();
    (req as Request & { correlationId: string }).correlationId = correlationId;
    res.setHeader("x-correlation-id", correlationId);
    res.setHeader("Vary", "Origin");
    const origin = req.headers.origin;
    if (origin && cfg.corsOrigins.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Headers",
        "content-type,x-admin-token,x-correlation-id,PAYMENT-SIGNATURE,Prefer," +
        "Idempotency-Key,x-session-id,x-session-signature,x-session-payment-signature,x-session-valid-before," +
        "x-approver-id,x-approver-token");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
      res.setHeader("Access-Control-Expose-Headers",
        "PAYMENT-REQUIRED,PAYMENT-RESPONSE,x-correlation-id,Idempotent-Replay");
    }
    if (req.method === "OPTIONS") { res.status(204).end(); return; }
    if (rateLimited(req)) {
      metrics.inc("aegis_rate_limited_total");
      res.status(429).json({ error: "RATE_LIMITED", correlationId });
      return;
    }
    const start = process.hrtime.bigint();
    res.on("finish", () => {
      const secs = Number(process.hrtime.bigint() - start) / 1e9;
      metrics.observeLatency(secs);
      const normalized = req.path
        .replace(/^\/admin\/approvals\/[^/]+\/(approve|reject)$/, "/admin/approvals/:id/$1")
        .replace(/^\/admin\/approvals\/[^/]+$/, "/admin/approvals/:id")
        .replace(/^\/admin\/session-keys\/[^/]+\/revoke$/, "/admin/session-keys/:id/revoke")
        .replace(/^\/admin\/session-keys\/[^/]+$/, "/admin/session-keys/:id");
      const route = KNOWN_ROUTES.has(normalized) ? normalized : "other";
      const method = ["GET", "POST", "DELETE", "OPTIONS"].includes(req.method) ? req.method : "OTHER";
      metrics.inc("aegis_http_requests_total",
        { method, route, status: String(res.statusCode) });
      if (!cfg.quiet)
        console.log(JSON.stringify({ ts: new Date().toISOString(), service: "gateway",
          correlationId, method: req.method, path: route,
          status: res.statusCode, durationMs: Math.round(secs * 1000) }));
    });
    next();
  });
  app.use(express.json({ limit: "256kb" }));
  const cid = (req: Request) => (req as Request & { correlationId: string }).correlationId;

  const adminOnly = (req: Request, res: Response, next: NextFunction) => {
    if (!tokenEquals(req.headers["x-admin-token"] as string | undefined, cfg.adminToken)) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "bad or missing x-admin-token" });
      return;
    }
    next();
  };

  /** HITL decisions: admin token, plus approver token when configured. */
  const approverOnly = (req: Request, res: Response, next: NextFunction) => {
    if (!tokenEquals(req.headers["x-admin-token"] as string | undefined, cfg.adminToken)) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "bad or missing x-admin-token" });
      return;
    }
    if (cfg.approverToken &&
        !tokenEquals(req.headers["x-approver-token"] as string | undefined, cfg.approverToken)) {
      res.status(401).json({ error: "UNAUTHORIZED_APPROVER",
                             message: "bad or missing x-approver-token" });
      return;
    }
    next();
  };
  const approverId = (req: Request): string => {
    const presented = (req.headers["x-approver-id"] as string | undefined) ??
      (typeof req.body?.approver === "string" ? req.body.approver : undefined);
    return presented && /^[A-Za-z0-9._@-]{1,64}$/.test(presented) ? presented : "admin";
  };

  const ESCALATION_FIELDS = ["allowedTools", "allowedSellers", "maxCalls",
    "maxSpend", "maxSpendAtomic", "sessionScope", "scope"];
  function sessionContextFrom(req: Request, body?: Record<string, unknown>): SessionContext {
    const escalationAttempt = !!body && ESCALATION_FIELDS.some(f => f in body) ||
      req.headers["x-session-scope"] !== undefined;
    const sessionId = (req.headers["x-session-id"] as string | undefined) ??
      (typeof body?.sessionId === "string" ? body.sessionId : undefined);
    const sessionSignature = (req.headers["x-session-signature"] as string | undefined) ??
      (typeof body?.sessionSignature === "string" ? body.sessionSignature : undefined);
    const sessionPaymentSignature =
      (req.headers["x-session-payment-signature"] as string | undefined) ??
      (typeof body?.sessionPaymentSignature === "string" ? body.sessionPaymentSignature : undefined);
    const rawValidBefore = req.headers["x-session-valid-before"] ?? body?.sessionValidBefore;
    const sessionValidBefore = rawValidBefore !== undefined
      ? Number(rawValidBefore) : undefined;
    return { sessionId, sessionSignature, sessionPaymentSignature,
             sessionValidBefore: Number.isFinite(sessionValidBefore)
               ? sessionValidBefore : undefined,
             escalationAttempt };
  }

  function idempotencyKeyFrom(req: Request, body?: Record<string, unknown>):
      { key: string | null; malformed: boolean } {
    const raw = (req.headers["idempotency-key"] as string | undefined) ??
      body?.idempotencyKey;
    if (raw === undefined) return { key: null, malformed: false };
    // A present-but-malformed key is a client error (400), never silently
    // ignored: ignoring it would execute a payment the client believed
    // was idempotency-protected.
    if (typeof raw !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(raw))
      return { key: null, malformed: true };
    return { key: raw, malformed: false };
  }
  function sendStored(res: Response, stored: StoredResponse, replayed = false): void {
    for (const [k, v] of Object.entries(stored.headers ?? {}))
      if (v !== undefined) res.setHeader(k, v);
    if (replayed) res.setHeader("Idempotent-Replay", "true");
    res.status(stored.status).json(stored.body);
  }
  /**
   * Idempotency-Key handling (upgrade 1): same key+payload replays the
   * stored response without re-charging; same key+different payload is a
   * 409; concurrent same-key requests share one execution.
   */
  async function withIdempotency(
    req: Request, res: Response, scope: string, fingerprintData: unknown,
    body: Record<string, unknown> | undefined,
    fn: (idempotencyKeyHash: string | null) =>
      Promise<{ response: StoredResponse; store?: boolean }>,
  ): Promise<void> {
    const { key, malformed } = idempotencyKeyFrom(req, body);
    if (malformed) {
      res.status(400).json({ error: "INVALID_IDEMPOTENCY_KEY",
        message: "Idempotency-Key must match ^[A-Za-z0-9._:-]{1,128}$",
        correlationId: cid(req) });
      return;
    }
    if (!key) { sendStored(res, (await fn(null)).response); return; }
    const outcome = await idempotency.execute(scope, key,
      fingerprintOf(fingerprintData), () => fn(sha256Hex(key)));
    if (outcome.kind === "conflict") {
      metrics.inc("aegis_idempotency_total", { result: "conflict", scope });
      telemetry.broadcast("idempotency.conflict", cid(req), { scope });
      res.status(409).json({ error: "IDEMPOTENCY_KEY_CONFLICT",
        message: "Idempotency-Key already used with a different payload",
        correlationId: cid(req) });
      return;
    }
    metrics.inc("aegis_idempotency_total",
      { result: outcome.kind === "replayed" ? "replayed" : "executed", scope });
    sendStored(res, outcome.response, outcome.kind === "replayed");
  }

  app.get("/health", (_req, res) => res.json({
    status: "ok", service: "gateway", network: cfg.network, chainId: cfg.chainId,
    settlementMode: cfg.settlementMode,
    priceSpike: state.priceSpike, uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    locksActive: [...locksById.values()]
      .filter(l => l.state === "active" || l.state === "held").length,
    hitlPending: hitl.pendingCount,
  }));

  app.get("/supported", (_req, res) => res.json({
    kinds: [
      { x402Version: 2, scheme: "exact", network: cfg.network,
        extra: { name: "Mock USD Coin", version: "2", assetTransferMethod: "eip3009" } },
      { x402Version: 2, scheme: "upto", network: cfg.network,
        extra: { name: "Mock USD Coin", version: "2", assetTransferMethod: "voucher",
                 vault: cfg.allowanceVaultAddress } },
    ],
    extensions: [],
    signers: { [cfg.network]: [cfg.operatorAddress] },
  }));

  function parseFacilitatorBody(req: Request, res: Response) {
    const payload = PaymentPayloadSchema.safeParse(req.body?.paymentPayload);
    const requirements = AcceptsSchema.safeParse(req.body?.paymentRequirements);
    if (!payload.success || !requirements.success) {
      res.status(400).json({ error: "INVALID_REQUEST",
        message: [...(payload.success ? [] : payload.error.issues),
                  ...(requirements.success ? [] : requirements.error.issues)]
          .map(i => `${i.path.join(".")}: ${i.message}`).join("; ") });
      return null;
    }
    return { payload: payload.data, requirements: requirements.data };
  }

  app.post("/verify", async (req, res) => {
    const parsed = parseFacilitatorBody(req, res);
    if (!parsed) return;
    await withIdempotency(req, res, "verify",
      { paymentPayload: parsed.payload, paymentRequirements: parsed.requirements,
        sessionId: req.body?.sessionId ?? req.headers["x-session-id"] ?? null },
      req.body, async (idempotencyKeyHash) => {
        // /verify creates the fund lock (upgrade 1); /settle consumes it.
        const outcome = await getOrCreateLock(parsed.requirements, parsed.payload,
          cid(req), parsed.payload.resource.url,
          { session: sessionContextFrom(req, req.body), idempotencyKeyHash });
        if (outcome.kind === "locked") {
          const lock = outcome.lock;
          if (lock.state === "settled")
            return { response: { status: 200, body: {
              isValid: false,
              invalidReason: lock.scheme === "exact" ? "NONCE_REPLAY" : "SEQUENCE_REGRESSION",
              invalidMessage: "payment already settled", payer: lock.payer,
              extensions: {}, extra: { lockId: lock.lockId } } } };
          // Held (HITL) verify results are not stored for replay: a retry
          // with the same key after the approval decision must observe
          // the terminal outcome, not the stale pending state.
          return { store: lock.state !== "held", response: { status: 200, body: {
            isValid: true, invalidReason: null, invalidMessage: null,
            payer: lock.payer, extensions: {},
            extra: { lockId: lock.lockId,
                     lockExpiresAt: new Date(lock.expiresAtMs).toISOString(),
                     amountAtomic: lock.amountAtomic.toString(),
                     hitlPending: lock.state === "held",
                     approvalId: lock.approvalId } } } };
        }
        if (outcome.kind === "blocked") {
          for (const reason of outcome.reasons)
            metrics.inc("aegis_guardrail_blocked_total", { reason });
          telemetry.broadcast("guardrail.blocked", cid(req),
            { reasons: outcome.reasons, payer: payloadPayer(parsed.payload).payer });
          return { response: { status: 200, body: {
            isValid: false, invalidReason: outcome.reasons[0] ?? "BLOCKED",
            invalidMessage: `guardrail blocked: ${outcome.reasons.join(", ")}`,
            payer: payloadPayer(parsed.payload).payer, extensions: {}, extra: {} } } };
        }
        return { response: { status: 200, body: {
          isValid: false, invalidReason: outcome.reasons[0] ?? "INVALID",
          invalidMessage: outcome.message, payer: outcome.payer,
          extensions: {}, extra: {} } } };
      });
  });

  app.post("/settle", async (req, res) => {
    const parsed = parseFacilitatorBody(req, res);
    if (!parsed) return;
    await withIdempotency(req, res, "settle",
      { paymentPayload: parsed.payload, paymentRequirements: parsed.requirements,
        sessionId: req.body?.sessionId ?? req.headers["x-session-id"] ?? null },
      req.body, async (idempotencyKeyHash) => {
        const result = await processPayment(parsed.requirements, parsed.payload,
          cid(req), parsed.payload.resource.url,
          { session: sessionContextFrom(req, req.body), idempotencyKeyHash,
            settleExistingOnly: true });
        if (result.outcome === "settled")
          return { response: { status: 200, body: {
            success: true, transaction: result.settlement.transaction,
            network: cfg.network, amount: result.settlement.amount,
            payer: result.settlement.payer, errorReason: null,
            errorMessage: null,
            extensions: { lockId: result.lockId } } } };
        if (result.outcome === "pending")
          return { store: false, response: { status: 202, body: {
            success: false, transaction: null, network: cfg.network,
            amount: result.amountAtomic, payer: result.payer,
            errorReason: "APPROVAL_REQUIRED",
            errorMessage: "payment held for human approval",
            extensions: { approvalId: result.approvalId, lockId: result.lockId,
                          status: "pending_approval", expiresAt: result.expiresAt } } } };
        metrics.inc("aegis_settle_total", { result: "failed" });
        return { response: { status: 200, body: {
          success: false, transaction: null, network: cfg.network, amount: null,
          payer: result.outcome === "invalid" ? result.payer
            : payloadPayer(parsed.payload).payer,
          errorReason: result.reasons[0] ?? "FAILED",
          errorMessage: result.outcome === "invalid" ? result.message
            : `guardrail blocked: ${result.reasons.join(", ")}`,
          extensions: {} } } };
      });
  });

  // Paid APIs.
  for (const resource of RESOURCES) {
    app.get(resource.path, async (req, res) => {
      const required = requiredFor(resource);
      const signatureHeader = req.headers["payment-signature"];
      if (!signatureHeader) {
        telemetry.broadcast("payment.required", cid(req), { paymentRequired: required });
        res.status(402).setHeader("PAYMENT-REQUIRED", encodeHeader(required)).json(required);
        return;
      }
      let payload: PaymentPayload;
      try { payload = decodePaymentPayload(String(signatureHeader)); }
      catch (e) {
        res.status(400).json({ error: "INVALID_PAYMENT_HEADER",
          message: e instanceof Error ? e.message : String(e), correlationId: cid(req) });
        return;
      }
      const requirements = required.accepts.find(a => a.scheme === payload.accepted.scheme)!;
      await withIdempotency(req, res, `paid:${resource.path}`,
        { paymentPayload: payload, paymentRequirements: requirements,
          sessionId: req.headers["x-session-id"] ?? null },
        undefined, async (idempotencyKeyHash) => {
          const result = await processPayment(requirements, payload, cid(req),
            required.resource.url,
            { tool: resource.tool, session: sessionContextFrom(req),
              idempotencyKeyHash, requireExactDelta: true });
          if (result.outcome === "blocked")
            return { response: { status: 403, body: {
              error: "GUARDRAIL_BLOCKED", reasons: result.reasons,
              correlationId: cid(req) } } };
          if (result.outcome === "invalid")
            return { response: { status: 402,
              headers: { "PAYMENT-REQUIRED": encodeHeader(required) },
              body: { ...required, error: result.reasons[0],
                      message: result.message, correlationId: cid(req) } } };
          if (result.outcome === "pending")
            return { store: false, response: { status: 202, body: {
              error: "APPROVAL_REQUIRED", approvalId: result.approvalId,
              lockId: result.lockId, amountAtomic: result.amountAtomic,
              expiresAt: result.expiresAt, correlationId: cid(req) } } };
          return { response: { status: 200,
            headers: { "PAYMENT-RESPONSE": encodeHeader(result.settlement) },
            body: { resource: resource.key, data: resource.data(),
                    settlement: result.settlement, lockId: result.lockId,
                    correlationId: cid(req) } } };
        });
    });
  }

  // Price-spike chaos switch. Explicit set-state is preferred
  // (?state=on|off, or POST {priceSpike: boolean} / {state: "on"|"off"})
  // so simulators never blind-toggle a state another run left behind;
  // a bare GET keeps the legacy toggle behaviour.
  const priceSpikeHandler = (req: Request, res: Response) => {
    const raw = (typeof req.query.state === "string" ? req.query.state : undefined) ??
      (typeof req.body?.state === "string" ? req.body.state : undefined) ??
      (typeof req.body?.priceSpike === "boolean"
        ? (req.body.priceSpike ? "on" : "off") : undefined);
    if (raw !== undefined && !["on", "off", "true", "false"].includes(raw)) {
      res.status(400).json({ error: "INVALID_STATE",
        message: "state must be on|off" });
      return;
    }
    state.priceSpike = raw === undefined ? !state.priceSpike
      : raw === "on" || raw === "true";
    if (!cfg.quiet) console.log(JSON.stringify({ ts: new Date().toISOString(),
      service: "gateway", correlationId: cid(req), event: "price-spike-set",
      priceSpike: state.priceSpike }));
    res.json({ priceSpike: state.priceSpike,
               marketAlphaAmountAtomic: String(priceOf(RESOURCES[0])) });
  };
  app.get("/api/chaos/price-spike", adminOnly, priceSpikeHandler);
  app.post("/api/chaos/price-spike", adminOnly, priceSpikeHandler);

  // MCP JSON-RPC 2.0.
  app.post("/mcp", async (req, res) => {
    const { jsonrpc, id, method, params } = req.body ?? {};
    if (jsonrpc !== "2.0" || typeof method !== "string") {
      res.status(400).json({ jsonrpc: "2.0", id: id ?? null,
        error: { code: -32600, message: "Invalid Request" } });
      return;
    }
    const reply = (result: unknown) => res.json({ jsonrpc: "2.0", id: id ?? null, result });
    if (method === "initialize") {
      reply({ protocolVersion: params?.protocolVersion ?? "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "aegisgraph-gateway", version: "0.1.0" } });
      return;
    }
    if (method === "notifications/initialized") { res.status(202).end(); return; }
    if (method === "tools/list") {
      reply({ tools: RESOURCES.map(r => ({
        name: r.tool, description: r.description,
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        _meta: { x402: { priceUsd: r.priceUsd, schemes: ["exact", "upto"],
                         network: cfg.network, endpoint: r.path } },
      })) });
      return;
    }
    if (method === "tools/call") {
      const resource = RESOURCES.find(r => r.tool === params?.name);
      if (!resource) {
        res.json({ jsonrpc: "2.0", id: id ?? null,
          error: { code: -32602, message: `unknown tool: ${params?.name}` } });
        return;
      }
      const required = requiredFor(resource);
      const paymentSignature = params?._meta?.paymentSignature;
      if (!paymentSignature) {
        telemetry.broadcast("payment.required", cid(req), { paymentRequired: required });
        reply({ isError: true,
          content: [{ type: "text", text: "Payment required (x402). Retry with params._meta.paymentSignature." }],
          structuredContent: { paymentRequired: required } });
        return;
      }
      let payload: PaymentPayload;
      try { payload = decodePaymentPayload(String(paymentSignature)); }
      catch (e) {
        reply({ isError: true,
          content: [{ type: "text", text: `Invalid paymentSignature: ${e instanceof Error ? e.message : e}` }],
          structuredContent: { paymentRequired: required } });
        return;
      }
      const requirements = required.accepts.find(a => a.scheme === payload.accepted.scheme)!;
      const meta = (params?._meta ?? {}) as Record<string, unknown>;
      await withIdempotency(req, res, `mcp:${resource.tool}`,
        { paymentPayload: payload, paymentRequirements: requirements,
          sessionId: meta.sessionId ?? req.headers["x-session-id"] ?? null },
        { idempotencyKey: meta.idempotencyKey }, async (idempotencyKeyHash) => {
          const result = await processPayment(requirements, payload, cid(req),
            required.resource.url,
            { tool: resource.tool,
              session: sessionContextFrom(req, meta),
              idempotencyKeyHash, requireExactDelta: true });
          const rpc = (resultBody: unknown, store = true) => ({
            store, response: { status: 200,
              body: { jsonrpc: "2.0", id: id ?? null, result: resultBody } } });
          if (result.outcome === "settled")
            return rpc({ isError: false,
              content: [{ type: "text", text: JSON.stringify(resource.data()) }],
              structuredContent: { data: resource.data(),
                                   settlement: result.settlement,
                                   lockId: result.lockId } });
          if (result.outcome === "pending")
            return rpc({ isError: true,
              content: [{ type: "text",
                text: `APPROVAL_REQUIRED: approval ${result.approvalId} pending` }],
              structuredContent: { approvalRequired: {
                approvalId: result.approvalId, lockId: result.lockId,
                amountAtomic: result.amountAtomic, expiresAt: result.expiresAt } } },
              false);
          return rpc({ isError: true,
            content: [{ type: "text",
              text: `${result.outcome}: ${result.reasons.join(", ")}` }],
            structuredContent: { paymentRequired: required, reasons: result.reasons } });
        });
      return;
    }
    res.json({ jsonrpc: "2.0", id: id ?? null,
      error: { code: -32601, message: `Method not found: ${method}` } });
  });

  // Chaos simulators (run in-process against this gateway's own HTTP API).
  for (const name of Object.keys(SCENARIOS) as ScenarioName[]) {
    app.post(`/chaos/${name}`, adminOnly, async (req, res) => {
      try {
        // Never trust the Host header to aim simulator traffic (it carries
        // the admin token): only loopback hosts are honoured, else dial
        // our own configured port.
        const host = String(req.headers.host ?? "");
        const hostname = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
        const baseUrl = ["localhost", "127.0.0.1", "::1"].includes(hostname)
          ? `http://${host}` : `http://127.0.0.1:${cfg.port}`;
        const report = await SCENARIOS[name]({ baseUrl, cfg, fetchFn });
        telemetry.broadcast("chaos.report", cid(req), { report });
        res.json(report);
      } catch (e) {
        if (!cfg.quiet) console.error(JSON.stringify({ service: "gateway",
          correlationId: cid(req), event: "chaos-failed",
          detail: e instanceof Error ? e.message : String(e) }));
        res.status(500).json({ error: "CHAOS_FAILED",
          message: "chaos scenario failed", correlationId: cid(req) });
      }
    });
  }

  // Admin.
  async function forwardGraphFreeze(agent: string, unfreeze = false): Promise<{ forwarded: boolean; status: number | null }> {
    try {
      const r = await fetchFn(`${cfg.graphEngineUrl}/admin/${unfreeze ? "unfreeze" : "freeze"}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": cfg.adminToken },
        body: JSON.stringify({ agent }), signal: AbortSignal.timeout(cfg.graphTimeoutMs) });
      return { forwarded: r.ok, status: r.status };
    } catch { return { forwarded: false, status: null }; }
  }
  async function freezeUnfreeze(req: Request, res: Response, freeze: boolean) {
    const agent = req.body?.agent;
    if (!isAddress(agent ?? "")) { res.status(400).json({ error: "INVALID_AGENT" }); return; }
    const agentAddr = getAddress(agent);
    // Track each layer so a partial failure reports exactly what applied
    // instead of implying nothing (or everything) happened.
    let localApplied = false;
    let graphApplied = false;
    let chainApplied = false;
    let chainSkipped: string | null = null;
    let txHash: string | null = null;
    if (freeze) accountant.freeze(agentAddr); else accountant.unfreeze(agentAddr);
    localApplied = true;
    const graph = await forwardGraphFreeze(agentAddr, !freeze);
    graphApplied = graph.forwarded;
    if (cfg.settlementMode === "chain") {
      try {
        // An agent the vault does not know cannot be frozen on-chain;
        // skip the chain leg gracefully and report it rather than 502.
        if (!(await ledger.isAgentConfigured(agentAddr))) {
          chainSkipped = "AGENT_NOT_CONFIGURED";
        } else {
          txHash = freeze ? await ledger.freezeAgent(agentAddr)
                          : await ledger.unfreezeAgent(agentAddr);
          chainApplied = txHash !== null;
        }
      } catch (e) {
        const raw = e instanceof Error ? e.message : String(e);
        if (raw.includes("AGENT_NOT_CONFIGURED")) {
          chainSkipped = "AGENT_NOT_CONFIGURED";
        } else {
          if (!cfg.quiet) console.error(JSON.stringify({ service: "gateway",
            correlationId: cid(req),
            event: freeze ? "chain-freeze-failed" : "chain-unfreeze-failed",
            detail: raw }));
          res.status(502).json({
            error: freeze ? "CHAIN_FREEZE_FAILED" : "CHAIN_UNFREEZE_FAILED",
            message: freeze ? "on-chain freeze failed" : "on-chain unfreeze failed",
            agent: agentAddr, frozen: freeze,
            localApplied, graphApplied, chainApplied, chainSkipped, graph });
          return;
        }
      }
    } else {
      chainSkipped = "LOCAL_LEDGER";
    }
    telemetry.broadcast(freeze ? "agent.frozen" : "agent.unfrozen", cid(req),
      { agent: agentAddr, graph, txHash, localApplied, graphApplied, chainApplied });
    res.json({ agent: agentAddr, frozen: freeze, graph, txHash,
               onChain: txHash !== null,
               localApplied, graphApplied, chainApplied, chainSkipped });
  }
  app.post("/admin/freeze", adminOnly, (req, res) => freezeUnfreeze(req, res, true));
  app.post("/admin/unfreeze", adminOnly, (req, res) => freezeUnfreeze(req, res, false));
  app.post("/admin/settle-batch", adminOnly, async (req, res) => {
    const escrowId = String(req.body?.escrowId ?? "");
    if (!/^\d+$/.test(escrowId)) { res.status(400).json({ error: "INVALID_ESCROW_ID" }); return; }
    try {
      const result = await ledger.closeEscrow(escrowId);
      telemetry.broadcast("batch.settled", cid(req), {
        escrowId, transaction: result.transaction,
        settledAmountAtomic: result.settledAmount.toString() });
      res.json({ escrowId, success: true, transaction: result.transaction,
                 settledAmountAtomic: result.settledAmount.toString(), network: cfg.network });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!cfg.quiet) console.error(JSON.stringify({ service: "gateway",
        correlationId: cid(req), event: "settle-batch-failed", detail: msg }));
      res.status(msg.includes("ESCROW_NOT_FOUND") ? 404
        : msg.includes("ESCROW_RPC_ERROR") ? 502
        : msg.includes("ESCROW_RESERVATION_PENDING") ||
          msg.includes("ESCROW_CLOSED") ? 409 : 500)
        .json({ error: "SETTLE_BATCH_FAILED", message: "settle-batch failed" });
    }
  });
  app.get("/admin/state", adminOnly, async (_req, res) => {
    res.json({
      service: "gateway", network: cfg.network, settlementMode: cfg.settlementMode,
      priceSpike: state.priceSpike,
      caps: { perTxCapAtomic: cfg.perTxCapAtomic, hourlyCapAtomic: cfg.hourlyCapAtomic,
              dailyCapAtomic: cfg.dailyCapAtomic, velocityLimitPerMin: cfg.velocityLimitPerMin },
      spend: accountant.snapshot(),
      ledger: await ledger.snapshot(),
      counters: metrics.snapshot(),
      noncesUsed: nonces.size,
      locks: [...locksById.values()].map(l => ({
        lockId: l.lockId, payer: l.payer, agent: l.agent, seller: l.seller,
        amountAtomic: l.amountAtomic.toString(), scheme: l.scheme,
        state: l.state, tool: l.tool, sessionId: l.sessionId,
        approvalId: l.approvalId,
        expiresAt: new Date(l.expiresAtMs).toISOString() })),
      sessions: sessions.list().map(publicSession),
      approvals: { pending: hitl.pendingCount,
                   recent: hitl.list().slice(-20).map(publicHitl),
                   audit: hitl.auditEntries().slice(-50) },
      idempotencyRecords: idempotency.size,
      upgradeConfig: {
        paymentLockTtlMs: cfg.paymentLockTtlMs,
        idempotencyTtlMs: cfg.idempotencyTtlMs,
        sessionKeyRequired: cfg.sessionKeyRequired,
        hitlAmountThresholdAtomic: cfg.hitlAmountThresholdAtomic,
        hitlMinAgentTrust: cfg.hitlMinAgentTrust,
        hitlTtlMs: cfg.hitlTtlMs,
      },
      telemetryClients: telemetry.clientCount,
      recentTelemetry: telemetry.recent().slice(-20),
    });
  });


  // Session keys (upgrade 2): admin/owner issuance and revocation. The
  // policy is mirrored into AllowanceVault in chain mode; issuance fails
  // closed if the on-chain registration fails.
  app.post("/admin/session-keys", adminOnly, async (req, res) => {
    const body = req.body ?? {};
    const agent = body.agent;
    const allowedSellers = body.allowedSellers ?? [];
    const allowedTools = body.allowedTools ?? body.allowedResources ?? [];
    const maxCalls = Number(body.maxCalls);
    const maxSpendAtomic = body.maxSpendAtomic !== undefined
      ? (/^\d+$/.test(String(body.maxSpendAtomic)) ? BigInt(body.maxSpendAtomic) : null)
      : (typeof body.maxSpendUsd === "number" && body.maxSpendUsd > 0
          ? BigInt(Math.round(body.maxSpendUsd * 1_000_000)) : null);
    const ttlSeconds = body.ttlSeconds !== undefined ? Number(body.ttlSeconds)
      : body.expiresAt !== undefined
        ? Math.floor((typeof body.expiresAt === "number"
            ? body.expiresAt * 1000 : Date.parse(String(body.expiresAt))) / 1000)
          - Math.floor(Date.now() / 1000)
        : 3600;
    if (!isAddress(agent ?? "") ||
        (body.sessionKey !== undefined && !isAddress(body.sessionKey)) ||
        !Array.isArray(allowedSellers) || !allowedSellers.every(a => isAddress(a)) ||
        !Array.isArray(allowedTools) ||
        !allowedTools.every(t => typeof t === "string" && t.length > 0 && t.length <= 256) ||
        !Number.isInteger(maxCalls) || maxCalls <= 0 || maxCalls > 100_000 ||
        maxSpendAtomic === null || maxSpendAtomic <= 0n ||
        !Number.isFinite(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > 30 * 24 * 3600) {
      res.status(400).json({ error: "INVALID_SESSION_POLICY",
        message: "agent, maxCalls>0, maxSpendAtomic/maxSpendUsd>0, ttlSeconds within 30d required" });
      return;
    }
    // Empty seller+tool scope means UNRESTRICTED; require the caller to
    // say so explicitly so an omitted scope cannot silently mint an
    // all-powerful key. (The vault keeps empty=unrestricted semantics;
    // this guard is gateway-issuance only.)
    const unrestricted = body.unrestricted === true || body.allowUnrestricted === true;
    if (allowedSellers.length === 0 && allowedTools.length === 0 && !unrestricted) {
      res.status(400).json({ error: "INVALID_SESSION_POLICY",
        message: "allowedSellers/allowedTools are both empty (unrestricted): " +
                 "pass unrestricted:true to confirm, or scope the key" });
      return;
    }
    const generated = body.sessionKey === undefined ? Wallet.createRandom() : null;
    const sessionKey = generated ? generated.address : getAddress(body.sessionKey);
    if (getAddress(sessionKey) === getAddress(agent) ||
        getAddress(sessionKey) === cfg.operatorAddress) {
      res.status(400).json({ error: "SESSION_KEY_COLLISION",
        message: "sessionKey must differ from the agent and the operator/owner" });
      return;
    }
    if (sessions.findActiveBySessionKey(sessionKey)) {
      res.status(409).json({ error: "SESSION_KEY_DUPLICATE",
        message: "sessionKey already has a live registration" });
      return;
    }
    const expiresAtMs = Date.now() + ttlSeconds * 1000;
    let onChainId: string | null = null;
    let registrationTx: string | null = null;
    if (cfg.settlementMode === "chain") {
      try {
        const registered = await ledger.registerSessionKey({
          agent: getAddress(agent), sessionKey,
          allowedSellers: allowedSellers.map(a => getAddress(a)),
          allowedToolHashes: allowedTools.map(t => toolHashOf(normalizeTool(t))),
          maxCalls, maxSpendAtomic,
          expiresAtSec: Math.floor(expiresAtMs / 1000) });
        onChainId = registered.onChainId;
        registrationTx = registered.transaction;
      } catch (e) {
        if (!cfg.quiet) console.error(JSON.stringify({ service: "gateway",
          correlationId: cid(req), event: "session-register-failed",
          detail: e instanceof Error ? e.message : String(e) }));
        res.status(502).json({ error: "SESSION_REGISTER_FAILED",
          message: "on-chain session registration failed" });
        return;
      }
    }
    const record = sessions.create({
      agent, sessionKey, allowedSellers, allowedTools, maxCalls,
      maxSpendAtomic, expiresAt: expiresAtMs, onChainId, registrationTx });
    telemetry.broadcast("session.issued", cid(req), {
      sessionId: record.id, agent: record.agent, sessionKey: record.sessionKey,
      allowedSellers: record.allowedSellers, allowedTools: record.allowedTools,
      maxCalls, maxSpendAtomic: maxSpendAtomic.toString(), onChainId });
    res.status(201).json({ ...publicSession(record),
      // Returned exactly once, only when the gateway generated the key.
      ...(generated ? { sessionPrivateKey: generated.privateKey } : {}) });
  });
  app.get("/admin/session-keys", adminOnly, (req, res) => {
    const agent = typeof req.query.agent === "string" ? req.query.agent : undefined;
    if (agent !== undefined && !isAddress(agent)) {
      res.status(400).json({ error: "INVALID_AGENT" }); return;
    }
    res.json({ sessions: sessions.list(agent).map(publicSession) });
  });
  app.get("/admin/session-keys/:id", adminOnly, (req, res) => {
    const record = sessions.get(String(req.params.id));
    if (!record) { res.status(404).json({ error: "SESSION_NOT_FOUND" }); return; }
    res.json(publicSession(record));
  });
  const revokeSession = async (req: Request, res: Response) => {
    const record = sessions.get(String(req.params.id));
    if (!record) { res.status(404).json({ error: "SESSION_NOT_FOUND" }); return; }
    // Local revocation first (instant, fail-closed), then the chain mirror.
    const newlyRevoked = sessions.revoke(record.id);
    let txHash: string | null = null;
    if (cfg.settlementMode === "chain" && record.onChainId) {
      try { txHash = (await ledger.revokeSessionKey(record.onChainId)).transaction; }
      catch (e) {
        if (!cfg.quiet) console.error(JSON.stringify({ service: "gateway",
          correlationId: cid(req), event: "session-revoke-chain-failed",
          detail: e instanceof Error ? e.message : String(e) }));
        res.status(502).json({ error: "SESSION_REVOKE_CHAIN_FAILED",
          sessionId: record.id, revoked: true,
          message: "revoked locally; on-chain revocation failed" });
        return;
      }
    }
    telemetry.broadcast("session.revoked", cid(req),
      { sessionId: record.id, agent: record.agent, txHash });
    res.json({ ...publicSession(record), newlyRevoked, txHash });
  };
  app.post("/admin/session-keys/:id/revoke", adminOnly, revokeSession);
  app.delete("/admin/session-keys/:id", adminOnly, revokeSession);

  // HITL approval queue (upgrade 4-backend).
  app.get("/admin/approvals", adminOnly, (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    res.json({ approvals: hitl.list(status).map(publicHitl),
               pending: hitl.pendingCount });
  });
  app.get("/admin/approvals/audit", adminOnly, (_req, res) => {
    res.json({ audit: hitl.auditEntries() });
  });
  app.get("/admin/approvals/:id", adminOnly, (req, res) => {
    const entry = hitl.get(String(req.params.id));
    if (!entry) { res.status(404).json({ error: "APPROVAL_NOT_FOUND" }); return; }
    res.json(publicHitl(entry));
  });
  app.post("/admin/approvals/:id/approve", approverOnly, async (req, res) => {
    const entry = hitl.get(String(req.params.id));
    if (!entry) { res.status(404).json({ error: "APPROVAL_NOT_FOUND" }); return; }
    const reason = typeof req.body?.reason === "string" ? req.body.reason.slice(0, 512) : null;
    const decided = await approveHitl(entry, approverId(req), reason, cid(req));
    if (!decided) {
      res.status(409).json({ error: "APPROVAL_ALREADY_DECIDED",
        approval: publicHitl(entry) });
      return;
    }
    res.json(publicHitl(decided));
  });
  app.post("/admin/approvals/:id/reject", approverOnly, async (req, res) => {
    const entry = hitl.get(String(req.params.id));
    if (!entry) { res.status(404).json({ error: "APPROVAL_NOT_FOUND" }); return; }
    const reason = typeof req.body?.reason === "string" ? req.body.reason.slice(0, 512) : null;
    const decided = await rejectHitl(entry, approverId(req), reason, cid(req));
    if (!decided) {
      res.status(409).json({ error: "APPROVAL_ALREADY_DECIDED",
        approval: publicHitl(entry) });
      return;
    }
    res.json(publicHitl(decided));
  });

  // Upto escrows must exist before a voucher is signed, because the EIP-712
  // voucher binds the escrowId. Clients open the escrow here first, then
  // sign sequential cumulative vouchers against the returned id.
  //
  // Opening locks the agent's vault balance (chain mode: the operator key
  // submits openEscrow), so it requires proof of agent consent: an EIP-712
  // OpenEscrow signature by the agent (single-use nonce), or the admin
  // token for operator-initiated opens. An unauthenticated endpoint here
  // would let anyone lock any agent's balance for arbitrary sellers.
  app.post("/escrows", async (req, res) => {
    const { agent, seller, maxAmount, validBefore, nonce, signature } = req.body ?? {};
    const nowSec = Math.floor(Date.now() / 1000);
    if (!isAddress(agent ?? "") || !isAddress(seller ?? "") ||
        !/^\d+$/.test(String(maxAmount ?? "")) || BigInt(maxAmount) <= 0n ||
        !/^\d+$/.test(String(validBefore ?? "")) ||
        BigInt(validBefore) <= BigInt(nowSec) ||
        BigInt(validBefore) > BigInt(nowSec + 30 * 24 * 3600)) {
      res.status(400).json({ error: "INVALID_ESCROW_REQUEST" }); return;
    }
    const isAdmin = tokenEquals(req.headers["x-admin-token"] as string | undefined,
                                cfg.adminToken);
    if (!isAdmin) {
      const signed = typeof nonce === "string" && typeof signature === "string" &&
        verifyOpenEscrow(cfg, { agent: getAddress(agent), seller: getAddress(seller),
          maxAmount: String(maxAmount), validBefore: String(validBefore),
          nonce, signature });
      if (!signed) {
        res.status(401).json({ error: "ESCROW_UNAUTHORIZED",
          message: "agent EIP-712 OpenEscrow signature (or admin token) required" });
        return;
      }
    }
    // Frozen check BEFORE consuming the single-use nonce: a rejected
    // attempt must not burn the agent's signed authorization.
    if (accountant.isFrozen(agent)) {
      res.status(403).json({ error: "AGENT_FROZEN" }); return;
    }
    if (!isAdmin &&
        !escrowNonces.consume(getAddress(agent), nonce, Number(validBefore) * 1000)) {
      res.status(409).json({ error: "ESCROW_NONCE_REPLAY" });
      return;
    }
    try {
      const escrowId = await ledger.openEscrow(getAddress(agent), getAddress(seller),
        BigInt(maxAmount), BigInt(validBefore));
      telemetry.broadcast("voucher.accumulated", cid(req), {
        escrowId, agent: getAddress(agent), seller: getAddress(seller),
        maxAmountAtomic: String(maxAmount), settledAmountAtomic: "0" });
      res.status(201).json({ escrowId, agent: getAddress(agent),
        seller: getAddress(seller), maxAmountAtomic: String(maxAmount),
        validBefore: String(validBefore), network: cfg.network,
        settlementMode: cfg.settlementMode });
    } catch (e) {
      // Release the nonce only when the open definitively did not land
      // (local-ledger rejection, chain preflight revert, mined revert).
      // On an ambiguous chain failure the escrow may exist; releasing
      // would let the same signed request open a second escrow.
      if (!isAdmin && typeof nonce === "string" &&
          (cfg.settlementMode === "local-ledger" ||
           isDefinitivePreSubmitFailure(e)))
        escrowNonces.release(getAddress(agent), nonce);
      if (!cfg.quiet) console.error(JSON.stringify({ service: "gateway",
        correlationId: cid(req), event: "escrow-open-failed",
        detail: e instanceof Error ? e.message : String(e) }));
      res.status(502).json({ error: "ESCROW_OPEN_FAILED",
        message: "escrow open failed" });
    }
  });
  app.get("/metrics", (_req, res) => {
    res.setHeader("content-type", "text/plain; version=0.0.4; charset=utf-8");
    res.send(metrics.render(accountant.maxHourlyUtilization(), {
      aegis_locks_active: [...locksById.values()]
        .filter(l => l.state === "active" || l.state === "held").length,
      aegis_hitl_queue_depth: hitl.pendingCount,
    }));
  });
  app.get("/openapi.json", (_req, res) => res.json(openapiSpec));

  app.use((_req, res) => res.status(404).json({ error: "NOT_FOUND" }));
  app.use((err: Error & { status?: number; type?: string }, req: Request,
           res: Response, _next: NextFunction) => {
    if (!cfg.quiet) console.error(JSON.stringify({ service: "gateway",
      correlationId: cid(req), event: "request-error", detail: err.message }));
    if (err instanceof LockReleaseError) {
      res.status(502).json({ error: "LOCK_RELEASE_FAILED", lockId: err.lockId,
                             correlationId: cid(req) });
    } else if (err.type === "entity.too.large") {
      res.status(413).json({ error: "PAYLOAD_TOO_LARGE", correlationId: cid(req) });
    } else if (err.status === 400 || err instanceof SyntaxError) {
      res.status(400).json({ error: "BAD_REQUEST", message: "malformed request body",
                             correlationId: cid(req) });
    } else {
      res.status(500).json({ error: "INTERNAL", correlationId: cid(req) });
    }
  });

  return { app, cfg, accountant, ledger, metrics, telemetry, nonces, state,
           sessions, hitl, idempotency,
           attachTelemetry: (server) => { telemetry.attach(server); },
           close: () => { clearInterval(sweeper); } };
}
