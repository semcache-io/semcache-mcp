#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  SERVER_NAME,
  SERVER_VERSION,
  formatHelpText,
  loadConfigFromEnv,
  parseCliArgs,
} from "./config.js";
import { createSemcacheMcpServer } from "./server.js";

function main(): void {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    process.stdout.write(`${formatHelpText()}\n`);
    return;
  }
  if (cli.version) {
    process.stdout.write(`${SERVER_NAME} ${SERVER_VERSION}\n`);
    return;
  }

  const config = loadConfigFromEnv(process.env, cli);
  const handle = serveStdio(() => createSemcacheMcpServer(config), {
    onerror: (err) => {
      console.error(`[${SERVER_NAME}] transport error:`, err.message);
    },
  });

  const shutdown = () => {
    void handle.close().finally(() => {
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

try {
  main();
} catch (err) {
  console.error(`[${SERVER_NAME}]`, err instanceof Error ? err.message : String(err));
  process.exit(1);
}
