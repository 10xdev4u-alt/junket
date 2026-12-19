// e2e-matrix
// A server's reply or listed tool nested past 128 levels is refused and the ACP
// session goes on, while a structured result nested exactly 128 levels deep
// reaches the model as before. `acp.test.ts` drove these on the retired gateway
// route; the limit is in junket's MCP JSON reader, not the model's route (D-20).
import { expect, test } from "bun:test";
import { join } from "node:path";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
import { MCP_TOOL_NAME } from "./fixtures/acp-mcp";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
  toolResultText,
} from "./fixtures/chat-completions";

const TIMEOUT = 30_000;
const MCP_LEGACY_FIXTURE = join(import.meta.dirname, "fixtures", "mcp-legacy-stdio.mjs");

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

/// One scripted reply per turn; the title carries the prompt alone and is
/// answered without taking a step, and an auto-mode review is answered clear.
function scripted(replies: Array<(model: string) => Response>) {
  let turn = 0;
  return (body: any) => {
    if (isReview(body)) {
      return configuredToolCompletion(body.model, "permission_decision", {
        decision: "clear",
        rationale: "fixture review",
      });
    }
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    const reply = replies[turn];
    turn += 1;
    return reply ? reply(body.model) : configuredCompletion(body.model, "done");
  };
}

/// The conversation's requests: the prompt's and one after each tool call. A
/// title carries one message, and a review rides as a `permission_decision`
/// call, so neither is here.
function turnRequests(fixture: Fixture) {
  return fixture.requests.filter(entry =>
    (entry.body?.messages?.length ?? 0) > 1 && !isReview(entry.body));
}

/// The supplied legacy stdio server, nesting the JSON at one site to a depth.
function acpLegacyDeepServer(site: string, depth: number) {
  return {
    name: "fixture",
    command: process.execPath,
    args: [MCP_LEGACY_FIXTURE],
    env: [
      { name: "JUNKET_MCP_LEGACY_VERSION", value: "2025-11-25" },
      { name: "JUNKET_MCP_DEEP_SITE", value: site },
      { name: "JUNKET_MCP_DEEP_DEPTH", value: String(depth) },
    ],
  };
}

// A server's JSON is written again by `std.json.Stringify`, which holds 256 levels in a safe build, so junket
// refuses a result or a listed tool nested past 128 levels (`src/core/mcp/server_json_depth.zig`). The same
// cases through `junket mcp` are in mcp-stdio.test.ts.
for (const [site, depth, listsDeepTool] of [
  ["structured", 258, false],
  ["content_meta", 258, false],
  ["tool_meta", 258, true],
  ["tool_icons", 129, true],
] as const) {
  test(
    `a server's ${site} nested ${depth} levels deep is refused and the ACP session goes on`,
    async () => {
      const fixture = createConfiguredProviderFixture(scripted([
        (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select"),
        (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "hi" } }, "call"),
        ...(listsDeepTool
          ? [(model: string) => configuredToolCompletion(model, "toolbox", { open: "mcp_fixture_deep" }, "select_deep")]
          : []),
        (model) => configuredCompletion(model, "deep done"),
      ]));
      let client: AcpClient | undefined;
      try {
        client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
        await client.request("initialize", { protocolVersion: 1 }, 1);
        const created = await client.request("session/new", {
          cwd: fixture.workspace,
          mcpServers: [acpLegacyDeepServer(site, depth)],
        }, 2) as any;
        expect(created.error).toBeUndefined();
        await client.readLine();
        await client.request("session/set_mode", { modeId: "auto" }, 3);
        const prompt = await runPrompt(client, "Call the supplied MCP echo tool.", TIMEOUT);
        // Not a panic or a hang: without the limit junket aborts on these and the prompt never ends.
        expect(prompt.promptResult.result.stopReason).toBe("end_turn");
        expect(client.stderr).toBe("");
        const turns = turnRequests(fixture);
        expect(turns).toHaveLength(listsDeepTool ? 4 : 3);
        if (listsDeepTool) {
          expect(toolResultText(turns[3]!.body, "select_deep")).toContain("Nothing named mcp_fixture_deep is in the toolbox menu");
          expect(toolResultText(turns[3]!.body, "call")).toContain("LEGACY_MCP_TOOL_RESULT");
        } else {
          expect(toolResultText(turns[2]!.body, "call")).toContain(
            "MCP protocol failure: the server's reply is nested deeper than junket accepts (128 levels)",
          );
        }
      } finally {
        await client?.close();
        fixture.close();
      }
    },
    TIMEOUT,
  );
}

test(
  "a server's structured result nested 128 levels deep reaches the model through ACP as before",
  async () => {
    const fixture = createConfiguredProviderFixture(scripted([
      (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select"),
      (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "hi" } }, "call"),
      (model) => configuredCompletion(model, "deep ok done"),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await client.request("initialize", { protocolVersion: 1 }, 1);
      const created = await client.request("session/new", {
        cwd: fixture.workspace,
        mcpServers: [acpLegacyDeepServer("structured", 128)],
      }, 2) as any;
      expect(created.error).toBeUndefined();
      await client.readLine();
      await client.request("session/set_mode", { modeId: "auto" }, 3);
      const prompt = await runPrompt(client, "Call the supplied MCP echo tool.", TIMEOUT);
      expect(prompt.promptResult.result.stopReason).toBe("end_turn");
      expect(toolResultText(turnRequests(fixture)[2]!.body, "call")).toContain("LEGACY_MCP_TOOL_RESULT");
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);
