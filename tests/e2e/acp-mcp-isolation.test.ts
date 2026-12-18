// e2e-matrix
// Same-named MCP tools from sequential ACP sessions on a configured connection:
// the second session sees only its own server, a replacement whose server cannot
// start still replaces the first and tells the model the server is unavailable,
// the first server exits with its session, and closing a session ends its server.
// `acp.test.ts` drove this on the retired gateway route; every claim is about the
// MCP registry and process lifecycle, not the model's route (D-20).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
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

test("sequential ACP sessions isolate same-named MCP tools", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_first"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "one" } }, "call_first"),
    (model) => configuredCompletion(model, "first complete"),
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_after_failure"),
    (model) => configuredCompletion(model, "broken replacement checked"),
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_second"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "two" } }, "call_second"),
    (model) => configuredCompletion(model, "second complete"),
  ]));
  const firstPidPath = join(fixture.home, "mcp-first.pid");
  const secondPidPath = join(fixture.home, "mcp-second.pid");
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    await client.request(
      "session/new",
      { mcpServers: [acpStdioServer("FIRST_RUNTIME", firstPidPath)] },
      2,
    );
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    await runMcpToolPrompt(client, fixture, "call_first", "FIRST_RUNTIME:one");

    // A replacement whose server can't start still opens and replaces
    // the first session: the first server exits, and the model hears the
    // new one is unavailable, never the first one's tool.
    const brokenReplacement = await client.request(
      "session/new",
      {
        mcpServers: [{
          name: "fixture",
          command: "/definitely/not/a/real/mcp-server",
          args: [],
          env: [],
        }],
      },
      4,
    ) as any;
    expect(brokenReplacement.error).toBeUndefined();
    await client.readLine();
    await expectMcpProcessExited(firstPidPath);
    const brokenStart = turnRequests(fixture).length;
    const broken = await runPrompt(client, "Use the replacement server.", TIMEOUT);
    expect(broken.promptResult.result.stopReason).toBe("end_turn");
    const brokenSelect = toolResultText(turnRequests(fixture)[brokenStart + 1]!.body, "select_after_failure");
    expect(brokenSelect).toContain("MCP server 'fixture' is unavailable");
    expect(turnRequests(fixture).slice(brokenStart).some((request) => JSON.stringify(request.body).includes("FIRST_RUNTIME"))).toBe(false);

    const second = await client.request(
      "session/new",
      { mcpServers: [acpStdioServer("SECOND_RUNTIME", secondPidPath)] },
      5,
    ) as any;
    expect(second.error).toBeUndefined();
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 6);
    const secondStart = turnRequests(fixture).length;
    await runMcpToolPrompt(client, fixture, "call_second", "SECOND_RUNTIME:two");
    expect(turnRequests(fixture).slice(secondStart).some((request) => JSON.stringify(request.body).includes("FIRST_RUNTIME"))).toBe(false);

    await client.request(
      "session/close",
      { sessionId: second.result.sessionId },
      7,
    );
    await expectMcpProcessExited(secondPidPath);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);
