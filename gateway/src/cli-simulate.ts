import { createServer } from "node:http";
import { createGateway } from "./app.js";
import { loadConfig } from "./config.js";
import { SCENARIOS, type ScenarioName } from "./simulators.js";

/**
 * Usage: npm run simulate -- <normal|rogue-loop|rogue-injection|price-spike|sybil-ring>
 * Uses a running gateway at GATEWAY_URL if reachable; otherwise starts one
 * in-process (with GUARDRAIL_FAIL_OPEN honoured from env; pass --fail-open
 * for a standalone demo without graph-engine, which is announced loudly).
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const scenario = args.find(a => !a.startsWith("--")) as ScenarioName | undefined;
  if (!scenario || !(scenario in SCENARIOS)) {
    console.error(`usage: npm run simulate -- <${Object.keys(SCENARIOS).join("|")}> [--fail-open]`);
    process.exit(2);
  }
  const cfg = loadConfig(process.env, args.includes("--fail-open")
    ? { guardrailFailOpen: true } : {});
  if (cfg.guardrailFailOpen)
    console.error("WARNING: GUARDRAIL_FAIL_OPEN=true — graph-engine checks will not block (dev only).");

  let baseUrl = cfg.gatewayUrl;
  let close: (() => Promise<void>) | null = null;
  const reachable = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) })
    .then(r => r.ok).catch(() => false);
  if (!reachable) {
    const gateway = createGateway({ cfg });
    const server = createServer(gateway.app);
    gateway.attachTelemetry(server);
    await new Promise<void>(resolve => server.listen(cfg.port, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${cfg.port}`;
    close = () => new Promise<void>(resolve => server.close(() => resolve()));
    console.error(`no gateway at ${cfg.gatewayUrl}; started in-process gateway at ${baseUrl}`);
  }
  try {
    const report = await SCENARIOS[scenario]({ baseUrl, cfg });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (close) await close();
  }
}
main().catch(e => { console.error(e); process.exit(1); });
