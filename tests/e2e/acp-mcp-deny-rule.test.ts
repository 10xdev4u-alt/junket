// e2e-matrix
// An editor's always-loaded MCP server has its tools advertised to the model on
// every turn, not found through toolbox. A deny rule naming one of them hides
// it in auto, while full access ignores MCP deny rules as on every MCP path and
// still advertises the tool. `acp.test.ts` drove this on the retired gateway
// route; every claim is about MCP tool advertisement under the permission mode,
// not the model's route (D-20).
import { expect, test } from "bun:test";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
import { MCP_TOOL_NAME } from "./fixtures/acp-mcp";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
} from "./fixtures/chat-completions";
import { startModernMcpHttpFixture } from "./fixtures/mcp-modern-http";

const TIMEOUT = 30_000;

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

// An editor's MCP server is always loaded, so its tools are advertised to the
// model on every turn, not found through toolbox. Full access ignores a deny
// rule on one of them, as on every MCP path; ask and auto leave it out.
test(
  "an always-loaded MCP tool a deny rule names is advertised in full access and left out in auto",
  async () => {
    for (const modeId of ["full-access", "auto"] as const) {
      const fixture = createConfiguredProviderFixture(scripted([
        (model) => configuredCompletion(model, "ACP rule complete"),
      ]));
      (fixture.settings as any).permission = { [MCP_TOOL_NAME]: "deny" };
      fixture.save();
      const httpFixture = startModernMcpHttpFixture("json");
      let client: AcpClient | undefined;
      try {
        client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
        await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, 1);
        const created = await client.request(
          "session/new",
          { cwd: fixture.workspace, mcpServers: [{ type: "http", name: "fixture", url: httpFixture.url, headers: [] }] },
          2,
        ) as any;
        expect(created.error).toBeUndefined();
        await client.readLine();
        await client.request("session/set_mode", { modeId }, 3);
        const prompt = await runPrompt(client, "Say hello.", TIMEOUT);
        expect(prompt.promptResult.result.stopReason).toBe("end_turn");
        // The first turn's wire tools use the chat-completions shape,
        // `{ type: "function", function: { name } }`
        // (src/gateway/chat_completions_protocol.zig:554-568), where the gateway
        // route wrote `{ name, inputSchema }` (the retired route's
        // `serializedToolNames` read `request.tools[].name`).
        const turn = turnRequests(fixture)[0]!;
        const names = ((turn.body?.tools ?? []) as any[]).map(tool => tool.function?.name ?? tool.name);
        expect([modeId, names.includes(MCP_TOOL_NAME)]).toEqual([modeId, modeId === "full-access"]);
      } finally {
        await client?.close();
        fixture.close();
        httpFixture.stop();
      }
    }
  },
  60_000,
);
