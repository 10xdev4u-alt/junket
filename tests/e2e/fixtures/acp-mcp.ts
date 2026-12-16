// The MCP server an ACP case supplies, and the tool name it answers on,
// shared by the suites that drive it.

import type { startModernMcpHttpFixture } from "./mcp-modern-http";

export const MCP_TOOL_NAME = "mcp_fixture_echo";

export function acpHttpServer(
  fixture: ReturnType<typeof startModernMcpHttpFixture>,
  workspace: string,
) {
  return {
    type: "http",
    name: "fixture",
    url: fixture.url,
    headers: [{ name: "X-Workspace", value: workspace }],
  };
}
