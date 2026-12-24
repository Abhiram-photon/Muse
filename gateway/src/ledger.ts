import { Interface, keccak256, toUtf8Bytes, getAddress } from "ethers";
import type { GatewayConfig } from "./config.js";
import { ANVIL } from "./config.js";
import type { Authorization, Voucher, EscrowView } from "./x402.js";

export interface SettleResult { transaction: string; amountAtomic: bigint }
export interface EscrowRecord extends EscrowView { escrowId: string }

export interface ReservePaymentInput {
  scheme: "exact" | "upto";
  agent: string;
  seller: string;
  amountAtomic: bigint;
  ttlMs: number;
  /** bytes32 hex idempotency reference recorded on-chain. */
  paymentRef: string;
  hold: boolean;
  authorization?: Authorization;
  voucher?: Voucher;
  signature: string;
  sessionOnChainId?: string | null;
  /** Direct session-key payment from the registered agent's vault balance. */
  sessionVaultBalance?: boolean;
  /** EIP-712 SessionPayment signature; distinct from the USDC signature. */
  sessionPaymentSignature?: string;
  toolHash?: string;
}
export interface ReservePaymentResult {
  lockId: string;
  expiresAtMs: number;
  transaction: string | null;
}
export interface RegisterSessionInput {
  agent: string;
  sessionKey: string;
  allowedSellers: string[];
  allowedToolHashes: string[];
  maxCalls: number;
  maxSpendAtomic: bigint;
  expiresAtSec: number;
}

export interface SettlementBackend {
  readonly mode: "local-ledger" | "chain";
  getEscrow(escrowId: string): Promise<EscrowRecord | null>;
  openEscrow(agent: string, seller: string, maxAmount: bigint, validBefore: bigint): Promise<string>;
  closeEscrow(escrowId: string): Promise<SettleResult & { settledAmount: bigint }>;
  freezeAgent(agent: string): Promise<string | null>;
  unfreezeAgent(agent: string): Promise<string | null>;
  /** Chain: vault isConfigured(agent); local: always true. */
  isAgentConfigured(agent: string): Promise<boolean>;
  snapshot(): Promise<Record<string, unknown>>;
  /** Atomic verify->settle fund lock (upgrade 1). */
  reservePayment(input: ReservePaymentInput): Promise<ReservePaymentResult>;
  settleReservation(lockId: string): Promise<SettleResult>;
  releaseReservation(lockId: string): Promise<{ transaction: string | null }>;
  approveReservation(lockId: string): Promise<{ transaction: string | null }>;
  /** Session-key registry mirror (upgrade 2); local mode is a no-op id. */
  registerSessionKey(input: RegisterSessionInput):
    Promise<{ onChainId: string | null; transaction: string | null }>;
  revokeSessionKey(onChainId: string | null): Promise<{ transaction: string | null }>;
  checkSessionKeyOnChain(onChainId: string, agent: string, seller: string,
    toolHash: string, amountAtomic: bigint): Promise<{ ok: boolean; reason: number } | null>;
}

const lc = (a: string) => getAddress(a).toLowerCase();

/** Error tagged when a chain write definitively did not land (preflight
 *  revert or mined-and-reverted), as opposed to an ambiguous RPC failure
 *  where the transaction may still have been submitted/mined. */
export type DefinitiveFailure = Error & { definitivePreSubmit?: boolean };
export function isDefinitivePreSubmitFailure(e: unknown): boolean {
  return e instanceof Error &&
    (e as DefinitiveFailure).definitivePreSubmit === true;
}
function definitive(message: string): DefinitiveFailure {
  const err = new Error(message) as DefinitiveFailure;
  err.definitivePreSubmit = true;
  return err;
}

/** Deterministic in-memory ledger for zero-wiring local demo. */
export class LocalLedger implements SettlementBackend {
  readonly mode = "local-ledger" as const;
  private balances = new Map<string, bigint>();
  private escrows = new Map<string, EscrowRecord>();
  private usedNonces = new Set<string>();
  private counter = 0;
  private nextEscrow = 1n;
  private reservations = new Map<string, {
    id: string; agent: string; seller: string; amount: bigint;
    expiresAtMs: number; state: "active" | "held" | "settled" | "released";
    scheme: "exact" | "upto"; paymentRef: string; nonce?: string;
    escrowId?: string; sequence?: bigint; cumulative?: bigint;
    validBefore?: bigint;
  }>();
  private nextReservation = 1n;

  constructor(seedAtomic = 1_000_000_000n) { // 1,000 mUSDC per dev account
    for (const a of Object.values(ANVIL)) this.balances.set(lc(a), seedAtomic);
  }
  private txId(kind: string, data: string): string {
    return keccak256(toUtf8Bytes(`aegis-local-ledger:${kind}:${++this.counter}:${data}`));
  }
  async getEscrow(escrowId: string): Promise<EscrowRecord | null> {
    const e = this.escrows.get(escrowId);
    return e ? { ...e } : null;
  }
  async openEscrow(agent: string, seller: string, maxAmount: bigint, validBefore: bigint): Promise<string> {
    // Lock the funds: debit the agent now (like the vault), refund the
    // unspent remainder on close. Insufficient balance cannot open.
    const now = BigInt(Math.floor(Date.now() / 1000));
    if (maxAmount <= 0n) throw new Error("ZERO_AMOUNT");
    if (validBefore <= now || validBefore > now + 30n * 24n * 3600n)
      throw new Error("INVALID_VALID_BEFORE");
    if (!this.balances.has(lc(agent)))
      throw new Error(`AGENT_NOT_CONFIGURED: ${agent}`);
    const bal = this.balances.get(lc(agent)) ?? 0n;
    if (bal < maxAmount)
      throw new Error(`INSUFFICIENT_BALANCE: ${agent} has ${bal}, needs ${maxAmount}`);
    this.balances.set(lc(agent), bal - maxAmount);
    const id = String(this.nextEscrow++);
    this.escrows.set(id, { escrowId: id, agent: getAddress(agent), seller: getAddress(seller),
      maxAmount, settledAmount: 0n, lastSequence: 0n, validBefore, closed: false });
    return id;
  }
  async closeEscrow(escrowId: string) {
    const esc = this.escrows.get(escrowId);
    if (!esc) throw new Error(`ESCROW_NOT_FOUND: ${escrowId}`);
    if (esc.closed) throw new Error(`ESCROW_CLOSED: ${escrowId}`);
    // Mirror the vault: an escrow with a live (active/held) upto delta
    // reservation cannot close underneath it.
    for (const r of this.reservations.values())
      if (r.escrowId === escrowId && (r.state === "active" || r.state === "held"))
        throw new Error(`ESCROW_RESERVATION_PENDING: ${escrowId}`);
    esc.closed = true;
    const refund = esc.maxAmount - esc.settledAmount;
    if (refund > 0n)
      this.balances.set(lc(esc.agent), (this.balances.get(lc(esc.agent)) ?? 0n) + refund);
    return { transaction: this.txId("close", escrowId), amountAtomic: esc.settledAmount,
             settledAmount: esc.settledAmount };
  }

  async reservePayment(input: ReservePaymentInput): Promise<ReservePaymentResult> {
    // Mirror AllowanceVault reservations: duplicate paymentRef/nonce and
    // escrow-delta races are rejected, exact funds are debited (hard lock),
    // voucher deltas lock against the escrow without moving funds twice.
    const now = BigInt(Math.floor(Date.now() / 1000));
    if (input.amountAtomic <= 0n) throw new Error("ZERO_AMOUNT");
    for (const r of this.reservations.values()) {
      if (r.paymentRef === input.paymentRef && r.state !== "released")
        throw new Error(`DUPLICATE_PAYMENT_REF: ${input.paymentRef}`);
      if (input.authorization && r.nonce === input.authorization.nonce.toLowerCase() &&
          lc(r.agent) === lc(input.agent) && (r.state === "active" || r.state === "held"))
        throw new Error("AUTHORIZATION_RESERVED: nonce already locked");
      if (input.voucher && r.escrowId === input.voucher.escrowId &&
          (r.state === "active" || r.state === "held"))
        throw new Error(`ESCROW_RESERVATION_PENDING: ${input.voucher.escrowId}`);
    }
    if (input.scheme === "exact") {
      const authorization = input.authorization;
      if (!authorization) throw new Error("AUTHORIZATION_REQUIRED");
      if (BigInt(authorization.validAfter) >= now)
        throw new Error("NOT_YET_VALID");
      if (BigInt(authorization.validBefore) <= now)
        throw new Error("AUTHORIZATION_EXPIRED");
      if (!this.balances.has(lc(input.agent)))
        throw new Error(`AGENT_NOT_CONFIGURED: ${input.agent}`);
      const bal = this.balances.get(lc(input.agent)) ?? 0n;
      if (bal < input.amountAtomic)
        throw new Error(`INSUFFICIENT_BALANCE: ${input.agent} has ${bal}, needs ${input.amountAtomic}`);
      this.balances.set(lc(input.agent), bal - input.amountAtomic);
    } else {
      const v = input.voucher!;
      const esc = this.escrows.get(v.escrowId);
      if (!esc) throw new Error(`ESCROW_NOT_FOUND: ${v.escrowId}`);
      if (esc.closed) throw new Error(`ESCROW_CLOSED: ${v.escrowId}`);
      if (esc.validBefore <= now) throw new Error(`ESCROW_EXPIRED: ${v.escrowId}`);
      if (BigInt(v.validBefore) <= now) throw new Error(`VOUCHER_EXPIRED: ${v.escrowId}`);
      if (lc(esc.agent) !== lc(v.agent) || lc(esc.seller) !== lc(v.seller) ||
          lc(esc.agent) !== lc(input.agent) || lc(esc.seller) !== lc(input.seller))
        throw new Error(`ESCROW_MISMATCH: ${v.escrowId}`);
      if (BigInt(v.validBefore) > esc.validBefore)
        throw new Error("VOUCHER_EXPIRY_EXCEEDS_ESCROW: voucher validBefore exceeds escrow");
      if (BigInt(v.cumulativeAmount) > esc.maxAmount)
        throw new Error(
          `OVER_CLAIM: cumulative ${v.cumulativeAmount} exceeds escrow max ${esc.maxAmount}`);
      if (BigInt(v.sequence) !== esc.lastSequence + 1n)
        throw new Error(`SEQUENCE_REGRESSION: expected ${esc.lastSequence + 1n}, got ${v.sequence}`);
      if (BigInt(v.cumulativeAmount) - esc.settledAmount !== input.amountAtomic)
        throw new Error("CUMULATIVE_REGRESSION: delta mismatch");
    }
    const id = String(this.nextReservation++);
    const expiresAtMs = Date.now() + input.ttlMs;
    this.reservations.set(id, {
      id, agent: getAddress(input.agent), seller: getAddress(input.seller),
      amount: input.amountAtomic, expiresAtMs,
      state: input.hold ? "held" : "active", scheme: input.scheme,
      paymentRef: input.paymentRef,
      nonce: input.authorization?.nonce.toLowerCase(),
      escrowId: input.voucher?.escrowId,
      sequence: input.voucher ? BigInt(input.voucher.sequence) : undefined,
      cumulative: input.voucher ? BigInt(input.voucher.cumulativeAmount) : undefined,
      validBefore: input.scheme === "exact"
        ? BigInt(input.authorization!.validBefore)
        : BigInt(input.voucher!.validBefore),
    });
    return { lockId: id, expiresAtMs,
             transaction: this.txId("reserve", `${id}:${input.paymentRef}`) };
  }
  private reservation(lockId: string) {
    const r = this.reservations.get(lockId);
    if (!r) throw new Error(`RESERVATION_NOT_FOUND: ${lockId}`);
    return r;
  }
  async settleReservation(lockId: string): Promise<SettleResult> {
    const r = this.reservation(lockId);
    if (r.state === "held") throw new Error(`RESERVATION_HELD: ${lockId}`);
    if (r.state !== "active") throw new Error(`RESERVATION_NOT_ACTIVE: ${lockId} is ${r.state}`);
    if (Date.now() >= r.expiresAtMs) throw new Error(`LOCK_EXPIRED: ${lockId}`);
    const now = BigInt(Math.floor(Date.now() / 1000));
    if (r.scheme === "exact" && r.validBefore !== undefined && r.validBefore <= now)
      throw new Error(`AUTHORIZATION_EXPIRED: ${lockId}`);
    if (r.scheme === "upto") {
      const esc = this.escrows.get(r.escrowId!);
      if (!esc) throw new Error(`ESCROW_NOT_FOUND: ${r.escrowId}`);
      if (esc.closed) throw new Error(`ESCROW_CLOSED: ${r.escrowId}`);
      if (esc.validBefore <= now) throw new Error(`ESCROW_EXPIRED: ${r.escrowId}`);
      if (r.validBefore !== undefined && r.validBefore <= now)
        throw new Error(`VOUCHER_EXPIRED: ${lockId}`);
    }
    r.state = "settled";
    if (r.scheme === "upto") {
      const esc = this.escrows.get(r.escrowId!)!;
      esc.settledAmount = r.cumulative!;
      esc.lastSequence = r.sequence!;
    }
    this.balances.set(lc(r.seller), (this.balances.get(lc(r.seller)) ?? 0n) + r.amount);
    if (r.nonce) this.usedNonces.add(`${lc(r.agent)}:${r.nonce}`);
    return { transaction: this.txId("settle-reservation", lockId), amountAtomic: r.amount };
  }
  async releaseReservation(lockId: string): Promise<{ transaction: string | null }> {
    const r = this.reservation(lockId);
    if (r.state !== "active" && r.state !== "held")
      throw new Error(`RESERVATION_NOT_ACTIVE: ${lockId} is ${r.state}`);
    r.state = "released";
    if (r.scheme === "exact")
      this.balances.set(lc(r.agent), (this.balances.get(lc(r.agent)) ?? 0n) + r.amount);
    return { transaction: this.txId("release-reservation", lockId) };
  }
  async approveReservation(lockId: string): Promise<{ transaction: string | null }> {
    const r = this.reservation(lockId);
    if (r.state !== "held") throw new Error(`RESERVATION_NOT_ACTIVE: ${lockId} is ${r.state}`);
    if (Date.now() >= r.expiresAtMs) throw new Error(`LOCK_EXPIRED: ${lockId}`);
    r.state = "active";
    return { transaction: this.txId("approve-reservation", lockId) };
  }
  async registerSessionKey(): Promise<{ onChainId: string | null; transaction: string | null }> {
    return { onChainId: null, transaction: null }; // gateway store is authoritative locally
  }
  async revokeSessionKey(): Promise<{ transaction: string | null }> {
    return { transaction: null };
  }
  async checkSessionKeyOnChain(): Promise<null> { return null; }
  async freezeAgent(): Promise<null> { return null; } // enforced in guardrail layer locally
  async unfreezeAgent(): Promise<null> { return null; }
  async isAgentConfigured(): Promise<boolean> { return true; }
  async snapshot(): Promise<Record<string, unknown>> {
    return {
      mode: this.mode,
      balances: Object.fromEntries([...this.balances].map(([k, v]) => [k, v.toString()])),
      escrows: [...this.escrows.values()].map(e => ({
        escrowId: e.escrowId, agent: e.agent, seller: e.seller,
        maxAmount: e.maxAmount.toString(), settledAmount: e.settledAmount.toString(),
        lastSequence: e.lastSequence.toString(), validBefore: e.validBefore.toString(),
        closed: e.closed })),
      reservations: [...this.reservations.values()].map(r => ({
        lockId: r.id, agent: r.agent, seller: r.seller,
        amountAtomic: r.amount.toString(), state: r.state, scheme: r.scheme,
        expiresAt: new Date(r.expiresAtMs).toISOString() })),
    };
  }
}

// Minimal ABI fragments matching INTERFACES.md contract signatures exactly.
export const VAULT_ABI = [
  "function settleExact(address agent,address seller,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,bytes signature)",
  "function settleVoucher(uint256 escrowId,uint64 sequence,uint256 cumulativeAmount,uint256 validBefore,bytes signature)",
  "function openEscrow(address agent,address seller,uint256 maxAmount,uint256 validBefore) returns (uint256 escrowId)",
  "function closeEscrow(uint256 escrowId)",
  "function freezeAgent(address agent)",
  "function unfreezeAgent(address agent)",
  "function isFrozen(address) view returns (bool)",
  "function isConfigured(address) view returns (bool)",
  "function agentState(address) view returns (uint256 balance,uint256 perTxCap,uint256 hourlyCap,uint256 dailyCap,bool frozen,uint256 spentLastHour,uint256 spentLastDay)",
  "function escrowState(uint256) view returns (address agent,address seller,uint256 maxAmount,uint256 settledAmount,uint64 lastSequence,uint256 validBefore,bool closed)",
  "function reserveExact(address agent,address seller,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,bytes signature,uint256 ttlSeconds,bytes32 paymentRef,bool holdForApproval) returns (uint256 reservationId)",
  "function reserveExactWithSession(((address,address,uint256,uint256,bytes32,bool,uint256,bytes32),uint256,uint256,bytes32,bytes) ep) returns (uint256 reservationId)",
  "function reserveSessionPayment(uint256 sessionId,address seller,uint256 amount,bytes32 toolHash,bytes32 paymentRef,bool holdForApproval,uint256 validBefore,bytes32 nonce,bytes signature) returns (uint256 reservationId)",
  "function reserveVoucher(uint256 escrowId,uint64 sequence,uint256 cumulativeAmount,uint256 validBefore,bytes signature,uint256 ttlSeconds,bytes32 paymentRef,bool holdForApproval) returns (uint256 reservationId)",
  "function reserveVoucherWithSession((uint256,uint64,uint256,uint256,bytes,uint256,bytes32,bool,uint256,bytes32) vp) returns (uint256 reservationId)",
  "function settleReservation(uint256 reservationId)",
  "function releaseReservation(uint256 reservationId)",
  "function approveReservation(uint256 reservationId)",
  "function rejectReservation(uint256 reservationId)",
  "function registerSessionKey(address agent,address sessionKey,address[] allowedSellers,bytes32[] allowedToolHashes,uint256 maxCalls,uint256 maxSpend,uint256 expiresAt) returns (uint256 sessionId)",
  "function revokeSessionKey(uint256 sessionId)",
  "function checkSessionKey(uint256 sessionId,address agent,address seller,bytes32 toolHash,uint256 amount) view returns (bool ok,uint8 reason)",
  "function reservationState(uint256 reservationId) view returns (address agent,address seller,uint256 amount,uint256 expiresAt,uint8 state,uint8 source,bytes32 paymentRef,uint256 sessionId,bytes32 toolHash,uint256 escrowId)",
  // Custom errors, so preflight reverts parse into stable reason codes.
  "error NotOwner(address)", "error NotOperator(address)",
  "error NotOwnerOrOperator(address)", "error NotAgentOwnerOrOperator(address)",
  "error ZeroAddress()", "error ZeroAmount()", "error AgentNotConfigured(address)",
  "error AgentFrozenError(address)", "error SellerDeniedError(address,address)",
  "error SellerNotAllowed(address,address)",
  "error PerTxCapExceeded(uint256,uint256)",
  "error HourlyCapExceeded(uint256,uint256)",
  "error DailyCapExceeded(uint256,uint256)",
  "error InsufficientVaultBalance(address,uint256,uint256)",
  "error EscrowNotFound(uint256)", "error EscrowAlreadyClosed(uint256)",
  "error EscrowExpired(uint256,uint256)", "error InvalidValidBefore(uint256)",
  "error InvalidSequence(uint64,uint64)",
  "error CumulativeNotIncreasing(uint256,uint256)",
  "error CumulativeExceedsMax(uint256,uint256)",
  "error InvalidVoucherSignature()", "error TokenTransferFailed()",
  "error EscrowNotClosable(uint256,address)",
  "error ReservationNotFound(uint256)",
  "error ReservationNotActive(uint256,uint8)",
  "error ReservationHeldError(uint256)",
  "error ReservationExpired(uint256,uint256)",
  "error InvalidReservationTtl(uint256)",
  "error DuplicatePaymentRef(bytes32,uint256)",
  "error EscrowReservationPending(uint256,uint256)",
  "error SessionNotFound(uint256)", "error SessionRevokedError(uint256)",
  "error SessionExpiredError(uint256,uint256)",
  "error SessionAgentMismatch(uint256,address)",
  "error SessionSellerNotAllowed(uint256,address)",
  "error SessionToolNotAllowed(uint256,bytes32)",
  "error SessionCallLimitExceeded(uint256,uint256)",
  "error SessionSpendLimitExceeded(uint256,uint256,uint256)",
  "error InvalidSessionPolicy()", "error InvalidSessionSignature()",
  "error SessionKeyCollision(address)",
  "error DuplicateActiveSessionKey(address,uint256)",
  "error AuthorizationReserved(address,bytes32,uint256)",
  "error InsufficientWalletBalance(address,uint256,uint256)",
  "error InvalidAuthorizationSignature()",
  "error AuthorizationAlreadyUsed(address,bytes32)",
];

/** Chain mode: JSON-RPC to Anvil; txs sent from the unlocked operator account. */
export class ChainLedger implements SettlementBackend {
  readonly mode = "chain" as const;
  private vault = new Interface(VAULT_ABI);
  private rpcId = 0;
  // All operator transactions serialize through this queue: concurrent
  // eth_sendTransaction calls from one unlocked account race on nonce
  // assignment, and openEscrow id prediction races other opens.
  private sendQueue: Promise<unknown> = Promise.resolve();
  constructor(private cfg: GatewayConfig, private fetchFn: typeof fetch = fetch) {}

  private async rpc<T>(method: string, params: unknown[]): Promise<T> {
    const res = await this.fetchFn(this.cfg.rpcUrl, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++this.rpcId, method, params }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`RPC ${method} HTTP ${res.status}`);
    const body = (await res.json()) as
      { result?: T; error?: { message: string; data?: string } };
    if (body.error) {
      const err = new Error(`RPC ${method}: ${body.error.message}`) as
        Error & { data?: string };
      err.data = body.error.data;
      throw err;
    }
    return body.result as T;
  }
  private async call(to: string, data: string, from?: string): Promise<string> {
    return this.rpc<string>("eth_call",
      [{ ...(from ? { from } : {}), to, data }, "latest"]);
  }
  private send(to: string, data: string): Promise<string> {
    return this.sendWithReceipt(to, data).then(r => r.hash);
  }
  private sendWithReceipt(to: string, data: string):
      Promise<{ hash: string; logs: { address?: string; topics: string[] }[] }> {
    const run = async () => {
      // Preflight eth_call (serialized with sends) so vault custom errors
      // surface as stable reason codes instead of an opaque reverted hash.
      try {
        await this.rpc<string>("eth_call",
          [{ from: this.cfg.operatorAddress, to, data }, "latest"]);
      } catch (e) {
        let errData = (e as Error & { data?: string }).data;
        if (!errData && e instanceof Error) {
          // Anvil embeds revert data in the message: "custom error 0x…: args"
          const m = /custom error (0x[0-9a-fA-F]{8})(?::\s*([0-9a-fA-F]+))?/.exec(e.message);
          if (m) errData = m[1] + (m[2] ?? "");
        }
        if (errData && errData !== "0x") {
          try {
            const parsed = this.vault.parseError(errData);
            if (parsed) throw definitive(
              `${parsed.name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase()}: ${parsed.args.join(",")}`);
          } catch (inner) {
            if (isDefinitivePreSubmitFailure(inner)) throw inner;
          }
        }
        // A preflight eth_call revert means nothing was submitted.
        throw definitive(e instanceof Error ? e.message : String(e));
      }
      const hash = await this.rpc<string>("eth_sendTransaction",
        [{ from: this.cfg.operatorAddress, to, data }]);
      for (let i = 0; i < 50; i++) {
        const receipt = await this.rpc<
          { status: string; logs?: { address?: string; topics: string[] }[] } | null>(
          "eth_getTransactionReceipt", [hash]);
        if (receipt) {
          if (receipt.status !== "0x1")
            throw definitive(`transaction reverted: ${hash}`);
          return { hash, logs: receipt.logs ?? [] };
        }
        await new Promise(r => setTimeout(r, 100));
      }
      throw new Error(`transaction not mined: ${hash}`);
    };
    const result = this.sendQueue.then(run, run);
    this.sendQueue = result.catch(() => undefined);
    return result;
  }
  async getEscrow(escrowId: string): Promise<EscrowRecord | null> {
    // RPC/decode failures are NOT "escrow not found": conflating them
    // fails payments closed with a misleading reason and can mask an
    // outage. Only an all-zero escrowState means the id does not exist.
    let raw: string;
    try {
      raw = await this.call(this.cfg.allowanceVaultAddress,
        this.vault.encodeFunctionData("escrowState", [BigInt(escrowId)]));
    } catch (e) {
      throw new Error(`ESCROW_RPC_ERROR: escrowState(${escrowId}) failed: ` +
        (e instanceof Error ? e.message : String(e)));
    }
    let decoded;
    try {
      decoded = this.vault.decodeFunctionResult("escrowState", raw);
    } catch (e) {
      throw new Error(`ESCROW_RPC_ERROR: escrowState(${escrowId}) undecodable: ` +
        (e instanceof Error ? e.message : String(e)));
    }
    const [agent, seller, maxAmount, settledAmount, lastSequence, validBefore, closed] = decoded;
    if (maxAmount === 0n && agent === "0x0000000000000000000000000000000000000000") return null;
    return { escrowId, agent, seller, maxAmount, settledAmount, lastSequence, validBefore, closed };
  }
  async openEscrow(agent: string, seller: string, maxAmount: bigint, validBefore: bigint): Promise<string> {
    const data = this.vault.encodeFunctionData("openEscrow", [agent, seller, maxAmount, validBefore]);
    const { logs } = await this.sendWithReceipt(this.cfg.allowanceVaultAddress, data);
    // Read the escrowId from the EscrowOpened event in the mined receipt.
    // Predicting it with a pre-flight eth_call races concurrent opens and
    // can hand the caller another agent's escrow id.
    try {
      return this.idFromLogs(logs,
        "EscrowOpened(uint256,address,address,uint256,uint256)");
    } catch {
      throw new Error("ESCROW_ID_UNRESOLVED: EscrowOpened event not in receipt");
    }
  }
  async closeEscrow(escrowId: string) {
    const esc = await this.getEscrow(escrowId);
    if (!esc) throw new Error(`ESCROW_NOT_FOUND: ${escrowId}`);
    const transaction = await this.send(this.cfg.allowanceVaultAddress,
      this.vault.encodeFunctionData("closeEscrow", [BigInt(escrowId)]));
    return { transaction, amountAtomic: esc.settledAmount, settledAmount: esc.settledAmount };
  }

  private idFromLogs(logs: { address?: string; topics: string[] }[],
                     eventSignature: string): string {
    const topic0 = keccak256(toUtf8Bytes(eventSignature));
    for (const log of logs)
      // Only the vault's own logs count: another contract in the same
      // receipt could emit a lookalike topic0 with a forged id.
      if (log.address && lc(log.address) === lc(this.cfg.allowanceVaultAddress) &&
          log.topics[0] === topic0 && log.topics[1])
        return String(BigInt(log.topics[1]));
    throw new Error(`EVENT_ID_UNRESOLVED: ${eventSignature} not in receipt`);
  }
  async reservePayment(input: ReservePaymentInput): Promise<ReservePaymentResult> {
    const ttlSeconds = BigInt(Math.max(1, Math.ceil(input.ttlMs / 1000)));
    const toolHash = input.toolHash ?? ("0x" + "00".repeat(32));
    let data: string;
    if (input.sessionVaultBalance) {
      // The vault derives the funds owner from the session policy. The
      // gateway has already bound input.agent to that policy and checked it
      // with checkSessionKey; never substitute the session key as agent.
      if (input.scheme !== "exact" || !input.sessionOnChainId ||
          !input.sessionPaymentSignature || !input.authorization)
        throw new Error("SESSION_VAULT_PAYMENT_INVALID");
      const a = input.authorization;
      data = this.vault.encodeFunctionData("reserveSessionPayment", [
        BigInt(input.sessionOnChainId), input.seller, input.amountAtomic, toolHash,
        input.paymentRef, input.hold, BigInt(a.validBefore), a.nonce,
        input.sessionPaymentSignature,
      ]);
    } else if (input.scheme === "exact") {
      const a = input.authorization!;
      data = input.sessionOnChainId
        ? this.vault.encodeFunctionData("reserveExactWithSession", [[
            [input.agent, input.seller, input.amountAtomic, ttlSeconds,
             input.paymentRef, input.hold, BigInt(input.sessionOnChainId), toolHash],
            BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, input.signature]])
        : this.vault.encodeFunctionData("reserveExact", [
            input.agent, input.seller, input.amountAtomic, BigInt(a.validAfter),
            BigInt(a.validBefore), a.nonce, input.signature, ttlSeconds,
            input.paymentRef, input.hold]);
    } else {
      const v = input.voucher!;
      data = input.sessionOnChainId
        ? this.vault.encodeFunctionData("reserveVoucherWithSession", [[
            BigInt(v.escrowId), BigInt(v.sequence), BigInt(v.cumulativeAmount),
            BigInt(v.validBefore), input.signature, ttlSeconds, input.paymentRef,
            input.hold, BigInt(input.sessionOnChainId), toolHash]])
        : this.vault.encodeFunctionData("reserveVoucher", [
            BigInt(v.escrowId), BigInt(v.sequence), BigInt(v.cumulativeAmount),
            BigInt(v.validBefore), input.signature, ttlSeconds, input.paymentRef,
            input.hold]);
    }
    const { hash, logs } = await this.sendWithReceipt(this.cfg.allowanceVaultAddress, data);
    const lockId = this.idFromLogs(logs,
      "ReservationCreated(uint256,address,address,uint256,uint256,bool,bytes32,uint256)");
    return { lockId, expiresAtMs: Date.now() + Number(ttlSeconds) * 1000, transaction: hash };
  }
  async settleReservation(lockId: string): Promise<SettleResult> {
    const transaction = await this.send(this.cfg.allowanceVaultAddress,
      this.vault.encodeFunctionData("settleReservation", [BigInt(lockId)]));
    // Amount is known to the caller (locked amount); the vault pays exactly
    // that. Read it back via reservationState for an authoritative figure.
    let amountAtomic = 0n;
    try {
      const raw = await this.call(this.cfg.allowanceVaultAddress,
        this.vault.encodeFunctionData("reservationState", [BigInt(lockId)]));
      amountAtomic = BigInt(this.vault.decodeFunctionResult("reservationState", raw)[2]);
    } catch { /* caller falls back to the locked amount */ }
    return { transaction, amountAtomic };
  }
  async releaseReservation(lockId: string): Promise<{ transaction: string | null }> {
    return { transaction: await this.send(this.cfg.allowanceVaultAddress,
      this.vault.encodeFunctionData("releaseReservation", [BigInt(lockId)])) };
  }
  async approveReservation(lockId: string): Promise<{ transaction: string | null }> {
    return { transaction: await this.send(this.cfg.allowanceVaultAddress,
      this.vault.encodeFunctionData("approveReservation", [BigInt(lockId)])) };
  }
  async registerSessionKey(input: RegisterSessionInput):
      Promise<{ onChainId: string | null; transaction: string | null }> {
    const data = this.vault.encodeFunctionData("registerSessionKey", [
      input.agent, input.sessionKey, input.allowedSellers, input.allowedToolHashes,
      BigInt(input.maxCalls), input.maxSpendAtomic, BigInt(input.expiresAtSec)]);
    const { hash, logs } = await this.sendWithReceipt(this.cfg.allowanceVaultAddress, data);
    const onChainId = this.idFromLogs(logs,
      "SessionKeyRegistered(uint256,address,address,uint256,uint256,uint256)");
    return { onChainId, transaction: hash };
  }
  async revokeSessionKey(onChainId: string | null): Promise<{ transaction: string | null }> {
    if (!onChainId) return { transaction: null };
    return { transaction: await this.send(this.cfg.allowanceVaultAddress,
      this.vault.encodeFunctionData("revokeSessionKey", [BigInt(onChainId)])) };
  }
  async checkSessionKeyOnChain(onChainId: string, agent: string, seller: string,
      toolHash: string, amountAtomic: bigint): Promise<{ ok: boolean; reason: number } | null> {
    const raw = await this.call(this.cfg.allowanceVaultAddress,
      this.vault.encodeFunctionData("checkSessionKey",
        [BigInt(onChainId), agent, seller, toolHash, amountAtomic]));
    const [ok, reason] = this.vault.decodeFunctionResult("checkSessionKey", raw);
    return { ok: Boolean(ok), reason: Number(reason) };
  }
  async freezeAgent(agent: string): Promise<string> {
    return this.send(this.cfg.allowanceVaultAddress,
      this.vault.encodeFunctionData("freezeAgent", [agent]));
  }
  async unfreezeAgent(agent: string): Promise<string> {
    return this.send(this.cfg.allowanceVaultAddress,
      this.vault.encodeFunctionData("unfreezeAgent", [agent]));
  }
  async isAgentConfigured(agent: string): Promise<boolean> {
    const raw = await this.call(this.cfg.allowanceVaultAddress,
      this.vault.encodeFunctionData("isConfigured", [agent]));
    return Boolean(this.vault.decodeFunctionResult("isConfigured", raw)[0]);
  }
  async snapshot(): Promise<Record<string, unknown>> {
    return { mode: this.mode, rpcUrl: this.cfg.rpcUrl,
             vault: this.cfg.allowanceVaultAddress, mockUsdc: this.cfg.mockUsdcAddress };
  }
}

export function createLedger(cfg: GatewayConfig): SettlementBackend {
  return cfg.settlementMode === "chain" ? new ChainLedger(cfg) : new LocalLedger();
}

/** Nonce replay store: check-and-consume is synchronous, hence atomic.
 *  Entries carry the authorization expiry and are pruned once past it, so
 *  the store cannot grow without bound. */
export class NonceStore {
  private used = new Map<string, number>(); // key -> expiry epoch ms
  private key = (from: string, nonce: string) => `${lc(from)}:${nonce.toLowerCase()}`;
  has(from: string, nonce: string): boolean { return this.used.has(this.key(from, nonce)); }
  /** Returns false if already consumed (replay). */
  consume(from: string, nonce: string, expiresAtMs = Date.now() + 3_600_000): boolean {
    if (this.used.size > 10_000) this.prune();
    const k = this.key(from, nonce);
    if (this.used.has(k)) return false;
    this.used.set(k, expiresAtMs);
    return true;
  }
  /** Undo a consume when settlement definitively did not happen; the
   *  backend (chain authorizationState / local ledger) remains the
   *  authoritative replay check if the tx actually landed. */
  release(from: string, nonce: string): void { this.used.delete(this.key(from, nonce)); }
  prune(now = Date.now()): void {
    for (const [k, exp] of this.used) if (exp <= now) this.used.delete(k);
  }
  get size(): number { return this.used.size; }
}
