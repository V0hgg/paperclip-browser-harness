import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readConfigFromEnv, type BrowserMcpConfig } from "./config.js";
import { createToolDefinitions, type BrowserToolDefinition, type BrowserToolOptions } from "./tools.js";

export function createBrowserMcpServer(
  config: BrowserMcpConfig = readConfigFromEnv(),
  options: Pick<BrowserToolOptions, "connect"> = {},
) {
  const server = new McpServer({
    name: "paperclip-browser",
    version: "0.1.0",
  });

  const tools: BrowserToolDefinition[] = createToolDefinitions({
    config,
    connect: options.connect,
  });

  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.schema.shape,
        annotations: tool.annotations,
      },
      tool.execute,
    );
  }

  return { server, tools };
}

export { createToolDefinitions } from "./tools.js";
export { readConfigFromEnv } from "./config.js";
export type { BrowserMcpConfig } from "./config.js";
export type { BrowserToolDefinition, BrowserToolOptions } from "./tools.js";
