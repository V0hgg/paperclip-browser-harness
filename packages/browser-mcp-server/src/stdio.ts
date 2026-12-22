#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readConfigFromEnv } from "./config.js";
import { createBrowserMcpServer } from "./index.js";

export async function runServer() {
  const { server } = createBrowserMcpServer(readConfigFromEnv());
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

void runServer().catch((error) => {
  console.error(
    "Failed to start the Paperclip browser MCP server:",
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
});
