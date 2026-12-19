// e2e-matrix
// End of input while an MCP tool call waits on a direct elicitation closes
// junket at once with no `wait.end` hook event, and the MCP server exits with
// it. `acp.test.ts` drove this on the retired gateway route; the claim is
// about ACP EOF teardown, not the model's route (D-20).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, waitForCondition } from "./fixtures/acp-client";
import { MCP_TOOL_NAME } from "./fixtures/acp-mcp";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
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
  await waitForCondition(
    `MCP process ${pid} to exit`,
    () => !processAlive(pid),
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

test("ACP EOF cancels a pending direct elicitation without hanging", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_eof"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "eof" } }, "call_eof"),
  ]));
  const pidPath = join(fixture.home, "mcp-elicitation-eof.pid");
  const directRequests: Array<Record<string, unknown>> = [];
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({
      cwd: fixture.workspace,
      env: fixture.env,
    });
    await client.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
      },
      1,
    );
    const created = await client.request(
      "session/new",
      {
        cwd: fixture.workspace,
        _meta: { fx: { hooks: { captureContent: true } } },
        mcpServers: [acpStdioServer(
          "unused",
          pidPath,
          "mrtr_input_required",
          { JUNKET_MCP_EXPECT_ELICITATION: "form" },
        )],
      },
      2,
    ) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    client.setElicitationHandler((params) => {
      directRequests.push(params);
      return undefined;
    });

    sendPrompt(client, 4, "Start an MCP elicitation and wait for the client.");
    let sawDirectRequest = false;
    for (let index = 0; index < 60 && !sawDirectRequest; index += 1) {
      const message = await client.readLine(TIMEOUT) as any;
      sawDirectRequest = message.method === "elicitation/create";
    }
    expect(sawDirectRequest).toBe(true);
    expect(directRequests).toHaveLength(1);
    // The prompt and the request after opening the toolbox tool reached the
    // model; no completion follows the held elicitation.
    expect(turnRequests(fixture)).toHaveLength(2);

    // The end of input while the prompt runs closes junket at once
    // (`tests/tla/acp_eof/AcpEof.tla` EofLeavesRunningTurnOpen), and the
    // MCP server does not outlive it.
    client.endStdin();
    expect(await client.waitForExit(TIMEOUT)).toBe(0);
    expect(client.hookEvents.some(event => event.type === "wait.end")).toBe(false);
    await expectMcpProcessExited(pidPath);
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);
