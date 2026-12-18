// e2e-matrix
// What `session/new` admits as MCP servers on a configured connection, and what
// it never starts: a malformed stdio server, a caller-owned header on a remote
// one, a missing executable, a server that exits, and the profile's own servers
// that only an explicit list may load. `acp.test.ts` drove this on the retired
// gateway route; no step reads the model's answer, so every claim is about MCP
// admission (D-20).
import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, runPrompt, waitForCondition } from "./fixtures/acp-client";
import { createConfiguredProviderFixture } from "./fixtures/chat-completions";
import { processAlive } from "./process-alive";

const TIMEOUT = 30_000;
const MCP_STDIO_FIXTURE = join(import.meta.dirname, "fixtures", "mcp-modern-stdio.mjs");

test("ACP rejects invalid or unsupported MCP config and never loads profile MCP", async () => {
  const fixture = createConfiguredProviderFixture();
  const profilePid = join(fixture.home, "profile.pid");
  const suppliedPid = join(fixture.home, "supplied.pid");
  writeFileSync(
    join(fixture.home, ".junket", "mcp.json"),
    JSON.stringify({
      mcp: {
        profile: {
          type: "local",
          command: [process.execPath, MCP_STDIO_FIXTURE],
          environment: { JUNKET_MCP_PID_PATH: profilePid },
        },
      },
    }),
  );
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    await client.request("initialize", { protocolVersion: 1 }, 1);
    await Bun.sleep(200);
    expect(existsSync(profilePid)).toBe(false);

    const omittedNewList = await client.request("session/new", {}, 2) as any;
    expect(omittedNewList.error).toBeUndefined();
    await client.readLine();
    const malformed = await client.request(
      "session/new",
      {
        mcpServers: [{
          name: "bad",
          command: "node",
          args: [],
          env: [],
        }],
      },
      3,
    ) as any;
    expect(malformed.error.message).toContain("absolute executable path");

    const remote = await client.request(
      "session/new",
      {
        mcpServers: [{
          type: "sse",
          name: "remote",
          url: "https://example.test/mcp",
          headers: [{
            name: "MCP-Session-Id",
            value: "caller-owned",
          }],
        }],
      },
      5,
    ) as any;
    expect(remote.error.code).toBe(-32602);
    expect(remote.error.message).toContain("headers");

    const missingExecutable = await client.request(
      "session/new",
      {
        mcpServers: [{
          name: "missing",
          command: "/definitely/not/a/real/mcp-server",
          args: [],
          env: [],
        }],
      },
      6,
    ) as any;
    // Servers start when first used, so a session whose server can't
    // start still opens; the model hears it is unavailable then.
    expect(missingExecutable.error).toBeUndefined();
    await client.readLine();

    const startupFailure = await client.request(
      "session/new",
      {
        mcpServers: [{
          name: "exits",
          command: "/usr/bin/false",
          args: [],
          env: [],
        }],
      },
      7,
    ) as any;
    expect(startupFailure.error).toBeUndefined();
    await client.readLine();

    const created = await client.request(
      "session/new",
      { mcpServers: [acpStdioServer("ACTIVE_RUNTIME", suppliedPid)] },
      8,
    ) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    // The first prompt loads the supplied server's tools, starting it.
    const started = await runPrompt(client, "Start the supplied server.", TIMEOUT);
    expect(started.promptResult.result.stopReason).toBe("end_turn");
    await waitForPath(suppliedPid, 5_000);
    expect(existsSync(profilePid)).toBe(false);
    const suppliedProcess = Number(readFileSync(suppliedPid, "utf8").trim());
    expect(processAlive(suppliedProcess)).toBe(true);

    const omittedLoadList = await client.request(
      "session/load",
      { sessionId: created.result.sessionId, cwd: fixture.workspace },
      9,
    ) as any;
    expect(omittedLoadList.error).toBeUndefined();
    await expectMcpProcessExited(suppliedPid);

    const resumedWithoutList = await client.request(
      "session/resume",
      { sessionId: created.result.sessionId, cwd: fixture.workspace },
      10,
    ) as any;
    expect(resumedWithoutList.error).toBeUndefined();
    expect(processAlive(suppliedProcess)).toBe(false);
    await client.request(
      "session/close",
      { sessionId: created.result.sessionId },
      11,
    );
    expect(client.stderr).toBe("");
  } finally { await client.close(); fixture.close(); }
}, TIMEOUT);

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

async function waitForPath(path: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${path}`);
}
