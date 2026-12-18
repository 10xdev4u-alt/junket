// e2e-matrix
// Permission requests around the ends of a session on a configured connection:
// end of input during a held request, `session/close` after a cancel, a request
// answered before end of input, and a cancel that leaves the next prompt able
// to ask. `acp.test.ts` drove these on the retired gateway route; each holds a
// write outside the session's rules at the permission boundary, so every claim
// is about the protocol, not the model route (D-20).
import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, runPrompt, waitForCondition } from "./fixtures/acp-client";
import { completion as configuredCompletion, createConfiguredProviderFixture, neverAnswers, toolCompletion as configuredToolCompletion } from "./fixtures/chat-completions";

const TIMEOUT = 30_000;

test("ACP EOF refuses a permission request that begins after end of input", async () => {
  let target = "";
  const fixture = createConfiguredProviderFixture(body =>
    configuredToolCompletion(body.model, "write_file", { path: target, content: "blocked\n" }, "after_eof_perm_1"));
  const boundary = createPromptPermissionBoundary(fixture.home);
  target = join(fixture.workspace, "never-written.txt");
  const client = await AcpClient.create({ cwd: fixture.workspace, env: { ...fixture.env, ...boundary.env } });
  try {
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.readLine();
    await client.request("session/set_mode", { modeId: "ask" }, 4);
    sendPrompt(client, 5, "Write a file that requires permission.");
    await waitForPath(boundary.permissionReady, 5_000);

    // The end of input while the prompt runs closes junket at once, before
    // the held permission request begins (`tests/tla/acp_eof/AcpEof.tla`
    // EofLeavesRunningTurnOpen).
    client.endStdin();
    expect(await client.waitForExit(5_000)).toBe(0);
    expect(client.stderr).toBe("");
    expect(
      client.rawLines.some((line) => JSON.parse(line).method === "session/request_permission"),
    ).toBe(false);
    expect(existsSync(target)).toBe(false);
  } finally {
    releasePromptBoundary(boundary);
    await client.close();
    fixture.close();
  }
}, TIMEOUT);

test("ACP session/close refuses a permission request that begins after cancel", async () => {
  let blockedTarget = "";
  let allowedTarget = "";
  const fixture = createConfiguredProviderFixture(body => {
    // `promptText` cannot read a tool call's null content, so the marker is
    // read from the whole conversation.
    if (JSON.stringify(body.messages).includes("AFTER_CLOSE")) {
      if (!JSON.stringify(body.messages).includes("after_close_write")) {
        return configuredToolCompletion(body.model, "write_file", { path: allowedTarget, content: "ALLOWED\n" }, "after_close_write");
      }
      return configuredCompletion(body.model, "wrote after close");
    }
    return configuredToolCompletion(body.model, "write_file", { path: blockedTarget, content: "BLOCKED\n" }, "during_close_write");
  });
  const boundary = createPromptPermissionBoundary(fixture.home);
  blockedTarget = join(fixture.workspace, "blocked-by-close.txt");
  allowedTarget = join(fixture.workspace, "after-close.txt");
  const client = await AcpClient.create({ cwd: fixture.workspace, env: { ...fixture.env, ...boundary.env } });
  try {
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    const sessionId = created.result.sessionId;
    await client.readLine();
    await client.request("session/set_mode", { modeId: "ask" }, 4);
    sendPrompt(client, 5, "Write a file while session/close arrives.");
    await waitForPath(boundary.permissionReady, 5_000);

    client.send({
      jsonrpc: "2.0",
      id: 6,
      method: "session/close",
      params: { sessionId },
    });
    await waitForPath(boundary.reapReady, 5_000);
    releasePromptBoundary(boundary);

    const closeResp = await readResponse(client, 6, 5_000);
    expect(closeResp.error).toBeUndefined();
    expect(
      client.rawLines.some((line) => JSON.parse(line).method === "session/request_permission"),
    ).toBe(false);
    expect(existsSync(blockedTarget)).toBe(false);

    const nextSession = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 7) as any;
    expect(nextSession.error).toBeUndefined();
    await client.readLine();
    await client.request("session/set_mode", { modeId: "ask" }, 8);
    client.setPermissionOption("allow_once");
    const nextPrompt = await runPrompt(client, "AFTER_CLOSE", 5_000);
    expect(nextPrompt.promptResult.result.stopReason).toBe("end_turn");
    expect(readFileSync(allowedTarget, "utf8")).toBe("ALLOWED\n");

    client.endStdin();
    expect(await client.waitForExit(5_000)).toBe(0);
    expect(client.stderr).toBe("");
  } finally {
    releasePromptBoundary(boundary);
    await client.close();
    fixture.close();
  }
}, TIMEOUT);

test("ACP permission request answered before EOF completes before exit", async () => {
  let target = "";
  const fixture = createConfiguredProviderFixture(body => {
    if (!JSON.stringify(body.messages).includes("before_eof_perm_1")) {
      return configuredToolCompletion(body.model, "write_file", { path: target, content: "APPROVED\n" }, "before_eof_perm_1");
    }
    return configuredCompletion(body.model, "permission answered before eof");
  });
  target = join(fixture.workspace, "approved.txt");
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.readLine();
    await client.request("session/set_mode", { modeId: "ask" }, 4);
    client.setPermissionOption("allow_once");

    const result = await runPrompt(client, "Write a file with permission.", 5_000);
    expect(result.promptResult.result.stopReason).toBe("end_turn");
    expect(readFileSync(target, "utf8")).toBe("APPROVED\n");
    expect(
      client.rawLines.some((line) => JSON.parse(line).method === "session/request_permission"),
    ).toBe(true);

    client.endStdin();
    expect(await client.waitForExit(5_000)).toBe(0);
    expect(client.stderr).toBe("");
  } finally {
    await client.close();
    fixture.close();
  }
}, TIMEOUT);

test("ACP session/cancel leaves subsequent prompts able to request and answer permission", async () => {
  let target = "";
  const fixture = createConfiguredProviderFixture(body => {
    if (JSON.stringify(body.messages).includes("SERVE_AFTER_CANCEL")) {
      if (!JSON.stringify(body.messages).includes("after_cancel_write")) {
        return configuredToolCompletion(body.model, "write_file", { path: target, content: "SERVED\n" }, "after_cancel_write");
      }
      return configuredCompletion(body.model, "served after cancel");
    }
    return neverAnswers();
  });
  target = join(fixture.workspace, "after-cancel.txt");
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    const sessionId = created.result.sessionId;
    await client.readLine();
    await client.request("session/set_mode", { modeId: "ask" }, 4);

    sendPrompt(client, 5, "CANCEL_FIRST_TURN");
    await waitForCondition("cancelled turn reaches the fixture", () => fixture.requests.length === 1, TIMEOUT);
    const cancelResp = await client.request("session/cancel", { sessionId }, 6) as any;
    expect(cancelResp.error).toBeUndefined();
    const firstOutcome = await readResponse(client, 5, 5_000);
    expect(firstOutcome.result.stopReason).toBe("cancelled");

    client.setPermissionOption("allow_once");
    const secondOutcome = await runPrompt(client, "SERVE_AFTER_CANCEL", 5_000);
    expect(secondOutcome.promptResult.result.stopReason).toBe("end_turn");
    expect(readFileSync(target, "utf8")).toBe("SERVED\n");
    expect(
      client.rawLines.some((line) => JSON.parse(line).method === "session/request_permission"),
    ).toBe(true);

    client.endStdin();
    expect(await client.waitForExit(5_000)).toBe(0);
    expect(client.stderr).toBe("");
  } finally {
    await client.close();
    fixture.close();
  }
}, TIMEOUT);

async function waitForPath(path: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${path}`);
}

// The permission boundary: the test hook writes a file when a permission
// request is about to be sent and when the prompt's reap is ready, and waits
// for the release file, so a test can end the session while the request waits.
function createPromptPermissionBoundary(root: string) {
  const permissionReady = join(root, "permission.ready");
  const reapReady = join(root, "permission-reap.ready");
  const release = join(root, "permission.release");
  return {
    permissionReady,
    reapReady,
    release,
    env: {
      JUNKET_TEST_ACP_PERMISSION_READY: permissionReady,
      JUNKET_TEST_ACP_PROMPT_REAP_READY: reapReady,
      JUNKET_TEST_ACP_PERMISSION_RELEASE: release,
    },
  };
}

function releasePromptBoundary(boundary: ReturnType<typeof createPromptPermissionBoundary>) {
  if (!existsSync(boundary.release)) writeFileSync(boundary.release, "release");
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
