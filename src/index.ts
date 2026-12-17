import { createOpsRelayApp } from "./api/app.js";
import { loadConfig } from "./core/config.js";
import { logger } from "./core/logger.js";

const config = loadConfig();
const instance = createOpsRelayApp(config);

const server = instance.app.listen(config.port, () => {
  const mode = instance.orchestrator.getModeInfo();
  logger.info("OpsRelay AI server listening", {
    port: config.port,
    url: `http://localhost:${config.port}`,
    orchestratorMode: mode.mode,
    model: mode.model,
  });
  console.log(`\n  OpsRelay AI running at http://localhost:${config.port}`);
  console.log(`  Orchestrator: ${mode.mode} (${mode.model})\n`);
});

function shutdown(signal: string): void {
  logger.info("Shutting down OpsRelay AI", { signal });
  server.close(() => {
    instance.close();
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
