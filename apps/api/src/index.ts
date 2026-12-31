import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { prisma } from "./infrastructure/database/client.js";
import { createServices } from "./container.js";

const config = loadConfig();
const services = createServices(prisma, config.auth);
const app = buildApp({ services });

async function shutdown(signal: string) {
  app.log.info({ signal }, "shutting down");
  try {
    // app.close() runs onClose hooks, including Prisma $disconnect.
    await app.close();
    process.exit(0);
  } catch (error) {
    app.log.error(error);
    process.exit(1);
  }
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

async function start() {
  try {
    await app.listen({
      host: "0.0.0.0",
      port: config.PORT
    });
  } catch (error) {
    app.log.error(error);
    process.exit(1);
  }
}

void start();
