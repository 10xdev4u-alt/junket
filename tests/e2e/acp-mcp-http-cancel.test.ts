// e2e-matrix
// Stalled modern HTTP MCP tool calls are cancelled when an ACP session is
// replaced, closed, or ended by stdin EOF, leaving stderr clean. `acp.test.ts`
// drove these on the retired gateway route; every claim is about the HTTP MCP
// call's cancellation, not the model's route (D-20).
import { expect, test } from "bun:test";
import { AcpClient, AcpReadTimeoutError, runPrompt, waitForCondition } from "./fixtures/acp-client";
import { MCP_TOOL_NAME, acpHttpServer } from "./fixtures/acp-mcp";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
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

async function expectHttpCallCancelled(
  fixture: ReturnType<typeof startModernMcpHttpFixture>,
): Promise<void> {
  await waitForCondition(
    "HTTP MCP request cancellation",
    () => fixture.cancelledCalls === 1,
    5_000,
  );
}

function sendPrompt(client: AcpClient, id: number, text: string): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { prompt: [{ type: "text", text }] },
  });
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

test("ACP replacement and close cancel stalled HTTP MCP calls", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_http_replacement_slow"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "slow" } }, "call_http_replacement_slow"),
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_http_replacement_fast"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "fast" } }, "call_http_replacement_fast"),
    (model) => configuredCompletion(model, "HTTP replacement complete"),
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_http_close_slow"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "slow" } }, "call_http_close_slow"),
  ]));
  const replacementFixture = startModernMcpHttpFixture("stall_call");
  const fastFixture = startModernMcpHttpFixture("json");
  const closeFixture = startModernMcpHttpFixture("stall_call");
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({
      cwd: fixture.workspace,
      env: fixture.env,
    });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    await client.request(
      "session/new",
      { mcpServers: [acpHttpServer(replacementFixture, "replacement")] },
      2,
    );
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    sendPrompt(client, 4, "Call the supplied MCP echo tool.");
    await waitForCondition(
      "replacement stalled HTTP call",
      () => replacementFixture.requests.some((entry) =>
        entry.message.method === "tools/call"
      ),
      TIMEOUT,
    );

    client.send({
      jsonrpc: "2.0",
      id: 5,
      method: "session/new",
      params: {
        mcpServers: [acpHttpServer(fastFixture, "fast")],
      },
    });
    const replacement = await readResponse(client, 5, TIMEOUT);
    expect(replacement.error).toBeUndefined();
    await client.readLine();
    await expectHttpCallCancelled(replacementFixture);
    await client.request("session/set_mode", { modeId: "auto" }, 6);
    await runMcpToolPrompt(
      client,
      fixture,
      "call_http_replacement_fast",
      `${MODERN_HTTP_TOOL_RESULT}:fast`,
    );

    const closing = await client.request(
      "session/new",
      { mcpServers: [acpHttpServer(closeFixture, "close")] },
      7,
    ) as any;
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 8);
    sendPrompt(client, 9, "Call the supplied MCP echo tool.");
    await waitForCondition(
      "close stalled HTTP call",
      () => closeFixture.requests.some((entry) =>
        entry.message.method === "tools/call"
      ),
      TIMEOUT,
    );
    client.send({
      jsonrpc: "2.0",
      id: 10,
      method: "session/close",
      params: { sessionId: closing.result.sessionId },
    });
    expect((await readResponse(client, 10, TIMEOUT)).result).toEqual({});
    await expectHttpCallCancelled(closeFixture);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
    replacementFixture.stop();
    fastFixture.stop();
    closeFixture.stop();
  }
}, TIMEOUT);

test("ACP stdin EOF cancels a stalled HTTP MCP call", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_http_eof_slow"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "slow" } }, "call_http_eof_slow"),
  ]));
  const httpFixture = startModernMcpHttpFixture("stall_call");
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({
      cwd: fixture.workspace,
      env: fixture.env,
    });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    await client.request(
      "session/new",
      { mcpServers: [acpHttpServer(httpFixture, "eof")] },
      2,
    );
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    sendPrompt(client, 4, "Call the supplied MCP echo tool.");
    await waitForCondition(
      "EOF stalled HTTP call",
      () => httpFixture.requests.some((entry) =>
        entry.message.method === "tools/call"
      ),
      TIMEOUT,
    );

    client.endStdin();
    expect(await client.waitForExit(TIMEOUT)).toBe(0);
    await expectHttpCallCancelled(httpFixture);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
    httpFixture.stop();
  }
}, TIMEOUT);
