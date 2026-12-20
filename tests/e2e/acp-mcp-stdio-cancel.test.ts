// e2e-matrix
// A stalled stdio MCP tool call is cancelled and its server reaped when an ACP
// session is replaced, closed, or ended by stdin EOF: the replacement answers
// at once, the stalled server exits, the fast server answers, and stderr stays
// clean. `acp.test.ts` drove these on the retired gateway route; every claim is
// about the stdio MCP server's cancellation and lifecycle, not the model's
// route (D-20).
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, runPrompt, waitForCondition } from "./fixtures/acp-client";
import { MCP_TOOL_NAME } from "./fixtures/acp-mcp";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
  toolResultText,
} from "./fixtures/chat-completions";
import { processAlive } from "./process-alive";

const TIMEOUT = 30_000;
const MCP_STDIO_FIXTURE = join(import.meta.dirname, "fixtures", "mcp-modern-stdio.mjs");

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

/// The model opens the server through the toolbox and runs its tool; the
/// request after that call carries its result.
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

function acpStdioServer(
  resultText: string,
  pidPath: string,
  mode = "normal",
  extraEnv: Record<string, string> = {},
) {
  return {
    name: "fixture",
    command: process.execPath,
    args: [MCP_STDIO_FIXTURE],
    env: [
      { name: "JUNKET_MCP_RESULT_TEXT", value: resultText },
      { name: "JUNKET_MCP_PID_PATH", value: pidPath },
      { name: "JUNKET_MCP_MODE", value: mode },
      ...Object.entries(extraEnv).map(([name, value]) => ({ name, value })),
    ],
  };
}

async function expectMcpProcessExited(pidPath: string): Promise<void> {
  const pid = Number(readFileSync(pidPath, "utf8").trim());
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return;
    await Bun.sleep(20);
  }
  throw new Error(`MCP process ${pid} did not exit`);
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

test("replacement and close cancel slow MCP calls and reap children", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_replacement_slow"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "slow" } }, "call_replacement_slow"),
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_replacement_fast"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "fast" } }, "call_replacement_fast"),
    (model) => configuredCompletion(model, "replacement complete"),
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_close_slow"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "slow" } }, "call_close_slow"),
  ]));
  const replacementPid = join(fixture.home, "replacement-slow.pid");
  const replacementWire = join(fixture.home, "replacement-slow.jsonl");
  const fastPid = join(fixture.home, "replacement-fast.pid");
  const closePid = join(fixture.home, "close-slow.pid");
  const closeWire = join(fixture.home, "close-slow.jsonl");
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({
      cwd: fixture.workspace,
      env: fixture.env,
    });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    await client.request(
      "session/new",
      {
        mcpServers: [acpStdioServer(
          "UNREACHABLE",
          replacementPid,
          "stall_operation",
          { JUNKET_MCP_WIRE_LOG: replacementWire },
        )],
      },
      2,
    );
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    sendPrompt(client, 4, "Call the supplied MCP echo tool.");
    await waitForCondition(
      "replacement slow MCP call",
      () =>
        existsSync(replacementWire) &&
        readFileSync(replacementWire, "utf8").includes('"method":"tools/call"'),
      TIMEOUT,
    );

    client.send({
      jsonrpc: "2.0",
      id: 5,
      method: "session/new",
      params: {
        mcpServers: [acpStdioServer("FAST_RUNTIME", fastPid)],
      },
    });
    const replacement = await readResponse(client, 5, TIMEOUT);
    expect(replacement.error).toBeUndefined();
    await client.readLine();
    await expectMcpProcessExited(replacementPid);
    await client.request("session/set_mode", { modeId: "auto" }, 6);
    await runMcpToolPrompt(
      client,
      fixture,
      "call_replacement_fast",
      "FAST_RUNTIME:fast",
    );
    await expectMcpProcessExited(replacementPid);

    const closing = await client.request(
      "session/new",
      {
        mcpServers: [acpStdioServer(
          "UNREACHABLE",
          closePid,
          "stall_operation",
          { JUNKET_MCP_WIRE_LOG: closeWire },
        )],
      },
      7,
    ) as any;
    await client.readLine();
    await expectMcpProcessExited(fastPid);
    await client.request("session/set_mode", { modeId: "auto" }, 8);
    sendPrompt(client, 9, "Call the supplied MCP echo tool.");
    await waitForCondition(
      "close slow MCP call",
      () =>
        existsSync(closeWire) &&
        readFileSync(closeWire, "utf8").includes('"method":"tools/call"'),
      TIMEOUT,
    );
    client.send({
      jsonrpc: "2.0",
      id: 10,
      method: "session/close",
      params: { sessionId: closing.result.sessionId },
    });
    expect((await readResponse(client, 10, TIMEOUT)).result).toEqual({});
    await expectMcpProcessExited(closePid);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test("stdin EOF cancels a stalled MCP call and stops its server", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_eof_slow"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "slow" } }, "call_eof_slow"),
  ]));
  const pidPath = join(fixture.home, "stalled.pid");
  const wirePath = join(fixture.home, "stalled.jsonl");
  const tracePath = join(fixture.home, "trace.log");
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({
      cwd: fixture.workspace,
      env: {
        ...fixture.env,
        JUNKET_TRACE_LOG: tracePath,
        JUNKET_TRACE_SCOPES: "interrupt,mcp,acp",
      },
    });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    await client.request(
      "session/new",
      {
        mcpServers: [acpStdioServer(
          "UNREACHABLE",
          pidPath,
          "stall_operation",
          { JUNKET_MCP_WIRE_LOG: wirePath },
        )],
      },
      2,
    );
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    sendPrompt(client, 4, "Call the supplied MCP echo tool.");
    await waitForCondition(
      "EOF slow MCP call",
      () =>
        existsSync(wirePath) &&
        readFileSync(wirePath, "utf8").includes('"method":"tools/call"'),
      TIMEOUT,
    );

    client.endStdin();
    expect(await client.waitForExit(TIMEOUT)).toBe(0);
    await expectMcpProcessExited(pidPath);
    // The end of input while the call runs closes junket, which leaves the
    // turn open for the next launch; the server's exit above shows
    // nothing was left running.
    const trace = readFileSync(tracePath, "utf8");
    expect(trace).toContain("event=closing cause=end_of_input");
    expect(trace).not.toContain("cancel_requested source=acp");
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);
