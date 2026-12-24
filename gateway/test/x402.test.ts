import { describe, expect, it } from "vitest";
import { loadConfig, ANVIL } from "../src/config.js";
import {
  decodePaymentPayload, decodePaymentRequired, decodeSettlement, encodeHeader,
  signExact, signVoucher, verifyPayment, type PaymentRequired,
} from "../src/x402.js";
import { devWallet } from "../src/simulators.js";
import { checkPriceSpike } from "../src/guardrail.js";

const cfg = loadConfig({}, { quiet: true });
const required: PaymentRequired = {
  x402Version: 2, error: "PAYMENT_REQUIRED",
  resource: { url: "http://localhost:4021/api/market-alpha",
              description: "Market alpha signal", mimeType: "application/json" },
  accepts: [
    { scheme: "exact", network: "eip155:31337", amount: "2000",
      asset: cfg.mockUsdcAddress, payTo: cfg.sellerAddress, maxTimeoutSeconds: 60,
      extra: { name: "Mock USD Coin", version: "2", assetTransferMethod: "eip3009" } },
    { scheme: "upto", network: "eip155:31337", amount: "2000",
      asset: cfg.mockUsdcAddress, payTo: cfg.sellerAddress, maxTimeoutSeconds: 60,
      extra: { name: "Mock USD Coin", version: "2", assetTransferMethod: "voucher",
               vault: cfg.allowanceVaultAddress, maxAmount: "2000" } },
  ],
};

describe("x402 headers", () => {
  it("round-trips PaymentRequired / PaymentPayload / SettlementResponse", async () => {
    expect(decodePaymentRequired(encodeHeader(required))).toEqual(required);
    const payload = await signExact(devWallet(1), cfg, required);
    expect(decodePaymentPayload(encodeHeader(payload))).toEqual(payload);
    const settlement = { success: true, transaction: "0xabc", network: "eip155:31337",
                         amount: "2000", payer: ANVIL.agent };
    expect(decodeSettlement(encodeHeader(settlement))).toEqual(settlement);
  });
  it("rejects malformed base64, non-JSON and schema violations", () => {
    expect(() => decodePaymentRequired("not!!base64")).toThrow();
    expect(() => decodePaymentRequired(Buffer.from("hello").toString("base64"))).toThrow();
    expect(() => decodePaymentRequired(encodeHeader({ x402Version: 1 }))).toThrow(/schema/);
    const badAmount = structuredClone(required);
    badAmount.accepts[0].amount = "0.002";
    expect(() => decodePaymentRequired(encodeHeader(badAmount))).toThrow(/schema/);
    const badNonce = encodeHeader({ x402Version: 2, resource: required.resource,
      accepted: required.accepts[0],
      payload: { signature: "0x" + "11".repeat(65),
                 authorization: { from: ANVIL.agent, to: ANVIL.seller, value: "2000",
                   validAfter: "0", validBefore: "9999999999", nonce: "0x1234" } } });
    expect(() => decodePaymentPayload(badNonce)).toThrow(/schema/);
  });
});

describe("verifyPayment", () => {
  it("accepts a real EIP-712 exact signature from Anvil acct1", async () => {
    const payload = await signExact(devWallet(1), cfg, required);
    const v = verifyPayment(payload, required.accepts[0], cfg);
    expect(v.isValid).toBe(true);
    expect(v.payer).toBe(ANVIL.agent);
    expect(v.amountAtomic).toBe(2000n);
  });
  it("rejects expired, wrong payTo, wrong amount, replayed nonce, malleable sig", async () => {
    const agent = devWallet(1);
    const expired = await signExact(agent, cfg, required,
      { validBefore: Math.floor(Date.now() / 1000) - 10 });
    expect(verifyPayment(expired, required.accepts[0], cfg).invalidReason).toBe("EXPIRED");

    const poisoned = await signExact(agent, cfg, required, { toOverride: ANVIL.attacker });
    expect(verifyPayment(poisoned, required.accepts[0], cfg).invalidReason).toBe("PAYTO_MISMATCH");

    const cheap = await signExact(agent, cfg, required, { valueOverride: "1" });
    expect(verifyPayment(cheap, required.accepts[0], cfg).invalidReason).toBe("AMOUNT_MISMATCH");

    const ok = await signExact(agent, cfg, required);
    const nonce = "authorization" in ok.payload ? ok.payload.authorization.nonce : "";
    expect(verifyPayment(ok, required.accepts[0], cfg,
      { nonceUsed: (_f, n) => n === nonce }).invalidReason).toBe("NONCE_REPLAY");

    // Malleate: s' = n - s, flip v.
    const sig = ok.payload.signature;
    const n = BigInt("0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141");
    const s = BigInt("0x" + sig.slice(66, 130));
    const vByte = parseInt(sig.slice(130, 132), 16);
    const malleated = sig.slice(0, 66)
      + (n - s).toString(16).padStart(64, "0")
      + (vByte === 27 ? "1c" : "1b");
    const bad = { ...ok, payload: { ...ok.payload, signature: malleated } };
    expect(verifyPayment(bad as typeof ok, required.accepts[0], cfg).invalidReason)
      .toBe("MALLEABLE_SIGNATURE");
  });
  it("verifies upto vouchers and enforces sequence/cumulative/over-claim", async () => {
    const agent = devWallet(1);
    const v1 = await signVoucher(agent, cfg, required,
      { escrowId: "7", sequence: "1", cumulativeAmount: "1000" });
    const ok = verifyPayment(v1, required.accepts[1], cfg);
    expect(ok.isValid).toBe(true);
    expect(ok.amountAtomic).toBe(1000n);

    const escrow = { agent: ANVIL.agent, seller: ANVIL.seller, maxAmount: 2000n,
                     settledAmount: 1000n, lastSequence: 1n,
                     validBefore: 9999999999n, closed: false };
    expect(verifyPayment(v1, required.accepts[1], cfg, { escrow }).invalidReason)
      .toBe("SEQUENCE_REGRESSION");
    const v2 = await signVoucher(agent, cfg, required,
      { escrowId: "7", sequence: "2", cumulativeAmount: "2000" });
    const delta = verifyPayment(v2, required.accepts[1], cfg, { escrow });
    expect(delta.isValid).toBe(true);
    expect(delta.amountAtomic).toBe(1000n);
    const over = await signVoucher(agent, cfg, required,
      { escrowId: "7", sequence: "3", cumulativeAmount: "2001" });
    expect(verifyPayment(over, required.accepts[1], cfg, { escrow }).invalidReason)
      .toBe("OVER_CLAIM");
  });
});

describe("price-spike client helper", () => {
  it("rejects >max and >10x baseline, accepts normal prices", () => {
    expect(checkPriceSpike(2000n, { maxAtomic: 1_000_000n, baselineAtomic: 2000n }).ok).toBe(true);
    expect(checkPriceSpike(45_000_000n, { maxAtomic: 1_000_000n, baselineAtomic: 2000n }).ok).toBe(false);
    expect(checkPriceSpike(25_000n, { maxAtomic: 1_000_000n, baselineAtomic: 2000n }).ok).toBe(false);
  });
});
