// e2e-matrix
// MCP remote authentication inside an ACP session: a server that answers 401
// with Bearer resource metadata is reported as needing an editor-supplied
// Authorization header without OAuth discovery, sign-in or a saved credential;
// a bearer header from the editor authenticates an HTTP server without ever
// being written to disk or stderr. `acp.test.ts` drove these on the retired
// gateway route; both claims are about junket's MCP auth behavior, not the
// model's route (D-20).
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
import { MCP_TOOL_NAME } from "./fixtures/acp-mcp";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  promptText,
  toolCompletion as configuredToolCompletion,
  toolResultText,
} from "./fixtures/chat-completions";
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

test("ACP remote authentication never starts an interactive authorization flow", async () => {
  let mcpRequests = 0;
  let metadataRequests = 0;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/mcp") {
        mcpRequests += 1;
        return new Response("", {
          status: 401,
          headers: {
            "www-authenticate":
              `Bearer resource_metadata="http://127.0.0.1:${server.port}/.well-known/oauth-protected-resource/mcp"`,
          },
        });
      }
      metadataRequests += 1;
      return new Response("unexpected", { status: 500 });
    },
  });
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredToolCompletion(model, "toolbox", { open: "mcp_protected_echo" }, "select_protected"),
    (model) => configuredCompletion(model, "protected server checked"),
  ]));
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request(
      "session/new",
      {
        cwd: fixture.workspace,
        mcpServers: [{
          type: "http",
          name: "protected",
          url: `http://127.0.0.1:${server.port}/mcp`,
          headers: [],
        }],
      },
      2,
    ) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    const prompt = await runPrompt(client, "Use the protected server.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    const turns = turnRequests(fixture);
    const first = promptText(turns[0]!.body);
    // The menu lists the server; opening its tool says it needs a login.
    expect(first).toContain("- protected");
    // The server came from the editor, so its credentials go there:
    // junket mcp login can't find it.
    const selected = toolResultText(turns[1]!.body, "select_protected");
    expect(selected).toContain(
      "Ask the user to add an Authorization header for protected in the editor's MCP server settings, then try again.",
    );
    expect(selected).not.toContain("junket mcp login");
    // One request, answered 401: no OAuth discovery, no sign-in, and no
    // credential saved (the store's lock file is all that exists).
    expect(mcpRequests).toBe(1);
    expect(metadataRequests).toBe(0);
    const credentials = join(fixture.home, ".junket", "mcp-credentials");
    const saved = existsSync(credentials)
      ? readdirSync(credentials).filter((entry) => entry !== "credentials-v3.lock")
      : [];
    expect(saved).toEqual([]);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    server.stop(true);
    fixture.close();
  }
}, TIMEOUT);

test("ACP bearer headers authenticate HTTP without persisting the credential", async () => {
  const httpFixture = startModernMcpHttpFixture("json");
  const bearer = "acp-mcp-bearer-secret";
  const proxy = Bun.serve({
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${bearer}`) {
        return new Response("", { status: 401 });
      }
      return fetch(httpFixture.url, {
        method: request.method,
        headers: request.headers,
        body: await request.text(),
      });
    },
  });
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_http_auth"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "authenticated" } }, "call_http_auth"),
    (model) => configuredCompletion(model, "ACP authenticated HTTP complete"),
  ]));
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request(
      "session/new",
      {
        cwd: fixture.workspace,
        mcpServers: [{
          type: "http",
          name: "fixture",
          url: `http://127.0.0.1:${proxy.port}/mcp`,
          headers: [{
            name: "Authorization",
            value: `Bearer ${bearer}`,
          }],
        }],
      },
      2,
    ) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    await runMcpToolPrompt(
      client,
      fixture,
      "call_http_auth",
      `${MODERN_HTTP_TOOL_RESULT}:authenticated`,
    );
    // Every saved file, on either session backend: the scan must see the
    // saved tool result, and nothing may hold the credential.
    const fxDir = join(fixture.home, ".junket");
    const saved = (readdirSync(fxDir, { recursive: true }) as string[])
      .map((name) => join(fxDir, name))
      .filter((path) => statSync(path).isFile())
      .map((path) => readFileSync(path, "utf8"));
    expect(saved.some((text) => text.includes(`${MODERN_HTTP_TOOL_RESULT}:authenticated`))).toBe(true);
    for (const text of saved) expect(text).not.toContain(bearer);
    expect(client.stderr).not.toContain(bearer);
  } finally {
    await client?.close();
    proxy.stop(true);
    httpFixture.stop();
    fixture.close();
  }
}, TIMEOUT);
