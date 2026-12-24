import { createServer } from "node:http";
import { createGateway } from "./app.js";

const gateway = createGateway();
const server = createServer(gateway.app);
gateway.attachTelemetry(server);
server.listen(gateway.cfg.port, gateway.cfg.host, () => {
  console.log(JSON.stringify({
    ts: new Date().toISOString(), service: "gateway", event: "listening",
    host: gateway.cfg.host, port: gateway.cfg.port,
    network: gateway.cfg.network, settlementMode: gateway.cfg.settlementMode,
    graphEngineUrl: gateway.cfg.graphEngineUrl,
    guardrailFailOpen: gateway.cfg.guardrailFailOpen,
  }));
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
