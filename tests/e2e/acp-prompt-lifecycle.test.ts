// e2e-matrix
// The prompt worker's lifecycle on a configured connection: what junket
// accepts while a turn's worker ends. `acp.test.ts` drove these on the retired
// gateway route; the boundary is a test hook at the worker's terminal and reap,
// so every claim is about the worker, not the model route, and these run the
// connection a user configures (D-20).
import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, runPrompt } from "./fixtures/acp-client";
import { createConfiguredProviderFixture } from "./fixtures/chat-completions";

const TIMEOUT = 30_000;

// The prompt worker's terminal boundary: the test hook writes a file when the
// worker's terminal started and when its reap is ready, and waits for the
// release file, so a test can send the next request while the worker ends.
function createPromptTerminalBoundary(root: string) {
  const terminalReady = join(root, "prompt-terminal.ready");
  const reapReady = join(root, "prompt-reap.ready");
  const release = join(root, "prompt-release");
  return {
    terminalReady,
    reapReady,
    release,
    env: {
      JUNKET_TEST_ACP_PROMPT_TERMINAL_READY: terminalReady,
      JUNKET_TEST_ACP_PROMPT_REAP_READY: reapReady,
      JUNKET_TEST_ACP_PROMPT_RELEASE: release,
    },
  };
}

async function waitForPath(path: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${path}`);
}

function sendPrompt(client: AcpClient, id: number, text: string): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { prompt: [{ type: "text", text }] },
  });
}

function releasePromptBoundary(boundary: ReturnType<typeof createPromptTerminalBoundary>) {
  if (!existsSync(boundary.release)) writeFileSync(boundary.release, "release");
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

test("terminal prompt response admits immediate session/list before worker exit", async () => {
  const fixture = createConfiguredProviderFixture();
  const boundary = createPromptTerminalBoundary(fixture.home);
  const client = await AcpClient.create({ cwd: fixture.workspace, env: { ...fixture.env, ...boundary.env } });
  try {
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const first = await runPrompt(client, "Complete the first prompt.", TIMEOUT);
    expect(first.promptResult.result.stopReason).toBe("end_turn");
    await waitForPath(boundary.terminalReady);

    client.send({
      jsonrpc: "2.0",
      id: 90,
      method: "session/list",
      params: {},
    });
    await waitForPath(boundary.reapReady);
    releasePromptBoundary(boundary);

    const listed = await client.readLine() as any;
    expect(listed.id).toBe(90);
    expect(listed.error).toBeUndefined();
    expect(Array.isArray(listed.result.sessions)).toBe(true);
    expect(client.stderr).toBe("");
  } finally {
    releasePromptBoundary(boundary);
    await client.close();
    fixture.close();
  }
}, TIMEOUT);

test("terminal prompt response admits an immediate second session/prompt", async () => {
  const fixture = createConfiguredProviderFixture();
  const boundary = createPromptTerminalBoundary(fixture.home);
  const client = await AcpClient.create({ cwd: fixture.workspace, env: { ...fixture.env, ...boundary.env } });
  try {
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const first = await runPrompt(client, "Complete the first prompt.", TIMEOUT);
    expect(first.promptResult.result.stopReason).toBe("end_turn");
    await waitForPath(boundary.terminalReady);

    sendPrompt(client, 91, "Complete the second prompt.");
    await waitForPath(boundary.reapReady);
    releasePromptBoundary(boundary);

    const second = await readResponse(client, 91);
    expect(second.error).toBeUndefined();
    expect(second.result.stopReason).toBe("end_turn");
    expect(fixture.requests).toHaveLength(2);
    expect(client.stderr).toBe("");
  } finally {
    releasePromptBoundary(boundary);
    await client.close();
    fixture.close();
  }
}, TIMEOUT);

test("expected prompt validation error preserves -32602 and admits next prompt", async () => {
  const fixture = createConfiguredProviderFixture();
  const boundary = createPromptTerminalBoundary(fixture.home);
  const client = await AcpClient.create({ cwd: fixture.workspace, env: { ...fixture.env, ...boundary.env } });
  try {
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    sendPrompt(client, 92, "");

    const invalid = await readResponse(client, 92);
    expect(invalid.error).toEqual({
      code: -32602,
      message: "Empty prompt",
    });
    await waitForPath(boundary.terminalReady);

    sendPrompt(client, 93, "Complete the valid prompt.");
    await waitForPath(boundary.reapReady);
    releasePromptBoundary(boundary);

    const valid = await readResponse(client, 93);
    expect(valid.error).toBeUndefined();
    expect(valid.result.stopReason).toBe("end_turn");
    expect(client.stderr).toBe("");
  } finally {
    releasePromptBoundary(boundary);
    await client.close();
    fixture.close();
  }
}, TIMEOUT);

test("stdin shutdown joins a terminal prompt worker before teardown", async () => {
  const fixture = createConfiguredProviderFixture();
  const boundary = createPromptTerminalBoundary(fixture.home);
  const client = await AcpClient.create({ cwd: fixture.workspace, env: { ...fixture.env, ...boundary.env } });
  try {
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const prompt = await runPrompt(client, "Complete before shutdown.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    await waitForPath(boundary.terminalReady);

    // The end of input joins the worker (`endOfInput` → `reapActivePrompt`
    // → `active.thread.join`, `src/acp/server.zig`), so the process is still
    // open while the reap is held and exits once it is released.
    client.endStdin();
    await waitForPath(boundary.reapReady);
    expect(client.closed).toBe(false);
    releasePromptBoundary(boundary);

    expect(await client.waitForExit()).toBe(0);
    expect(client.stderr).toBe("");
  } finally {
    releasePromptBoundary(boundary);
    await client.close();
    fixture.close();
  }
}, TIMEOUT);
