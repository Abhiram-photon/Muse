import { z } from "zod";
import { verifyTypedData, getAddress, isAddress, type Wallet, type HDNodeWallet } from "ethers";
import type { GatewayConfig } from "./config.js";

const address = z.string().refine((s) => isAddress(s), "invalid address");
const uintString = z.string().regex(/^\d+$/, "must be a decimal uint string");
const hexBytes = (bytes: number) =>
  z.string().regex(new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`), `must be ${bytes}-byte hex`);

export const ResourceSchema = z.object({
  url: z.string().min(1),
  description: z.string(),
  mimeType: z.string(),
}).strict();

export const AcceptsSchema = z.object({
  scheme: z.enum(["exact", "upto"]),
  network: z.string().regex(/^eip155:\d+$/),
  amount: uintString,
  asset: address,
  payTo: address,
  maxTimeoutSeconds: z.number().int().positive(),
  extra: z.record(z.string(), z.unknown()).default({}),
}).strict();
export type Accepts = z.infer<typeof AcceptsSchema>;

export const PaymentRequiredSchema = z.object({
  x402Version: z.literal(2),
  error: z.string(),
  resource: ResourceSchema,
  accepts: z.array(AcceptsSchema).min(1),
}).strict();
export type PaymentRequired = z.infer<typeof PaymentRequiredSchema>;

export const AuthorizationSchema = z.object({
  from: address, to: address, value: uintString,
  validAfter: uintString, validBefore: uintString, nonce: hexBytes(32),
}).strict();
export type Authorization = z.infer<typeof AuthorizationSchema>;

export const VoucherSchema = z.object({
  agent: address, seller: address, escrowId: uintString,
  sequence: uintString, cumulativeAmount: uintString, validBefore: uintString,
}).strict();
export type Voucher = z.infer<typeof VoucherSchema>;

export const PaymentPayloadSchema = z.object({
  x402Version: z.literal(2),
  resource: ResourceSchema,
  accepted: AcceptsSchema,
  // x402 extensions are pass-through interop data: accepted and ignored
  // by verification (never trusted for amounts/scope), preserved on the
  // parsed payload for fingerprinting/logging.
  extensions: z.record(z.string(), z.unknown()).optional(),
  payload: z.union([
    z.object({ signature: hexBytes(65), authorization: AuthorizationSchema }).strict(),
    z.object({ signature: hexBytes(65), voucher: VoucherSchema }).strict(),
  ]),
}).strict();
export type PaymentPayload = z.infer<typeof PaymentPayloadSchema>;

export const SettlementResponseSchema = z.object({
  success: z.boolean(),
  transaction: z.string(),
  network: z.string(),
  amount: uintString,
  payer: address,
  extensions: z.record(z.string(), z.unknown()).optional(),
}).strict();
export type SettlementResponse = z.infer<typeof SettlementResponseSchema>;

export function encodeHeader(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
}
export function decodeHeader<S extends z.ZodTypeAny>(b64: string, schema: S): z.output<S> {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64.trim()))
    throw new Error("header is not valid base64");
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
  } catch { throw new Error("header is not base64-encoded JSON"); }
  const r = schema.safeParse(parsed);
  if (!r.success) throw new Error(`schema validation failed: ${r.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  return r.data;
}
export const decodePaymentRequired = (b64: string) => decodeHeader(b64, PaymentRequiredSchema);
export const decodePaymentPayload = (b64: string) => decodeHeader(b64, PaymentPayloadSchema);
export const decodeSettlement = (b64: string) => decodeHeader(b64, SettlementResponseSchema);

/** Truncate signatures for telemetry/logs: first 18 chars. */
export function truncatedPayload(p: PaymentPayload): unknown {
  return { ...p, payload: { ...p.payload, signature: p.payload.signature.slice(0, 18) + "…" } };
}

export const EXACT_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" }, { name: "to", type: "address" },
    { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
  ],
};
export const VOUCHER_TYPES = {
  Voucher: [
    { name: "agent", type: "address" }, { name: "seller", type: "address" },
    { name: "escrowId", type: "uint256" }, { name: "sequence", type: "uint64" },
    { name: "cumulativeAmount", type: "uint256" }, { name: "validBefore", type: "uint256" },
  ],
};
export const exactDomain = (cfg: GatewayConfig, asset = cfg.mockUsdcAddress) => ({
  name: "Mock USD Coin", version: "2", chainId: cfg.chainId, verifyingContract: asset,
});
export const voucherDomain = (cfg: GatewayConfig, vault = cfg.allowanceVaultAddress) => ({
  name: "AegisAllowanceVault", version: "1", chainId: cfg.chainId, verifyingContract: vault,
});

const SECP256K1_N = BigInt("0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141");
/** Reject malleable (high-s) signatures explicitly; ethers also normalises. */
export function isMalleable(sig: string): boolean {
  const s = BigInt("0x" + sig.slice(66, 130));
  const v = parseInt(sig.slice(130, 132), 16);
  return s > SECP256K1_N / 2n || (v !== 27 && v !== 28);
}

export interface EscrowView {
  agent: string; seller: string; maxAmount: bigint;
  settledAmount: bigint; lastSequence: bigint; validBefore: bigint; closed: boolean;
}
export interface VerifyResult {
  isValid: boolean;
  invalidReason: string | null;
  invalidMessage: string | null;
  payer: string | null;
  /** Atomic amount this payment would move now (delta for upto). */
  amountAtomic: bigint;
  scheme: "exact" | "upto" | null;
}
const bad = (reason: string, msg: string, payer: string | null = null): VerifyResult =>
  ({ isValid: false, invalidReason: reason, invalidMessage: msg, payer, amountAtomic: 0n, scheme: null });

const eqAddr = (a: string, b: string) => getAddress(a) === getAddress(b);

/** Long-lived signed authorizations/vouchers are bearer instruments: cap
 *  how far in the future validBefore may be (simulators sign +300s/+3600s). */
export const MAX_VALIDITY_WINDOW_SEC = 3600n;

/**
 * Verify a PaymentPayload against one accepts entry (the server's quoted
 * requirements, never merely the client's echo of them).
 */
export function verifyPayment(
  payload: PaymentPayload,
  requirements: Accepts,
  cfg: GatewayConfig,
  opts: { nowSec?: number; nonceUsed?: (from: string, nonce: string) => boolean;
          escrow?: EscrowView | null;
          /** Fixed-price resources: upto delta must equal the quoted
           *  amount exactly (no half-price voucher for a priced API).
           *  Generic facilitator verify/settle leave this off so upto
           *  metering (partial cumulative deltas) still works there. */
          requireExactDelta?: boolean } = {},
): VerifyResult {
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const acc = payload.accepted;
  if (acc.scheme !== requirements.scheme) return bad("SCHEME_MISMATCH", `scheme ${acc.scheme} != ${requirements.scheme}`);
  if (acc.network !== cfg.network || requirements.network !== cfg.network)
    return bad("NETWORK_MISMATCH", `network must be ${cfg.network}`);
  if (!eqAddr(acc.asset, cfg.mockUsdcAddress) || !eqAddr(requirements.asset, cfg.mockUsdcAddress))
    return bad("ASSET_MISMATCH", "asset is not the configured MockUSDC");
  if (!eqAddr(acc.payTo, requirements.payTo))
    return bad("PAYTO_MISMATCH", `payTo ${acc.payTo} != quoted ${requirements.payTo}`);
  if (acc.amount !== requirements.amount)
    return bad("AMOUNT_MISMATCH", `amount ${acc.amount} != quoted ${requirements.amount}`);

  if (requirements.scheme === "exact") {
    if (!("authorization" in payload.payload)) return bad("SCHEME_MISMATCH", "exact requires authorization payload");
    const a = payload.payload.authorization;
    const sig = payload.payload.signature;
    if (!eqAddr(a.to, requirements.payTo)) return bad("PAYTO_MISMATCH", "authorization.to != quoted payTo", a.from);
    if (a.value !== requirements.amount || BigInt(a.value) <= 0n)
      return bad("AMOUNT_MISMATCH", "authorization.value != quoted amount", a.from);
    // Match the contract exactly: valid iff validAfter < ts < validBefore.
    if (BigInt(a.validAfter) >= BigInt(now)) return bad("NOT_YET_VALID", "authorization not yet valid", a.from);
    if (BigInt(a.validBefore) <= BigInt(now)) return bad("EXPIRED", "authorization expired (validBefore)", a.from);
    if (BigInt(a.validBefore) - BigInt(now) > MAX_VALIDITY_WINDOW_SEC)
      return bad("VALIDITY_WINDOW_TOO_LONG", "authorization validBefore too far in the future", a.from);
    if (isMalleable(sig)) return bad("MALLEABLE_SIGNATURE", "high-s or bad-v signature", a.from);
    if (opts.nonceUsed?.(a.from, a.nonce)) return bad("NONCE_REPLAY", "nonce already used", a.from);
    let recovered: string;
    try {
      recovered = verifyTypedData(exactDomain(cfg), EXACT_TYPES, {
        from: a.from, to: a.to, value: BigInt(a.value),
        validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce,
      }, sig);
    } catch (e) { return bad("INVALID_SIGNATURE", String(e), a.from); }
    if (!eqAddr(recovered, a.from)) return bad("INVALID_SIGNATURE", `recovered ${recovered} != from ${a.from}`, a.from);
    return { isValid: true, invalidReason: null, invalidMessage: null,
             payer: getAddress(a.from), amountAtomic: BigInt(a.value), scheme: "exact" };
  }

  // upto / voucher
  if (!("voucher" in payload.payload)) return bad("SCHEME_MISMATCH", "upto requires voucher payload");
  const v = payload.payload.voucher;
  const sig = payload.payload.signature;
  const rawMax = String(requirements.extra.maxAmount ?? requirements.amount);
  const rawClaimed = acc.extra.maxAmount !== undefined ? String(acc.extra.maxAmount) : rawMax;
  if (!/^\d+$/.test(rawMax) || !/^\d+$/.test(rawClaimed))
    return bad("AMOUNT_MISMATCH", "maxAmount is not a decimal uint string", v.agent);
  const maxAmount = BigInt(rawMax);
  const claimedMax = BigInt(rawClaimed);
  if (claimedMax !== maxAmount) return bad("AMOUNT_MISMATCH", "maxAmount != quoted maxAmount", v.agent);
  const vault = String(requirements.extra.vault ?? cfg.allowanceVaultAddress);
  if (!isAddress(vault) || !eqAddr(vault, cfg.allowanceVaultAddress))
    return bad("VAULT_MISMATCH", "vault is not the configured AllowanceVault", v.agent);
  if (!eqAddr(v.seller, requirements.payTo)) return bad("PAYTO_MISMATCH", "voucher.seller != quoted payTo", v.agent);
  const cumulative = BigInt(v.cumulativeAmount);
  if (cumulative <= 0n) return bad("AMOUNT_MISMATCH", "cumulativeAmount must be > 0", v.agent);
  if (cumulative > maxAmount) return bad("OVER_CLAIM", `cumulative ${cumulative} exceeds maxAmount ${maxAmount}`, v.agent);
  if (BigInt(v.sequence) < 1n) return bad("SEQUENCE_REGRESSION", "sequence must be >= 1", v.agent);
  if (BigInt(v.validBefore) <= BigInt(now)) return bad("EXPIRED", "voucher expired (validBefore)", v.agent);
  if (BigInt(v.validBefore) - BigInt(now) > MAX_VALIDITY_WINDOW_SEC)
    return bad("VALIDITY_WINDOW_TOO_LONG", "voucher validBefore too far in the future", v.agent);
  if (isMalleable(sig)) return bad("MALLEABLE_SIGNATURE", "high-s or bad-v signature", v.agent);
  let delta = cumulative;
  const esc = opts.escrow;
  // Callers that looked the escrow up pass escrow:null for "not found":
  // that must fail closed, never verify as a free-floating voucher.
  if (esc === null)
    return bad("ESCROW_NOT_FOUND", `escrow ${v.escrowId} does not exist (open via POST /escrows first)`, v.agent);
  if (esc) {
    if (!eqAddr(esc.agent, v.agent) || !eqAddr(esc.seller, v.seller))
      return bad("ESCROW_MISMATCH", "escrow agent/seller mismatch", v.agent);
    if (esc.closed) return bad("ESCROW_CLOSED", "escrow is closed", v.agent);
    if (esc.validBefore <= BigInt(now))
      return bad("ESCROW_EXPIRED", "escrow validBefore has passed", v.agent);
    if (BigInt(v.validBefore) > esc.validBefore)
      return bad("VOUCHER_EXPIRY_EXCEEDS_ESCROW", "voucher validBefore exceeds escrow validBefore", v.agent);
    // Exact +1 sequence, matching AllowanceVault.settleVoucher: skipping
    // would strand the skipped cumulative states and diverge local/chain.
    if (BigInt(v.sequence) <= esc.lastSequence)
      return bad("SEQUENCE_REGRESSION", `sequence ${v.sequence} <= last ${esc.lastSequence}`, v.agent);
    if (BigInt(v.sequence) > esc.lastSequence + 1n)
      return bad("SEQUENCE_GAP", `sequence ${v.sequence} skips expected ${esc.lastSequence + 1n}`, v.agent);
    if (cumulative <= esc.settledAmount)
      return bad("CUMULATIVE_REGRESSION", `cumulative ${cumulative} <= settled ${esc.settledAmount}`, v.agent);
    if (cumulative > esc.maxAmount)
      return bad("OVER_CLAIM", `cumulative ${cumulative} exceeds escrow max ${esc.maxAmount}`, v.agent);
    delta = cumulative - esc.settledAmount;
  }
  if (opts.requireExactDelta && delta !== BigInt(requirements.amount))
    return bad("AMOUNT_MISMATCH",
      `upto delta ${delta} != fixed price ${requirements.amount}`, v.agent);
  let recovered: string;
  try {
    recovered = verifyTypedData(voucherDomain(cfg, vault), VOUCHER_TYPES, {
      agent: v.agent, seller: v.seller, escrowId: BigInt(v.escrowId),
      sequence: BigInt(v.sequence), cumulativeAmount: cumulative, validBefore: BigInt(v.validBefore),
    }, sig);
  } catch (e) { return bad("INVALID_SIGNATURE", String(e), v.agent); }
  if (!eqAddr(recovered, v.agent)) return bad("INVALID_SIGNATURE", `recovered ${recovered} != agent ${v.agent}`, v.agent);
  return { isValid: true, invalidReason: null, invalidMessage: null,
           payer: getAddress(v.agent), amountAtomic: delta, scheme: "upto" };
}

/** Payer + nominal amount straight from a payload (pre-verification). */
export function payloadPayer(p: PaymentPayload): { payer: string; payTo: string } {
  return "authorization" in p.payload
    ? { payer: getAddress(p.payload.authorization.from), payTo: getAddress(p.payload.authorization.to) }
    : { payer: getAddress(p.payload.voucher.agent), payTo: getAddress(p.payload.voucher.seller) };
}

// ---- client-side signing helpers (simulators, tests, agent SDKs) ----
type Signer = Wallet | HDNodeWallet;
export async function signExact(
  wallet: Signer, cfg: GatewayConfig, required: PaymentRequired,
  opts: { nonce?: string; validBefore?: number; validAfter?: number;
          acceptedOverride?: Accepts; toOverride?: string; valueOverride?: string } = {},
): Promise<PaymentPayload> {
  const accepted = opts.acceptedOverride ?? required.accepts.find(a => a.scheme === "exact")!;
  const authorization: Authorization = {
    from: wallet.address,
    to: opts.toOverride ?? accepted.payTo,
    value: opts.valueOverride ?? accepted.amount,
    validAfter: String(opts.validAfter ?? 0),
    validBefore: String(opts.validBefore ?? Math.floor(Date.now() / 1000) + 300),
    nonce: opts.nonce ?? ("0x" + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")),
  };
  const signature = await wallet.signTypedData(exactDomain(cfg, accepted.asset), EXACT_TYPES, {
    from: authorization.from, to: authorization.to, value: BigInt(authorization.value),
    validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore),
    nonce: authorization.nonce,
  });
  return { x402Version: 2, resource: required.resource, accepted, payload: { signature, authorization } };
}

export async function signVoucher(
  wallet: Signer, cfg: GatewayConfig, required: PaymentRequired,
  opts: { escrowId: string; sequence: string; cumulativeAmount: string;
          validBefore?: number; acceptedOverride?: Accepts; sellerOverride?: string },
): Promise<PaymentPayload> {
  const accepted = opts.acceptedOverride ?? required.accepts.find(a => a.scheme === "upto")!;
  const voucher: Voucher = {
    agent: wallet.address, seller: opts.sellerOverride ?? accepted.payTo,
    escrowId: opts.escrowId, sequence: opts.sequence,
    cumulativeAmount: opts.cumulativeAmount,
    // Default voucher expiry stays inside a typical 1h escrow window:
    // signing at exactly escrow expiry would exceed it by the seconds
    // spent opening the escrow, and the vault rejects such vouchers.
    validBefore: String(opts.validBefore ?? Math.floor(Date.now() / 1000) + 1800),
  };
  const vault = String(accepted.extra.vault ?? cfg.allowanceVaultAddress);
  const signature = await wallet.signTypedData(voucherDomain(cfg, vault), VOUCHER_TYPES, {
    agent: voucher.agent, seller: voucher.seller, escrowId: BigInt(voucher.escrowId),
    sequence: BigInt(voucher.sequence), cumulativeAmount: BigInt(voucher.cumulativeAmount),
    validBefore: BigInt(voucher.validBefore),
  });
  return { x402Version: 2, resource: required.resource, accepted, payload: { signature, voucher } };
}

// ---- escrow-open authorization ----
// POST /escrows locks the agent's vault balance (chain mode: the operator
// key submits openEscrow). Without proof of agent consent anyone could
// lock any agent's balance into escrows for arbitrary sellers/durations.
// The agent therefore signs an EIP-712 OpenEscrow request (same vault
// domain as vouchers) including a single-use nonce.
export const OPEN_ESCROW_TYPES = {
  OpenEscrow: [
    { name: "agent", type: "address" }, { name: "seller", type: "address" },
    { name: "maxAmount", type: "uint256" }, { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};
export interface OpenEscrowRequest {
  agent: string; seller: string; maxAmount: string;
  validBefore: string; nonce: string; signature: string;
}
export function verifyOpenEscrow(cfg: GatewayConfig, req: OpenEscrowRequest): boolean {
  if (!/^0x[0-9a-fA-F]{64}$/.test(req.nonce)) return false;
  if (!/^0x[0-9a-fA-F]{130}$/.test(req.signature)) return false;
  if (isMalleable(req.signature)) return false;
  try {
    const recovered = verifyTypedData(voucherDomain(cfg), OPEN_ESCROW_TYPES, {
      agent: req.agent, seller: req.seller, maxAmount: BigInt(req.maxAmount),
      validBefore: BigInt(req.validBefore), nonce: req.nonce,
    }, req.signature);
    return eqAddr(recovered, req.agent);
  } catch { return false; }
}
export async function signOpenEscrow(
  wallet: Signer, cfg: GatewayConfig,
  req: { seller: string; maxAmount: string; validBefore: string; nonce?: string },
): Promise<OpenEscrowRequest> {
  const nonce = req.nonce ??
    ("0x" + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex"));
  const signature = await wallet.signTypedData(voucherDomain(cfg), OPEN_ESCROW_TYPES, {
    agent: wallet.address, seller: req.seller, maxAmount: BigInt(req.maxAmount),
    validBefore: BigInt(req.validBefore), nonce,
  });
  return { agent: wallet.address, seller: req.seller, maxAmount: req.maxAmount,
           validBefore: req.validBefore, nonce, signature };
}

// ---- session-key proof (upgrade 2) ----
// A session-key-authorized payment carries the agent's x402 payload plus a
// session-key EIP-712 proof binding the exact payment fingerprint, seller,
// amount and tool. The gateway enforces the registered scope; the proof
// stops a stolen sessionId (without the key) from being usable, and stops
// a proof minted for one payment/tool being replayed onto another.
import { keccak256, toUtf8Bytes } from "ethers";
import { fingerprintOf } from "./controls.js";

export const toolHashOf = (tool: string): string => keccak256(toUtf8Bytes(tool));
export const paymentFingerprint = (payload: PaymentPayload, requirements: Accepts): string =>
  fingerprintOf({ paymentPayload: payload, paymentRequirements: requirements });

export const SESSION_PROOF_TYPES = {
  SessionAuthorization: [
    { name: "agent", type: "address" }, { name: "sessionIdHash", type: "bytes32" },
    { name: "seller", type: "address" }, { name: "amount", type: "uint256" },
    { name: "toolHash", type: "bytes32" }, { name: "paymentFingerprint", type: "bytes32" },
    { name: "validBefore", type: "uint256" },
  ],
};
export interface SessionProofInput {
  agent: string; sessionId: string; seller: string; amountAtomic: bigint;
  tool: string; fingerprint: string; validBefore: number;
}
const sessionProofValue = (i: SessionProofInput) => ({
  agent: i.agent,
  sessionIdHash: keccak256(toUtf8Bytes(i.sessionId)),
  seller: i.seller,
  amount: i.amountAtomic,
  toolHash: toolHashOf(i.tool),
  paymentFingerprint: "0x" + i.fingerprint,
  validBefore: BigInt(i.validBefore),
});
export async function signSessionProof(
  wallet: Signer, cfg: GatewayConfig, input: SessionProofInput,
): Promise<string> {
  return wallet.signTypedData(voucherDomain(cfg), SESSION_PROOF_TYPES, sessionProofValue(input));
}
export function verifySessionProof(
  cfg: GatewayConfig, input: SessionProofInput & { sessionKey: string; signature: string },
): boolean {
  if (!/^0x[0-9a-fA-F]{130}$/.test(input.signature)) return false;
  if (isMalleable(input.signature)) return false;
  try {
    const recovered = verifyTypedData(
      voucherDomain(cfg), SESSION_PROOF_TYPES, sessionProofValue(input), input.signature);
    return eqAddr(recovered, input.sessionKey);
  } catch { return false; }
}

// Direct session-key payments use the vault's own SessionPayment struct. This
// is deliberately distinct from the gateway fingerprint proof above: the
// on-chain function consumes a single-use nonce and spends the registered
// agent's vault balance, so the signature must bind that exact struct.
export const SESSION_PAYMENT_TYPES = {
  SessionPayment: [
    { name: "agent", type: "address" }, { name: "sessionId", type: "uint256" },
    { name: "seller", type: "address" }, { name: "amount", type: "uint256" },
    { name: "toolHash", type: "bytes32" }, { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};
export interface SessionPaymentProofInput {
  agent: string; sessionId: string | bigint; seller: string; amountAtomic: bigint;
  tool: string; validBefore: number | bigint; nonce: string;
}
const sessionPaymentValue = (i: SessionPaymentProofInput) => ({
  agent: i.agent,
  sessionId: BigInt(i.sessionId),
  seller: i.seller,
  amount: i.amountAtomic,
  toolHash: toolHashOf(i.tool),
  validBefore: BigInt(i.validBefore),
  nonce: i.nonce,
});
export async function signSessionPayment(
  wallet: Signer, cfg: GatewayConfig, input: SessionPaymentProofInput,
): Promise<string> {
  return wallet.signTypedData(voucherDomain(cfg), SESSION_PAYMENT_TYPES,
    sessionPaymentValue(input));
}
export function verifySessionPayment(
  cfg: GatewayConfig,
  input: SessionPaymentProofInput & { sessionKey: string; signature: string },
): boolean {
  if (!/^0x[0-9a-fA-F]{130}$/.test(input.signature)) return false;
  if (isMalleable(input.signature)) return false;
  try {
    const recovered = verifyTypedData(voucherDomain(cfg), SESSION_PAYMENT_TYPES,
      sessionPaymentValue(input), input.signature);
    return eqAddr(recovered, input.sessionKey);
  } catch { return false; }
}
