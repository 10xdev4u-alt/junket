// e2e-matrix
// `session/load` against a supplied stdio MCP server: the answer comes at once
// while the old copy stops, and a call after the load starts a new copy only
// once the old one is gone. `acp.test.ts` drove these on the retired gateway
// route; both claims are about the server lifecycle and the protocol, not the
// model's route (D-20).
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, runPrompt, waitForCondition } from "./fixtures/acp-client";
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

test("ACP answers session/load at once while the old session's stdio server stops", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "acp" } }),
    (model) => configuredCompletion(model, "ACP MCP stdio"),
  ]));
  const pidPath = join(fixture.home, "fixture.pid");
  const eofPath = join(fixture.home, "fixture.eof");
  // It keeps running after its input closes, so junket sends SIGTERM after 1.5 s.
  let oldPid = 0;
  const server = {
    name: "fixture",
    command: process.execPath,
    args: [MCP_STDIO_FIXTURE],
    env: [
      { name: "JUNKET_MCP_IGNORE_EOF", value: "1" },
      { name: "JUNKET_MCP_PID_PATH", value: pidPath },
      { name: "JUNKET_MCP_EOF_PATH", value: eofPath },
    ],
  };
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [server] }, 2) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const called = await runPrompt(client, "Call the supplied MCP echo tool.", TIMEOUT);
    expect(called.promptResult.result.stopReason).toBe("end_turn");
    oldPid = Number(readFileSync(pidPath, "utf8").trim());

    const sentAt = Date.now();
    const loaded = await client.request(
      "session/load",
      { sessionId: created.result.sessionId, cwd: fixture.workspace, mcpServers: [server] },
      4,
    ) as any;
    expect(loaded.error).toBeUndefined();
    expect(Date.now() - sentAt).toBeLessThan(1_000);
    // The fixture creates the file, then writes its pid.
    await waitForCondition(
      "the old server to see its input close",
      () => existsSync(eofPath) && readFileSync(eofPath, "utf8").trim() !== "",
      5_000,
    );
    expect(readFileSync(eofPath, "utf8").trim()).toBe(String(oldPid));
    expect(processAlive(oldPid)).toBe(true);

    // Closing straight away still stops it: junket never leaves it behind. A
    // shared server is stopped by its owner, which gives a server that ignores
    // its closed stdin the usual grace before SIGTERM.
    client.endStdin();
    expect(await client.waitForExit()).toBe(0);
    await waitForCondition("the old server to stop", () => !processAlive(oldPid), 5_000);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
    // A server junket left behind would never exit by itself.
    if (oldPid && processAlive(oldPid)) process.kill(oldPid, "SIGKILL");
  }
}, TIMEOUT);

test("ACP starts a server again after session/load only once its old copy is gone", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "old" } }, "call_old"),
    (model) => configuredCompletion(model, "ACP MCP old"),
    (model) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "new" } }, "call_new"),
    (model) => configuredCompletion(model, "ACP MCP new"),
  ]));
  const pidPath = join(fixture.home, "fixture.pid");
  // It keeps running after its input closes, so the old copy takes 1.5 s to stop.
  const server = {
    name: "fixture",
    command: process.execPath,
    args: [MCP_STDIO_FIXTURE],
    env: [
      { name: "JUNKET_MCP_IGNORE_EOF", value: "1" },
      { name: "JUNKET_MCP_PID_PATH", value: pidPath },
    ],
  };
  const pids = new Set<number>();
  // The supplied server's tools are offered at once: a call, then the answer.
  const callTool = async (acp: AcpClient, callId: string) => {
    const start = turnRequests(fixture).length;
    const prompt = await runPrompt(acp, "Call the supplied MCP echo tool.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    const turns = turnRequests(fixture);
    expect(turns).toHaveLength(start + 2);
    expect(toolResultText(turns[start + 1]!.body, callId)).toContain("MODERN_MCP_TOOL_RESULT");
  };
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [server] }, 2) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    await callTool(client, "call_old");
    const oldPid = Number(readFileSync(pidPath, "utf8").trim());
    pids.add(oldPid);

    const loaded = await client.request(
      "session/load",
      { sessionId: created.result.sessionId, cwd: fixture.workspace, mcpServers: [server] },
      4,
    ) as any;
    expect(loaded.error).toBeUndefined();
    expect(processAlive(oldPid)).toBe(true);
    // The model calls the tool at once: the new copy starts only once the old one is gone.
    let oldAliveAtSwitch: boolean | null = null;
    const prompt = callTool(client, "call_new");
    let settled = false;
    prompt.finally(() => { settled = true; });
    while (!settled && oldAliveAtSwitch === null) {
      const pid = Number(readFileSync(pidPath, "utf8").trim());
      if (pid !== oldPid) {
        oldAliveAtSwitch = processAlive(oldPid);
        pids.add(pid);
      }
      await Bun.sleep(5);
    }
    await prompt;
    pids.add(Number(readFileSync(pidPath, "utf8").trim()));
    expect(pids.size).toBe(2);
    expect(oldAliveAtSwitch).toBe(false);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
    for (const pid of pids) if (processAlive(pid)) process.kill(pid, "SIGKILL");
  }
}, TIMEOUT);
