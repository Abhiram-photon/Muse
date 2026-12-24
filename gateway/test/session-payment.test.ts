import { Interface, keccak256, toUtf8Bytes, Wallet } from "ethers";
import { describe, expect, it } from "vitest";
import { ANVIL, loadConfig } from "../src/config.js";
import { ChainLedger, VAULT_ABI, type ReservePaymentInput } from "../src/ledger.js";
import {
  signSessionPayment, toolHashOf, verifySessionPayment,
} from "../src/x402.js";

const SESSION_PAYMENT_EVENT =
  "ReservationCreated(uint256,address,address,uint256,uint256,bool,bytes32,uint256)";

function rpcResponse(result: unknown): Response {
  return { ok: true, json: async () => ({ jsonrpc: "2.0", id: 1, result }) } as Response;
}

describe("direct session-key vault payments", () => {
  it("binds the SessionPayment signature to the registered agent and encodes reserveSessionPayment", async () => {
    const cfg = loadConfig({}, {
      quiet: true, settlementMode: "chain", rpcUrl: "http://127.0.0.1:8545",
    });
    const sessionWallet = Wallet.createRandom();
    const validBefore = Math.floor(Date.now() / 1000) + 300;
    const nonce = "0x" + "11".repeat(32);
    const proof = {
      agent: ANVIL.agent, sessionId: "1", seller: ANVIL.seller,
      amountAtomic: 2000n, tool: "market_alpha", validBefore, nonce,
    };
    const signature = await signSessionPayment(sessionWallet, cfg, proof);
    expect(verifySessionPayment(cfg, {
      ...proof, sessionKey: sessionWallet.address, signature,
    })).toBe(true);
    expect(verifySessionPayment(cfg, {
      ...proof, agent: ANVIL.attacker,
      sessionKey: sessionWallet.address, signature,
    })).toBe(false);

    let sentData: string | undefined;
    const fetchFn = (async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        method: string; params: [{ data?: string }];
      };
      if (body.method === "eth_call") return rpcResponse("0x");
      if (body.method === "eth_sendTransaction") {
        sentData = body.params[0].data;
        return rpcResponse("0x" + "ab".repeat(32));
      }
      if (body.method === "eth_getTransactionReceipt") {
        return rpcResponse({
          status: "0x1",
          logs: [{
            address: cfg.allowanceVaultAddress,
            topics: [keccak256(toUtf8Bytes(SESSION_PAYMENT_EVENT)),
              "0x" + "00".repeat(31) + "01"],
          }],
        });
      }
      throw new Error(`unexpected RPC method ${body.method}`);
    }) as typeof fetch;
    const ledger = new ChainLedger(cfg, fetchFn);
    const input: ReservePaymentInput = {
      scheme: "exact", agent: ANVIL.agent, seller: ANVIL.seller,
      amountAtomic: 2000n, ttlMs: 60_000,
      paymentRef: "0x" + "22".repeat(32), hold: false,
      authorization: {
        from: sessionWallet.address, to: ANVIL.seller, value: "2000",
        validAfter: "0", validBefore: String(validBefore), nonce,
      },
      signature,
      sessionOnChainId: "1", sessionVaultBalance: true,
      sessionPaymentSignature: signature, toolHash: toolHashOf("market_alpha"),
    };
    const result = await ledger.reservePayment(input);
    expect(result.lockId).toBe("1");
    expect(sentData).toBeDefined();
    const decoded = new Interface(VAULT_ABI).decodeFunctionData(
      "reserveSessionPayment", sentData!);
    expect(decoded[0]).toBe(1n);
    expect(decoded[1].toLowerCase()).toBe(ANVIL.seller.toLowerCase());
    expect(decoded[2]).toBe(2000n);
    expect(decoded[6]).toBe(BigInt(validBefore));
    expect(decoded[7]).toBe(nonce);
    expect(decoded[8]).toBe(signature);
  });

  it("rejects a direct vault payment without its SessionPayment signature", async () => {
    const cfg = loadConfig({}, { quiet: true, settlementMode: "chain" });
    const ledger = new ChainLedger(cfg, (async () => {
      throw new Error("RPC must not be called");
    }) as typeof fetch);
    await expect(ledger.reservePayment({
      scheme: "exact", agent: ANVIL.agent, seller: ANVIL.seller,
      amountAtomic: 2000n, ttlMs: 60_000, paymentRef: "0x" + "22".repeat(32),
      hold: false,
      authorization: {
        from: Wallet.createRandom().address, to: ANVIL.seller, value: "2000",
        validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 300),
        nonce: "0x" + "11".repeat(32),
      },
      signature: "0x" + "00".repeat(65), sessionOnChainId: "1",
      sessionVaultBalance: true,
    })).rejects.toThrow("SESSION_VAULT_PAYMENT_INVALID");
  });
});
