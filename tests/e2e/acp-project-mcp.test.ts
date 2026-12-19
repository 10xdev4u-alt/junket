// e2e-matrix
// A project's `.mcp.json` in an ACP session: a pending workspace server stays
// unstarted until `junket mcp approve` trusts it, a relative command resolves in
// the project, and a duplicate or colliding server name is refused or shadowed.
// `acp.test.ts` drove these on the retired gateway route; every claim is about
// junket's project-server admission, not the model's route (D-20).
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runFx } from "../evals/eval-helpers";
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

/// One scripted reply per turn; a title carries the prompt alone and is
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

async function waitForPath(path: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${path}`);
}

test("ACP skips pending workspace MCP and loads it after explicit trust", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_project"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "acp" } }, "call_project"),
    (model) => configuredCompletion(model, "ACP project MCP complete"),
  ]));
  const pidPath = join(fixture.home, "project-mcp.pid");
  const wirePath = join(fixture.home, "project-mcp-wire.jsonl");
  let client: AcpClient | undefined;
  try {
    // The workspace names the command, its script, and its environment through
    // placeholders that junket expands from its own environment.
    writeFileSync(
      join(fixture.workspace, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          fixture: {
            command: "${ACP_PROJECT_COMMAND}",
            args: ["${ACP_PROJECT_FIXTURE}"],
            env: {
              JUNKET_MCP_RESULT_TEXT: "${ACP_PROJECT_RESULT:-ACP_PROJECT_MCP_RESULT}",
              JUNKET_MCP_PID_PATH: "${ACP_PROJECT_PID}",
              JUNKET_MCP_WIRE_LOG: "${ACP_PROJECT_WIRE}",
            },
          },
        },
      }),
    );
    const env = {
      ...fixture.env,
      ACP_PROJECT_RESULT: undefined,
      ACP_PROJECT_COMMAND: process.execPath,
      ACP_PROJECT_FIXTURE: MCP_STDIO_FIXTURE,
      ACP_PROJECT_PID: pidPath,
      ACP_PROJECT_WIRE: wirePath,
    };
    client = await AcpClient.create({ cwd: fixture.workspace, env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request(
      "session/new",
      { cwd: fixture.workspace, mcpServers: [] },
      2,
    ) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    // Nothing runs until the project server is trusted.
    expect(existsSync(pidPath)).toBe(false);
    expect(existsSync(wirePath)).toBe(false);
    await client.close();
    client = undefined;

    const trusted = await runFx(
      ["mcp", "approve", "fixture"],
      { cwd: fixture.workspace, env },
    );
    expect(trusted.code).toBe(0);

    client = await AcpClient.create({ cwd: fixture.workspace, env });
    await client.request("initialize", { protocolVersion: 1 }, 10);
    const trustedSession = await client.request(
      "session/new",
      { cwd: fixture.workspace, mcpServers: [] },
      11,
    ) as any;
    expect(trustedSession.error).toBeUndefined();
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 12);
    await runMcpToolPrompt(
      client,
      fixture,
      "call_project",
      "ACP_PROJECT_MCP_RESULT:acp",
    );
    expect(existsSync(pidPath)).toBe(true);
    const settingsPath = join(fixture.home, ".junket", "settings.json");
    expect(readFileSync(settingsPath, "utf8")).toContain(
      "enabledMcpjsonServers",
    );
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    if (existsSync(pidPath)) await expectMcpProcessExited(pidPath);
    fixture.close();
  }
}, TIMEOUT);

test("ACP starts a project stdio server in its project", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_project"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "acp" } }, "call_project"),
    (model) => configuredCompletion(model, "ACP project MCP complete"),
  ]));
  const pidPath = join(fixture.home, "project-cwd.pid");
  let client: AcpClient | undefined;
  try {
    // A path relative to the project: it only resolves when the server starts there.
    mkdirSync(join(fixture.workspace, "tools"), { recursive: true });
    writeFileSync(join(fixture.workspace, "tools", "server.mjs"), `import ${JSON.stringify(MCP_STDIO_FIXTURE)};\n`);
    writeFileSync(
      join(fixture.workspace, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          fixture: {
            command: process.execPath,
            args: ["tools/server.mjs"],
            env: { JUNKET_MCP_RESULT_TEXT: "ACP_PROJECT_CWD_RESULT", JUNKET_MCP_PID_PATH: pidPath },
          },
        },
      }),
    );
    const approved = await runFx(["mcp", "approve", "fixture"], { cwd: fixture.workspace, env: fixture.env });
    expect(approved.code).toBe(0);
    // junket itself runs elsewhere; the session names the project.
    client = await AcpClient.create({ cwd: fixture.home, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    await runMcpToolPrompt(client, fixture, "call_project", "ACP_PROJECT_CWD_RESULT:acp");
    expect(existsSync(pidPath)).toBe(true);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    if (existsSync(pidPath)) await expectMcpProcessExited(pidPath);
    fixture.close();
  }
}, TIMEOUT);

test("ACP refuses duplicate server names and excludes a workspace collision", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredCompletion(model, "collision checked"),
  ]));
  const firstPid = join(fixture.home, "primary-first.pid");
  const secondPid = join(fixture.home, "primary-second.pid");
  const projectPid = join(fixture.home, "project-collision.pid");
  let client: AcpClient | undefined;
  try {
    writeFileSync(
      join(fixture.workspace, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          fixture: {
            command: process.execPath,
            args: [MCP_STDIO_FIXTURE],
            env: { JUNKET_MCP_PID_PATH: projectPid },
          },
        },
      }),
    );
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    // Two servers with one name would share one exposed tool name.
    const duplicate = await client.request(
      "session/new",
      {
        cwd: fixture.workspace,
        mcpServers: [
          acpStdioServer("PRIMARY_FIRST", firstPid),
          acpStdioServer("PRIMARY_SECOND", secondPid),
        ],
      },
      2,
    ) as any;
    expect(duplicate.error.code).toBe(-32602);
    expect(duplicate.error.message).toBe(
      "MCP server names must be unique: fixture appears more than once",
    );

    // The editor's server wins over the workspace's server of the same name.
    const created = await client.request(
      "session/new",
      {
        cwd: fixture.workspace,
        mcpServers: [acpStdioServer("PRIMARY_FIRST", firstPid)],
      },
      3,
    ) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    const prompt = await runPrompt(client, "Say hello.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    await waitForPath(firstPid, 5_000);
    expect(existsSync(secondPid)).toBe(false);
    expect(existsSync(projectPid)).toBe(false);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    if (existsSync(firstPid)) await expectMcpProcessExited(firstPid);
    if (existsSync(secondPid)) await expectMcpProcessExited(secondPid);
    fixture.close();
  }
}, TIMEOUT);
