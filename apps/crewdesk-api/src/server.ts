// Entry point: `bun src/server.ts`. See docs/API.md for the environment variables.

import { createApp } from "./app";
import { isLoopbackHost, loadConfig } from "./config";

const config = loadConfig();
const { api, store } = await createApp(config);

if (!isLoopbackHost(config.host) && config.apiToken === null) {
  console.warn(`[crewdesk] listening on ${config.host} without API_TOKEN: anyone who can reach it can read and write`);
}

const server = Bun.serve({
  hostname: config.host,
  port: config.port,
  maxRequestBodySize: config.maxBodyBytes,
  fetch: (request) => api.fetch(request),
});

console.log(
  `[crewdesk] listening on http://${server.hostname}:${server.port} (store: ${store.db.dialect}${
    config.apiToken ? ", bearer auth on" : ""
  })`,
);

async function shutdown(signal: string): Promise<void> {
  console.log(`[crewdesk] ${signal}: closing`);
  await server.stop();
  await store.db.close();
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
