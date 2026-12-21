import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { JsonObject } from "./contracts.js";

export function toAppServerMcpServers(
  servers: ProviderSessionConfig["mcpServers"],
): JsonObject[] {
  return Object.entries(servers)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, server]) => {
      if (server.type === "stdio") {
        return {
          transport: "stdio",
          name,
          command: server.command,
          ...(server.args?.length ? { args: [...server.args] } : {}),
          ...(Object.keys(server.env ?? {}).length ? { env: { ...server.env } } : {}),
        };
      }
      if (server.type === "http") {
        return {
          transport: "http",
          name,
          url: server.url,
          ...(Object.keys(server.headers ?? {}).length
            ? { headers: { ...server.headers } }
            : {}),
        };
      }
      throw new Error(`MCP server ${name} uses SSE, which vibe-app-server does not accept`);
    });
}
