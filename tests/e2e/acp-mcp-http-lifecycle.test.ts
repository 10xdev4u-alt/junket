// e2e-matrix
// Two remote HTTP MCP server lifecycles over ACP on a configured connection:
// a legacy 2025 Streamable HTTP server is discovered, initialized and deleted
// with its session, while HTTP+SSE configs are held on load and resume without
// the server getting a request; a modern HTTP server's tools and headers are
// recreated through new, load and resume. `acp.test.ts` drove this on the
// retired gateway route; every claim is about the MCP server lifecycle and the
// protocol, not the model's route (D-20).
import { expect, test } from "bun:test";
import { AcpClient, AcpReadTimeoutError, runPrompt } from "./fixtures/acp-client";
import { MCP_TOOL_NAME, acpHttpServer } from "./fixtures/acp-mcp";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  promptText,
  toolCompletion as configuredToolCompletion,
  toolResultText,
} from "./fixtures/chat-completions";
import {
  LEGACY_REMOTE_TOOL_RESULT,
  startLegacyHttpSseFixture,
  startLegacyStreamableHttpFixture,
} from "./fixtures/mcp-legacy-remote";
import { MODERN_HTTP_TOOL_RESULT, startModernMcpHttpFixture } from "./fixtures/mcp-modern-http";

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

async function readResponse(
  client: Pick<AcpClient, "readLine">,
  id: number,
  timeoutMs = TIMEOUT,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const message = await client.readLine(
        Math.min(3_000, Math.max(100, deadline - Date.now())),
      ) as any;
      if (message.id === id) return message;
    } catch (err) {
      if (err instanceof AcpReadTimeoutError) continue;
      throw err;
    }
  }
  throw new Error(`timed out waiting for ACP response id=${id}`);
}

function acpRemoteServer(
  transport: "http" | "sse",
  url: string,
  workspace: string,
) {
  return {
    type: transport,
    name: "fixture",
    url,
    headers: [{ name: "X-Workspace", value: workspace }],
  };
}

async function runMcpToolPrompt(
  client: AcpClient,
  fixture: Fixture,
  callId: string,
  expectedResult: string,
) {
  const requestStart = turnRequests(fixture).length;
  const prompt = await runPrompt(client, "Call the supplied MCP echo tool.", TIMEOUT);
  expect(prompt.promptResult.result.stopReason).toBe("end_turn");
  const turns = turnRequests(fixture);
  expect(turns).toHaveLength(requestStart + 3);
  expect(toolResultText(turns[requestStart + 2]!.body, callId)).toContain(expectedResult);
}

test("ACP runs a legacy HTTP server through new and close, and holds SSE configs on load and resume", async () => {
  const newFixture = startLegacyStreamableHttpFixture("2025-11-25");
  const loadFixture = startLegacyHttpSseFixture();
  const resumeFixture = startLegacyHttpSseFixture();
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_legacy_http"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "new" } }, "call_legacy_http"),
    (model) => configuredCompletion(model, "legacy HTTP new complete"),
    (model) => configuredCompletion(model, "legacy SSE load held"),
    (model) => configuredCompletion(model, "legacy SSE resume held"),
  ]));
  // The server list the model saw on the request at `index`.
  const serversAt = (index: number) => {
    const text = promptText(turnRequests(fixture)[index]!.body);
    const at = text.indexOf("<toolbox>");
    return at < 0 ? "" : text.slice(at, text.indexOf("</toolbox>", at));
  };
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({
      cwd: fixture.workspace,
      env: fixture.env,
    });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request(
      "session/new",
      {
        cwd: fixture.workspace,
        mcpServers: [
          acpRemoteServer("http", newFixture.url, "legacy-new"),
        ],
      },
      2,
    ) as any;
    expect(created.error).toBeUndefined();
    const sessionId = created.result.sessionId as string;
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    await runMcpToolPrompt(
      client,
      fixture,
      "call_legacy_http",
      `${LEGACY_REMOTE_TOOL_RESULT}:new`,
    );
    // A 2025 server: junket asks for the 2026 discovery first, then
    // initializes the 2025 way.
    const methods = newFixture.requests.map((entry) => entry.message?.method).filter(Boolean);
    expect(methods.slice(0, 2)).toEqual(["server/discover", "initialize"]);
    expect(methods.filter((method) => method === "tools/call")).toHaveLength(1);
    client.endStdin();
    expect(await client.waitForExit()).toBe(0);
    expect(newFixture.deleteCalls).toBe(1);

    // HTTP+SSE isn't spoken: a session that brings one loads and
    // resumes, the server shows as unavailable, and it gets no request.
    client = await AcpClient.create({
      cwd: fixture.workspace,
      env: fixture.env,
    });
    await client.request("initialize", { protocolVersion: 1 }, 10);
    client.send({
      jsonrpc: "2.0",
      id: 11,
      method: "session/load",
      params: {
        sessionId,
        cwd: fixture.workspace,
        mcpServers: [
          acpRemoteServer("sse", loadFixture.url, "legacy-load"),
        ],
      },
    });
    expect((await readResponse(client, 11)).error).toBeUndefined();
    let start = turnRequests(fixture).length;
    const loaded = await runPrompt(client, "Say hello.", TIMEOUT);
    expect(loaded.promptResult.result.stopReason).toBe("end_turn");
    // The menu lists the server without a live state; the model learns it is
    // unavailable when it searches or opens it.
    expect(serversAt(start)).toContain("- fixture");
    client.endStdin();
    expect(await client.waitForExit()).toBe(0);

    client = await AcpClient.create({
      cwd: fixture.workspace,
      env: fixture.env,
    });
    await client.request("initialize", { protocolVersion: 1 }, 20);
    client.send({
      jsonrpc: "2.0",
      id: 21,
      method: "session/resume",
      params: {
        sessionId,
        cwd: fixture.workspace,
        mcpServers: [
          acpRemoteServer("sse", resumeFixture.url, "legacy-resume"),
        ],
      },
    });
    expect((await readResponse(client, 21)).error).toBeUndefined();
    start = turnRequests(fixture).length;
    const resumed = await runPrompt(client, "Say hello.", TIMEOUT);
    expect(resumed.promptResult.result.stopReason).toBe("end_turn");
    // The menu lists the server without a live state; the model learns it is
    // unavailable when it searches or opens it.
    expect(serversAt(start)).toContain("- fixture");
    const closed = await client.request(
      "session/close",
      { sessionId },
      23,
    ) as any;
    expect(closed.result).toEqual({});

    expect(loadFixture.discoveryGets).toBe(0);
    expect(resumeFixture.discoveryGets).toBe(0);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    newFixture.stop();
    loadFixture.stop();
    resumeFixture.stop();
    fixture.close();
  }
}, TIMEOUT);

test("ACP HTTP tools and headers are recreated through load and resume", async () => {
  const newFixture = startModernMcpHttpFixture("json");
  const loadFixture = startModernMcpHttpFixture("json");
  const resumeFixture = startModernMcpHttpFixture("json");
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_http_new"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "new" } }, "call_http_new"),
    (model) => configuredCompletion(model, "HTTP new complete"),
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_http_load"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "load" } }, "call_http_load"),
    (model) => configuredCompletion(model, "HTTP load complete"),
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_http_resume"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "resume" } }, "call_http_resume"),
    (model) => configuredCompletion(model, "HTTP resume complete"),
  ]));
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({
      cwd: fixture.workspace,
      env: fixture.env,
    });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request(
      "session/new",
      {
        cwd: fixture.workspace,
        mcpServers: [acpHttpServer(newFixture, "new")],
      },
      2,
    ) as any;
    expect(created.error).toBeUndefined();
    const sessionId = created.result.sessionId as string;
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    await runMcpToolPrompt(
      client,
      fixture,
      "call_http_new",
      `${MODERN_HTTP_TOOL_RESULT}:new`,
    );
    client.endStdin();
    expect(await client.waitForExit()).toBe(0);

    client = await AcpClient.create({
      cwd: fixture.workspace,
      env: fixture.env,
    });
    await client.request("initialize", { protocolVersion: 1 }, 10);
    client.send({
      jsonrpc: "2.0",
      id: 11,
      method: "session/load",
      params: {
        sessionId,
        cwd: fixture.workspace,
        mcpServers: [acpHttpServer(loadFixture, "load")],
      },
    });
    expect((await readResponse(client, 11)).error).toBeUndefined();
    await client.request("session/set_mode", { modeId: "auto" }, 12);
    await runMcpToolPrompt(
      client,
      fixture,
      "call_http_load",
      `${MODERN_HTTP_TOOL_RESULT}:load`,
    );
    client.endStdin();
    expect(await client.waitForExit()).toBe(0);

    client = await AcpClient.create({
      cwd: fixture.workspace,
      env: fixture.env,
    });
    await client.request("initialize", { protocolVersion: 1 }, 20);
    client.send({
      jsonrpc: "2.0",
      id: 21,
      method: "session/resume",
      params: {
        sessionId,
        cwd: fixture.workspace,
        mcpServers: [acpHttpServer(resumeFixture, "resume")],
      },
    });
    expect((await readResponse(client, 21)).error).toBeUndefined();
    await client.request("session/set_mode", { modeId: "auto" }, 22);
    await runMcpToolPrompt(
      client,
      fixture,
      "call_http_resume",
      `${MODERN_HTTP_TOOL_RESULT}:resume`,
    );
    const closed = await client.request(
      "session/close",
      { sessionId },
      23,
    ) as any;
    expect(closed.result).toEqual({});

    for (
      const [httpFixture, workspace] of [
        [newFixture, "new"],
        [loadFixture, "load"],
        [resumeFixture, "resume"],
      ] as const
    ) {
      // The listen for list changes is its own request, so it may land
      // before or after tools/list.
      const methods = httpFixture.requests.map((entry) => entry.message.method);
      expect(methods.filter((method) => method !== "subscriptions/listen")).toEqual([
        "server/discover",
        "tools/list",
        "tools/call",
      ]);
      expect(methods[0]).toBe("server/discover");
      expect(methods.filter((method) => method === "subscriptions/listen")).toHaveLength(1);
      expect(httpFixture.requests.every((entry) =>
        entry.headers["x-workspace"] === workspace
      )).toBe(true);
    }
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    newFixture.stop();
    loadFixture.stop();
    resumeFixture.stop();
    fixture.close();
  }
}, TIMEOUT);
