// e2e-matrix
// What an MCP tool call is titled: the server's title with VT and FF trimmed, or
// the tool's name when the title is unusable, or the annotation title, live and
// replayed by `session/load`. `acp.test.ts` drove this on the retired gateway
// route; every claim is about junket's title reader, not the model's route
// (D-20).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, runPrompt } from "./fixtures/acp-client";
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

async function readUntilResponses(
  client: AcpClient,
  ids: number[],
  timeoutMs = TIMEOUT,
): Promise<{ responses: Map<number, any>; messages: any[] }> {
  const responses = new Map<number, any>();
  const messages: any[] = [];
  const deadline = Date.now() + timeoutMs;
  while (responses.size < ids.length && Date.now() < deadline) {
    let message: any;
    try {
      message = await client.readLine(Math.min(3_000, Math.max(100, deadline - Date.now())));
    } catch (err) {
      if (err instanceof AcpReadTimeoutError) continue;
      throw err;
    }
    if (ids.includes(message.id) && (message.result !== undefined || message.error !== undefined)) {
      responses.set(message.id, message);
    } else {
      messages.push(message);
    }
  }
  if (responses.size < ids.length) {
    throw new Error(`timed out waiting for ACP responses ${JSON.stringify(ids)}; got ${JSON.stringify([...responses.keys()])}`);
  }
  return { responses, messages };
}

function acpStdioServer(resultText: string, pidPath: string, mode = "normal", extraEnv: Record<string, string> = {}) {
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

test("ACP titles MCP tool calls with the trimmed title, the annotation title, or the tool name, live and on session/load", async () => {
  const tools = [
    { name: "wrapped_vt_ff", title: "\u000bRead file\u000c", description: "Reads a file.", inputSchema: { type: "object" } },
    { name: "wrapped_mixed", title: " \u000c Read file\u000b\n", description: "Reads a file.", inputSchema: { type: "object" } },
    { name: "interior_vt", title: "Read\u000bfile", description: "Reads a file.", inputSchema: { type: "object" } },
    { name: "only_vt_ff", title: "\u000c\u000b", description: "Reads a file.", inputSchema: { type: "object" } },
    {
      name: "annot_fallback",
      title: "\u000b\u000c",
      annotations: { title: "\u000bFrom annot\u000c" },
      description: "Reads a file.",
      inputSchema: { type: "object" },
    },
  ];
  const replies = tools.map((tool, index) =>
    (model: string) => configuredToolCompletion(model, `mcp_fixture_${tool.name}`, {}, `title_${index}`));
  replies.push((model: string) => configuredCompletion(model, "TITLES_DONE"));
  const fixture = createConfiguredProviderFixture(scripted(replies));
  const mcpPid = join(fixture.home, "titles.pid");
  const listReply = `"result":${JSON.stringify({ resultType: "complete", ttlMs: 60_000, tools })}`;
  const mcpServers = [acpStdioServer("unused", mcpPid, "normal", { JUNKET_MCP_LIST_REPLY: listReply })];
  const titlesByName = (updates: any[]) =>
    Object.fromEntries(
      updates
        .filter((update) => update?.sessionUpdate === "tool_call" && String(update.name).startsWith("mcp_fixture_"))
        .map((update) => [update.name, update.title]),
    );
  const expected = {
    mcp_fixture_wrapped_vt_ff: "Read file",
    mcp_fixture_wrapped_mixed: "Read file",
    mcp_fixture_interior_vt: "interior_vt",
    mcp_fixture_only_vt_ff: "only_vt_ff",
    mcp_fixture_annot_fallback: "From annot",
  };
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers }, 2) as any;
    expect(created.error).toBeUndefined();
    const sessionId = created.result.sessionId;
    client.setPermissionOption("allow_once");

    const prompt = await runPrompt(client, "Call each MCP tool once.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    expect(titlesByName(prompt.messages.map((message) => message.params?.update))).toEqual(expected);
    await client.close();

    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    client.send({
      jsonrpc: "2.0",
      id: 2,
      method: "session/load",
      params: { sessionId, cwd: fixture.workspace, mcpServers: [] },
    });
    const loaded = await readUntilResponses(client, [2]);
    expect(loaded.responses.get(2)!.error).toBeUndefined();
    const replayed = loaded.messages
      .filter((message) => message.method === "session/update")
      .map((message) => message.params.update);
    expect(titlesByName(replayed)).toEqual(expected);
  } finally {
    await client?.close();
    fixture.close();
    if (processAlive(Number(readFileSync(mcpPid, "utf8").trim() || "0"))) await expectMcpProcessExited(mcpPid);
  }
}, 60_000);
