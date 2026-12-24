import { isAddress, getAddress } from "ethers";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ANVIL = {
  operator: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  agent: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  seller: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
  rogue: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
  attacker: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
} as const;

// Deterministic first-deployment addresses on a fresh Anvil/Hardhat chain;
// overridden by env once contracts are deployed.
export const DEFAULT_MOCK_USDC = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
export const DEFAULT_VAULT = "0x5FC8d32690cc91D4c39d9d3abcBD16989F875707";
// Public Anvil/Hardhat dev key for account 0 — local only, never a real key.
export const DEV_OPERATOR_KEY =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

export type SettlementMode = "local-ledger" | "chain";

export interface GatewayConfig {
  host: string;
  port: number;
  chainId: number;
  network: string; // CAIP-2
  rpcUrl: string;
  mockUsdcAddress: string;
  allowanceVaultAddress: string;
  /** Deployments JSON consulted for contract addresses (see loadConfig). */
  deploymentsPath: string;
  graphEngineUrl: string;
  gatewayUrl: string;
  settlementMode: SettlementMode;
  operatorPrivateKey: string;
  operatorAddress: string;
  sellerAddress: string;
  adminToken: string;
  telemetryToken: string;
  corsOrigins: string[];
  guardrailFailOpen: boolean;
  graphTimeoutMs: number;
  /** Spend caps in atomic USDC units (6dp). */
  perTxCapAtomic: number;
  hourlyCapAtomic: number;
  dailyCapAtomic: number;
  velocityLimitPerMin: number;
  velocityCooldownMs: number;
  /** Client-side price-spike helper ceiling, atomic units. */
  maxPriceAtomic: number;
  /** Per-IP fixed-window rate limits (requests/minute). */
  rateLimitPerMin: number;
  sensitiveRateLimitPerMin: number;
  /** Verify->settle fund-lock lifetime (ms). */
  paymentLockTtlMs: number;
  /** How long an Idempotency-Key response is replayable (ms). */
  idempotencyTtlMs: number;
  /** When true, every payment must present a valid session key. */
  sessionKeyRequired: boolean;
  /** Payments at/above this atomic amount pause for HITL approval (0=off). */
  hitlAmountThresholdAtomic: number;
  /** Payments with agentTrust below this pause for HITL approval (0=off). */
  hitlMinAgentTrust: number;
  /** HITL approval window (ms); timeout auto-rejects and refunds the lock. */
  hitlTtlMs: number;
  /** Background sweeper cadence for lock/HITL expiry (ms). */
  hitlSweepMs: number;
  /** Optional second factor for HITL decisions (x-approver-token). */
  approverToken: string;
  quiet: boolean;
}

export const DEV_ADMIN_TOKEN = "aegis-dev-admin-token";
export const DEV_TELEMETRY_TOKEN = "aegis-dev-telemetry-token";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

function addr(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const v = env[key]?.trim();
  if (!v) return getAddress(fallback);
  if (!isAddress(v)) throw new Error(`Invalid address in ${key}: ${v}`);
  return getAddress(v);
}
interface NumOpts { integer?: boolean; min?: number; max?: number }
function num(env: NodeJS.ProcessEnv, key: string, fallback: number,
             opts: NumOpts = {}): number {
  const v = env[key]?.trim();
  if (!v) return fallback;
  const n = Number(v);
  const min = opts.min ?? 0;
  if (!Number.isFinite(n) || n < min ||
      (opts.max !== undefined && n > opts.max) ||
      (opts.integer && !Number.isInteger(n))) {
    throw new Error(
      `Invalid number in ${key}: ${v} (expected ${opts.integer ? "an integer " : ""}` +
      `in [${min}, ${opts.max ?? "inf"}])`);
  }
  return n;
}

/**
 * Contract-address resolution order (MOCK_USDC_ADDRESS /
 * ALLOWANCE_VAULT_ADDRESS):
 *   1. a non-zero env value;
 *   2. the deployments JSON at DEPLOYMENTS_PATH (keys mockUsdc /
 *      allowanceVault, as written by contracts/script/Deploy.s.sol) —
 *      this is what compose uses: it may start the gateway with zero
 *      placeholder env values before addresses are pinned in .env;
 *   3. the deterministic fresh-Anvil defaults above (appropriate only
 *      for the standard local deployment sequence).
 * When DEPLOYMENTS_PATH is unset, the repo's contracts/deployments/
 * local.json is tried if present. An explicitly set but unreadable /
 * malformed DEPLOYMENTS_PATH is a startup error when it is needed.
 * In chain mode a still-zero address after all fallbacks (e.g. via
 * config overrides) fails startup instead of settling against 0x0.
 */
function readDeployments(env: NodeJS.ProcessEnv):
    { mockUsdc?: string; allowanceVault?: string } {
  const explicit = env.DEPLOYMENTS_PATH?.trim();
  let path = explicit ? resolve(explicit) : "";
  if (!path) {
    const here = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      resolve(process.cwd(), "contracts/deployments/local.json"),
      resolve(process.cwd(), "../contracts/deployments/local.json"),
      join(here, "../../contracts/deployments/local.json"),
      join(here, "../../../contracts/deployments/local.json"),
    ];
    path = candidates.find(p => existsSync(p)) ?? "";
    if (!path) return {};
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch (e) {
    throw new Error(
      `DEPLOYMENTS_PATH ${path} is unreadable/malformed: ` +
      (e instanceof Error ? e.message : String(e)));
  }
  const pick = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = parsed[k];
      if (typeof v === "string" && isAddress(v) && getAddress(v) !== ZERO_ADDRESS)
        return getAddress(v);
    }
    return undefined;
  };
  return {
    mockUsdc: pick("mockUsdc", "mockUsdcAddress", "MOCK_USDC_ADDRESS"),
    allowanceVault: pick("allowanceVault", "allowanceVaultAddress",
                         "ALLOWANCE_VAULT_ADDRESS"),
  };
}
function contractAddr(env: NodeJS.ProcessEnv, key: string,
                      deployed: string | undefined, fallback: string): string {
  const v = env[key]?.trim();
  if (v) {
    if (!isAddress(v)) throw new Error(`Invalid address in ${key}: ${v}`);
    if (getAddress(v) !== ZERO_ADDRESS) return getAddress(v);
    // Zero placeholder (compose): fall through to deployments/defaults.
  }
  return deployed ?? getAddress(fallback);
}
const usdToAtomic = (usd: number) => Math.round(usd * 1_000_000);

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<GatewayConfig> = {},
): GatewayConfig {
  const chainId = num(env, "CHAIN_ID", 31337, { integer: true, min: 1, max: Number.MAX_SAFE_INTEGER });
  const mode = (env.SETTLEMENT_MODE?.trim() || "local-ledger") as SettlementMode;
  if (mode !== "local-ledger" && mode !== "chain")
    throw new Error(`SETTLEMENT_MODE must be local-ledger|chain, got ${mode}`);
  const needsDeployments = ["MOCK_USDC_ADDRESS", "ALLOWANCE_VAULT_ADDRESS"]
    .some(k => { const v = env[k]?.trim();
                 return !v || (isAddress(v) && getAddress(v) === ZERO_ADDRESS); });
  const deployments = needsDeployments ? readDeployments(env) : {};
  const port = num(env, "GATEWAY_PORT", num(env, "PORT", 4021, { integer: true, max: 65535 }),
    { integer: true, max: 65535 });
  const cfg: GatewayConfig = {
    host: env.HOST?.trim() || "0.0.0.0",
    port,
    chainId,
    network: `eip155:${chainId}`,
    rpcUrl: env.RPC_URL?.trim() || "http://127.0.0.1:8545",
    mockUsdcAddress: contractAddr(env, "MOCK_USDC_ADDRESS",
      deployments.mockUsdc, DEFAULT_MOCK_USDC),
    allowanceVaultAddress: contractAddr(env, "ALLOWANCE_VAULT_ADDRESS",
      deployments.allowanceVault, DEFAULT_VAULT),
    deploymentsPath: env.DEPLOYMENTS_PATH?.trim() ?? "",
    graphEngineUrl: (env.GRAPH_ENGINE_URL?.trim() || "http://127.0.0.1:8000").replace(/\/$/, ""),
    gatewayUrl: (env.GATEWAY_URL?.trim() || `http://127.0.0.1:${port}`).replace(/\/$/, ""),
    settlementMode: mode,
    // Optional: chain settlement uses the operator's unlocked Anvil
    // account, so no key is required (or wanted) in the gateway process.
    operatorPrivateKey: env.OPERATOR_PRIVATE_KEY?.trim() || "",
    operatorAddress: addr(env, "OPERATOR_ADDRESS", ANVIL.operator),
    sellerAddress: addr(env, "SELLER_ADDRESS", ANVIL.seller),
    adminToken: env.ADMIN_TOKEN?.trim() || DEV_ADMIN_TOKEN,
    telemetryToken: env.TELEMETRY_TOKEN?.trim() || DEV_TELEMETRY_TOKEN,
    corsOrigins: (env.CORS_ORIGINS?.trim() || "http://localhost:5173,http://127.0.0.1:5173")
      .split(",").map((s) => s.trim()).filter(Boolean),
    guardrailFailOpen: env.GUARDRAIL_FAIL_OPEN?.trim().toLowerCase() === "true",
    graphTimeoutMs: num(env, "GRAPH_TIMEOUT_MS", 2000, { integer: true, min: 1, max: 60_000 }),
    perTxCapAtomic: usdToAtomic(num(env, "PER_TX_CAP_USD", 1.0, { max: 1_000_000_000 })),
    hourlyCapAtomic: usdToAtomic(num(env, "HOURLY_CAP_USD", 5.0, { max: 1_000_000_000 })),
    dailyCapAtomic: usdToAtomic(num(env, "DAILY_CAP_USD", 20.0, { max: 1_000_000_000 })),
    velocityLimitPerMin: num(env, "VELOCITY_LIMIT_PER_MIN", 20, { integer: true, max: 100_000 }),
    velocityCooldownMs: num(env, "VELOCITY_COOLDOWN_MS", 60_000, { integer: true, max: 86_400_000 }),
    maxPriceAtomic: usdToAtomic(num(env, "MAX_PRICE_USD", 1.0, { max: 1_000_000_000 })),
    rateLimitPerMin: num(env, "RATE_LIMIT_PER_MIN", 1200, { integer: true, max: 1_000_000 }),
    sensitiveRateLimitPerMin: num(env, "SENSITIVE_RATE_LIMIT_PER_MIN", 300, { integer: true, max: 1_000_000 }),
    paymentLockTtlMs: num(env, "PAYMENT_LOCK_TTL_MS", 120_000, { integer: true, min: 1, max: 604_800_000 }),
    idempotencyTtlMs: num(env, "IDEMPOTENCY_TTL_MS", 3_600_000, { integer: true, min: 1, max: 2_592_000_000 }),
    sessionKeyRequired: env.SESSION_KEY_REQUIRED?.trim().toLowerCase() === "true",
    hitlAmountThresholdAtomic: env.HITL_AMOUNT_THRESHOLD_ATOMIC?.trim()
      ? num(env, "HITL_AMOUNT_THRESHOLD_ATOMIC", 0, { integer: true, max: Number.MAX_SAFE_INTEGER })
      : usdToAtomic(num(env, "HITL_AMOUNT_THRESHOLD_USD", 0.5)),
    hitlMinAgentTrust: num(env, "HITL_MIN_AGENT_TRUST", 0, { max: 1 }),
    hitlTtlMs: num(env, "HITL_TTL_MS", 900_000, { integer: true, min: 1, max: 604_800_000 }),
    hitlSweepMs: num(env, "HITL_SWEEP_MS", 1000, { integer: true, min: 1, max: 60_000 }),
    approverToken: env.HITL_APPROVER_TOKEN?.trim() || env.APPROVER_TOKEN?.trim() || "",
    quiet: env.NODE_ENV === "test" || env.QUIET === "true",
  };
  const merged = { ...cfg, ...overrides };
  for (const [key, value] of [
    ["PAYMENT_LOCK_TTL_MS", merged.paymentLockTtlMs],
    ["IDEMPOTENCY_TTL_MS", merged.idempotencyTtlMs],
    ["HITL_TTL_MS", merged.hitlTtlMs],
    ["HITL_SWEEP_MS", merged.hitlSweepMs],
  ] as const) {
    if (!(value > 0)) throw new Error(`${key} must be > 0, got ${value}`);
  }
  if (merged.hitlMinAgentTrust < 0 || merged.hitlMinAgentTrust > 1)
    throw new Error(`HITL_MIN_AGENT_TRUST must be within [0,1], got ${merged.hitlMinAgentTrust}`);
  // Fail loudly (or refuse) on well-known dev secrets. The dev tokens/keys
  // are public; accepting them silently outside a laptop demo hands admin
  // control to anyone who can reach the port. Production mode refuses
  // unless the operator explicitly opts in with ALLOW_DEV_TOKENS=true
  // (the bundled docker-compose local demo does, with loopback-only ports).
  const usingDevSecrets =
    merged.adminToken === DEV_ADMIN_TOKEN ||
    merged.telemetryToken === DEV_TELEMETRY_TOKEN ||
    merged.operatorPrivateKey === DEV_OPERATOR_KEY;
  if (usingDevSecrets && env.NODE_ENV === "production" &&
      env.ALLOW_DEV_TOKENS?.trim().toLowerCase() !== "true") {
    throw new Error(
      "Refusing to start in production with default dev token/key: set " +
      "ADMIN_TOKEN, TELEMETRY_TOKEN and OPERATOR_PRIVATE_KEY, or set " +
      "ALLOW_DEV_TOKENS=true for a local-only demo");
  }
  if (usingDevSecrets && !merged.quiet) {
    console.warn(JSON.stringify({ level: "warn", service: "gateway",
      msg: "default dev token/key in use — local demo only, override " +
           "ADMIN_TOKEN/TELEMETRY_TOKEN/OPERATOR_PRIVATE_KEY before exposing" }));
  }
  if (merged.settlementMode === "chain" &&
      (merged.mockUsdcAddress === ZERO_ADDRESS ||
       merged.allowanceVaultAddress === ZERO_ADDRESS)) {
    // Fatal in chain mode: settling against 0x0 can never succeed and
    // would only surface as opaque RPC failures per payment. Zero env
    // placeholders already fell back to DEPLOYMENTS_PATH/defaults above,
    // so reaching here means an explicit zero override.
    throw new Error(
      "SETTLEMENT_MODE=chain with zero contract address(es): set " +
      "MOCK_USDC_ADDRESS/ALLOWANCE_VAULT_ADDRESS or DEPLOYMENTS_PATH " +
      "to the deployments JSON written by Deploy.s.sol");
  }
  if (merged.guardrailFailOpen && env.NODE_ENV === "production" &&
      env.ALLOW_DEV_TOKENS?.trim().toLowerCase() !== "true") {
    throw new Error("GUARDRAIL_FAIL_OPEN=true is not permitted in production");
  }
  return merged;
}
