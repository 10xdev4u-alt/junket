// e2e-matrix
// Where a context notice goes on a configured connection: an editor that
// advertises ACP v1 session notices reads it as a `notice` update, and an editor
// that does not reads it as agent text, as before. `acp.test.ts` drove both on
// the retired gateway route; the trigger is Junket's own description limit, so
// neither claim depends on the model's route (D-20).
import { expect, test } from "bun:test";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
import { createConfiguredProviderFixture, completion as configuredCompletion, toolCompletion as configuredToolCompletion } from "./fixtures/chat-completions";
import { startModernMcpHttpFixture } from "./fixtures/mcp-modern-http";

const TIMEOUT = 30_000;

// A short description limit and no room for the tool's schema, so the search
// can only show the tool's description cut short, which is what junket reports.
const CONTEXT_LIMIT_ARGS = ["--context-limit", "mcp_description_bytes=8", "--context-limit", "mcp_selected_schema_bytes=8"];

function searchThenAnswer() {
  let searched = false;
  return (body: any) => {
    // A title request carries the prompt alone; a review rides as a
    // `permission_decision` call. Neither takes the toolbox search.
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    if (body.tools?.some((tool: any) => tool.function?.name === "permission_decision")) {
      return configuredToolCompletion(body.model, "permission_decision", { decision: "clear", rationale: "fixture review" });
    }
    if (!searched) {
      searched = true;
      return configuredToolCompletion(body.model, "toolbox", { search: "echo", server: "fixture" }, "search_notice");
    }
    return configuredCompletion(body.model, "ACP notices complete");
  };
}

test("context notices go to an editor that shows notices as ACP v1 Session Notices", async () => {
  const httpFixture = startModernMcpHttpFixture("json");
  const fixture = createConfiguredProviderFixture(searchThenAnswer());
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env, args: [...CONTEXT_LIMIT_ARGS, "acp"] });
  try {
    const initialized = await client.request("initialize", { protocolVersion: 1, clientCapabilities: { session: { notices: {} } } }, 1) as any;
    expect(initialized.error).toBeUndefined();
    const created = await client.request(
      "session/new",
      {
        cwd: fixture.workspace,
        mcpServers: [{ type: "http", name: "fixture", url: httpFixture.url, headers: [], _meta: { fx: { alwaysLoaded: false } } }],
      },
      2,
    ) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const prompt = await runPrompt(client, "Find the echo tool.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    const updates = prompt.messages.map((message: any) => message.params?.update).filter(Boolean);
    const notices = updates.filter((update: any) => update.sessionUpdate === "notice");
    expect(notices.length).toBeGreaterThan(0);
    expect(notices[0].severity).toBe("info");
    expect(notices[0].title).toStartWith("MCP description for");
    const texts = updates.filter((update: any) => update.sessionUpdate === "agent_message_chunk").map((update: any) => update.content?.text ?? "");
    expect(texts.join("")).not.toContain("[context]");
    expect(client.stderr).toBe("");
  } finally { await client.close(); fixture.close(); httpFixture.stop(); }
}, TIMEOUT);

test("an editor that sets session.notices to false gets context notices as agent messages", async () => {
  // ACP v1 advertises notices only with an object, `{}`.
  const httpFixture = startModernMcpHttpFixture("json");
  const fixture = createConfiguredProviderFixture(searchThenAnswer());
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env, args: [...CONTEXT_LIMIT_ARGS, "acp"] });
  try {
    const init = await client.request("initialize", { protocolVersion: 1, clientCapabilities: { session: { notices: false } } }, 1) as any;
    expect(init.error).toBeUndefined();
    const created = await client.request(
      "session/new",
      {
        cwd: fixture.workspace,
        mcpServers: [{ type: "http", name: "fixture", url: httpFixture.url, headers: [], _meta: { fx: { alwaysLoaded: false } } }],
      },
      2,
    ) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const prompt = await runPrompt(client, "Find the echo tool.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    const updates = prompt.messages.map((message: any) => message.params?.update).filter(Boolean);
    expect(updates.filter((update: any) => update.sessionUpdate === "notice")).toEqual([]);
    const texts = updates.filter((update: any) => update.sessionUpdate === "agent_message_chunk").map((update: any) => update.content?.text ?? "");
    expect(texts.join("")).toContain("[context] MCP description for");
    expect(client.stderr).toBe("");
  } finally { await client.close(); fixture.close(); httpFixture.stop(); }
}, TIMEOUT);
