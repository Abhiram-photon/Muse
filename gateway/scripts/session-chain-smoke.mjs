#!/usr/bin/env node
// Live chain-mode regression for an implicit, directly signed session payment.
// Run against a freshly deployed Anvil + graph/gateway stack:
//   npm run build && node scripts/session-chain-smoke.mjs
// DEPLOYMENTS_PATH may point at the Compose deployment JSON exported from the
// anvil container. No private key is needed by the gateway; this script only
// generates a throwaway session key for the local test.
import { getAddress, Interface, Wallet } from "ethers";
import { ANVIL, loadConfig } from "../dist/config.js";
import { VAULT_ABI } from "../dist/ledger.js";
import {
  decodePaymentRequired, signExact, signSessionPayment,
} from "../dist/x402.js";

const gatewayUrl = (process.env.GATEWAY_URL || "http://127.0.0.1:4021").replace(/\/$/, "");
const graphUrl = (process.env.GRAPH_ENGINE_URL || "http://127.0.0.1:8000").replace(/\/$/, "");
const adminToken = process.env.ADMIN_TOKEN || "aegis-dev-admin-token";
const agent = process.env.AGENT_ADDRESS || ANVIL.agent;
const seller = process.env.SELLER_ADDRESS || ANVIL.seller;
const adminHeaders = { "content-type": "application/json", "x-admin-token": adminToken };
const paymentHeaders = { "content-type": "application/json" };
const cfg = loadConfig({
  CHAIN_ID: process.env.CHAIN_ID || "31337",
  RPC_URL: process.env.RPC_URL || "http://127.0.0.1:8545",
  SETTLEMENT_MODE: "chain",
  DEPLOYMENTS_PATH: process.env.DEPLOYMENTS_PATH || "",
  OPERATOR_ADDRESS: process.env.OPERATOR_ADDRESS || ANVIL.operator,
  SELLER_ADDRESS: seller,
  ADMIN_TOKEN: adminToken,
  ALLOW_DEV_TOKENS: "true",
}, { quiet: true });
const vault = new Interface(VAULT_ABI);
const sessionWallet = Wallet.createRandom();
let sessionId;
let failure;

async function body(res) {
  const text = await res.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  if (!res.ok) throw new Error(`${res.status} ${text}`);
  return parsed;
}

async function rpc(method, params) {
  const res = await fetch(cfg.rpcUrl, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
  });
  const payload = await res.json();
  if (!res.ok || payload.error) throw new Error(`RPC ${method}: ${JSON.stringify(payload.error || payload)}`);
  return payload.result;
}

try {
  // Match the normal smoke setup so this check is self-contained on a fresh
  // Compose stack. The subsequent smoke script may safely repeat ingestion.
  for (const path of ["/ingest/policies", "/ingest/chain"]) {
    await body(await fetch(`${graphUrl}${path}`, {
      method: "POST", headers: adminHeaders, body: "{}",
    }));
  }
  await body(await fetch(`${gatewayUrl}/api/chaos/price-spike`, {
    method: "POST", headers: adminHeaders, body: JSON.stringify({ state: "off" }),
  }));

  const issued = await body(await fetch(`${gatewayUrl}/admin/session-keys`, {
    method: "POST", headers: adminHeaders,
    body: JSON.stringify({
      agent, sessionKey: sessionWallet.address,
      allowedSellers: [seller], allowedTools: ["market_alpha"],
      maxCalls: 5, maxSpendAtomic: "1000000", ttlSeconds: 3600,
    }),
  }));
  sessionId = issued.sessionId;
  if (!issued.onChainId) throw new Error(`session was not mirrored on-chain: ${JSON.stringify(issued)}`);

  const quoteRes = await fetch(`${gatewayUrl}/api/market-alpha`, { headers: { Prefer: "x402" } });
  if (quoteRes.status !== 402) throw new Error(`quote returned ${quoteRes.status}`);
  const required = decodePaymentRequired(quoteRes.headers.get("payment-required"));
  const payload = await signExact(sessionWallet, cfg, required);
  const authorization = payload.payload.authorization;
  const sessionPaymentSignature = await signSessionPayment(sessionWallet, cfg, {
    agent, sessionId: issued.onChainId, seller: required.accepts[0].payTo,
    amountAtomic: BigInt(required.accepts[0].amount), tool: "market_alpha",
    validBefore: Number(authorization.validBefore), nonce: authorization.nonce,
  });
  const request = {
    paymentPayload: payload, paymentRequirements: required.accepts[0],
    sessionPaymentSignature,
  };

  const verified = await body(await fetch(`${gatewayUrl}/verify`, {
    method: "POST", headers: paymentHeaders, body: JSON.stringify(request),
  }));
  if (!verified.isValid) throw new Error(`verify failed: ${JSON.stringify(verified)}`);
  const lockId = verified.extra?.lockId;
  if (!lockId) throw new Error(`verify returned no lock: ${JSON.stringify(verified)}`);

  // Prove the reservation belongs to the registered agent, not the session
  // key. This is the security-critical distinction in implicit sessions.
  const raw = await rpc("eth_call", [{
    to: cfg.allowanceVaultAddress,
    data: vault.encodeFunctionData("reservationState", [BigInt(lockId)]),
  }, "latest"]);
  const reservation = vault.decodeFunctionResult("reservationState", raw);
  if (getAddress(reservation[0]) !== getAddress(agent)) {
    throw new Error(`reservation owner ${reservation[0]} != registered agent ${agent}`);
  }

  const settled = await body(await fetch(`${gatewayUrl}/settle`, {
    method: "POST", headers: paymentHeaders, body: JSON.stringify(request),
  }));
  if (!settled.success) throw new Error(`settle failed: ${JSON.stringify(settled)}`);
  if (settled.amount !== required.accepts[0].amount) {
    throw new Error(`settled amount ${settled.amount} != quoted ${required.accepts[0].amount}`);
  }
  if (getAddress(settled.payer) !== getAddress(sessionWallet.address)) {
    throw new Error(`response payer ${settled.payer} is not the session signer`);
  }

  const state = await body(await fetch(`${gatewayUrl}/admin/state`, { headers: adminHeaders }));
  const session = state.sessions.find((s) => s.sessionId === sessionId);
  if (!session || session.callsUsed !== 1 || session.spentAtomic !== settled.amount) {
    throw new Error(`session accounting mismatch: ${JSON.stringify(session)}`);
  }
  console.log(JSON.stringify({
    result: "PASS", sessionId, onChainId: issued.onChainId, lockId,
    reservationAgent: reservation[0], sessionSigner: sessionWallet.address,
    settlementTransaction: settled.transaction, amountAtomic: settled.amount,
  }));
} catch (error) {
  failure = error;
} finally {
  if (sessionId) {
    try {
      await body(await fetch(`${gatewayUrl}/admin/session-keys/${sessionId}/revoke`, {
        method: "POST", headers: adminHeaders,
      }));
    } catch (error) {
      failure ??= error;
    }
  }
}

if (failure) throw failure;
console.log("SESSION_CHAIN_PASS");
