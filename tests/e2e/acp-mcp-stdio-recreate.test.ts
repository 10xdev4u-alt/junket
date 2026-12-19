// e2e-matrix
// A supplied stdio MCP server is recreated for `session/new`, `session/load`,
// and `session/resume`: each session starts its own copy with the config it
// was given, the model reaches that copy's tools, end of input stops the copy,
// and `session/close` stops the resumed session's copy. `acp.test.ts` drove
// this on the retired gateway route; every claim is about junket's server
// lifecycle, not the model's route (D-20).
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, runPrompt } from "./fixtures/acp-client";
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

function acpStdioServer(resultText: string, pidPath: string) {
  return {
    name: "fixture",
    command: process.execPath,
    args: [MCP_STDIO_FIXTURE],
    env: [
      { name: "JUNKET_MCP_RESULT_TEXT", value: resultText },
      { name: "JUNKET_MCP_PID_PATH", value: pidPath },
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

test("supplied stdio tools are recreated through new load and resume", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_new"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "new" } }, "call_new"),
    (model) => configuredCompletion(model, "new complete"),
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_load"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "load" } }, "call_load"),
    (model) => configuredCompletion(model, "load complete"),
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_resume"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "resume" } }, "call_resume"),
    (model) => configuredCompletion(model, "resume complete"),
  ]));
  const newPid = join(fixture.home, "mcp-new.pid");
  const loadPid = join(fixture.home, "mcp-load.pid");
  const resumePid = join(fixture.home, "mcp-resume.pid");
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request(
      "session/new",
      {
        cwd: fixture.workspace,
        mcpServers: [acpStdioServer("NEW_SESSION_RESULT", newPid)],
      },
      2,
    ) as any;
    expect(created.error).toBeUndefined();
    const sessionId = created.result.sessionId as string;
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    await runMcpToolPrompt(client, fixture, "call_new", "NEW_SESSION_RESULT:new");
    client.endStdin();
    expect(await client.waitForExit()).toBe(0);
    await expectMcpProcessExited(newPid);
    client = undefined;

    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 10);
    client.send({
      jsonrpc: "2.0",
      id: 11,
      method: "session/load",
      params: {
        sessionId,
        cwd: fixture.workspace,
        mcpServers: [acpStdioServer("LOAD_SESSION_RESULT", loadPid)],
      },
    });
    expect((await readResponse(client, 11)).error).toBeUndefined();
    await client.request("session/set_mode", { modeId: "auto" }, 12);
    await runMcpToolPrompt(client, fixture, "call_load", "LOAD_SESSION_RESULT:load");
    client.endStdin();
    expect(await client.waitForExit()).toBe(0);
    await expectMcpProcessExited(loadPid);
    client = undefined;

    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 20);
    client.send({
      jsonrpc: "2.0",
      id: 21,
      method: "session/resume",
      params: {
        sessionId,
        cwd: fixture.workspace,
        mcpServers: [acpStdioServer("RESUME_SESSION_RESULT", resumePid)],
      },
    });
    expect((await readResponse(client, 21)).error).toBeUndefined();
    await client.request("session/set_mode", { modeId: "auto" }, 22);
    await runMcpToolPrompt(client, fixture, "call_resume", "RESUME_SESSION_RESULT:resume");
    const closed = await client.request(
      "session/close",
      { sessionId },
      23,
    ) as any;
    expect(closed.result).toEqual({});
    await expectMcpProcessExited(resumePid);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    for (const pid of [newPid, loadPid, resumePid]) {
      if (existsSync(pid)) await expectMcpProcessExited(pid).catch(() => {});
    }
    fixture.close();
  }
}, TIMEOUT);
