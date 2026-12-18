// e2e-matrix
// What happens to a steering prompt when junket dies during a held MCP call:
// a delivered steer comes back as the undelivered-prompt notice on the first
// `session/load` and never again, and a steer the client withdrew before the
// kill is not reported at all. `acp.test.ts` drove both on the retired gateway
// route; the claims are about junket's own session log and load notices, not
// the model's route (D-20).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, waitForCondition } from "./fixtures/acp-client";
import { MCP_TOOL_NAME, acpHttpServer } from "./fixtures/acp-mcp";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
} from "./fixtures/chat-completions";
import { startModernMcpHttpFixture } from "./fixtures/mcp-modern-http";
import { parseCompleteJsonlLines, sessionDir } from "./saved-sessions";

const TIMEOUT = 30_000;

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

/// A session's first reply is its title; a turn calls the held tool once and
/// the call never answers.
function heldCallFixture() {
  return createConfiguredProviderFixture((body: any) => {
    if (isReview(body)) {
      return configuredToolCompletion(body.model, "permission_decision", {
        decision: "clear",
        rationale: "fixture review",
      });
    }
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    return configuredToolCompletion(body.model, MCP_TOOL_NAME, { text: "hold" }, "call-held");
  });
}

function sendPrompt(client: AcpClient, id: number, text: string): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { prompt: [{ type: "text", text }] },
  });
}

function sendSteeringPrompt(client: AcpClient, id: number, text: string): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { prompt: [{ type: "text", text }], _meta: { fx: { steer: true } } },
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

/// Starts a session held inside an MCP `tools/call` and returns the ids and
/// fixture we need after the kill.
async function startHeldSession(fixture: Fixture, serverName: string) {
  const httpFixture = startModernMcpHttpFixture("stall_call");
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request(
      "session/new",
      { cwd: fixture.workspace, mcpServers: [acpHttpServer(httpFixture, serverName)] },
      2,
    ) as any;
    expect(created.error).toBeUndefined();
    const sessionId = created.result.sessionId as string;
    await client.readLine();
    await client.request("session/set_mode", { modeId: "full-access" }, 3);
    sendPrompt(client, 10, "Call the held MCP tool.");
    await waitForCondition(
      "held MCP call",
      () => httpFixture.requests.some((entry) => entry.message.method === "tools/call"),
      TIMEOUT,
    );
    return { client, httpFixture, sessionId };
  } catch (err) {
    // The caller's `finally` has no handle yet, so the resources this helper
    // acquired end here and transfer only once setup succeeded.
    await client?.close();
    httpFixture.stop();
    throw err;
  }
}

test("an ACP steer sent during a held MCP call is reported after junket is killed and the session is loaded", async () => {
  const fixture = heldCallFixture();
  const steerText = "ACP_STEER_DURING_HELD_MCP_CALL";
  let client: AcpClient | undefined;
  let httpFixture: ReturnType<typeof startModernMcpHttpFixture> | undefined;
  try {
    const held = await startHeldSession(fixture, "stall");
    client = held.client;
    httpFixture = held.httpFixture;
    const sessionId = held.sessionId;

    sendSteeringPrompt(client, 11, steerText);
    // A rejected non-steer prompt proves the reader loop processed the steer.
    sendPrompt(client, 12, "barrier");
    const barrier = await readResponse(client, 12);
    expect(barrier.error.code).toBe(-32600);

    const requestsBeforeKill = fixture.requests.length;
    const exited = client.waitForExit();
    client.kill("SIGKILL");
    await exited;
    expect(client.signalCode).toBe("SIGKILL");
    client = undefined;

    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 20);
    client.send({
      jsonrpc: "2.0",
      id: 21,
      method: "session/load",
      params: { sessionId, cwd: fixture.workspace, mcpServers: [] },
    });
    const loaded = await readUntilResponses(client, [21]);
    expect(loaded.responses.get(21)!.error).toBeUndefined();
    const updates = loaded.messages
      .filter((message) => message.method === "session/update")
      .map((message) => message.params.update);
    const noticeText = updates
      .filter((update) => update.sessionUpdate === "agent_message_chunk")
      .map((update) => update.content?.text ?? "")
      .join("\n");
    expect(noticeText).toContain("1 prompt you sent before junket stopped was not delivered:");
    expect(noticeText).toContain(steerText);
    expect(fixture.requests).toHaveLength(requestsBeforeKill);

    // Reloading again does not re-report the withdrawn pending prompt.
    client.send({
      jsonrpc: "2.0",
      id: 22,
      method: "session/load",
      params: { sessionId, cwd: fixture.workspace, mcpServers: [] },
    });
    const reloaded = await readUntilResponses(client, [22]);
    expect(reloaded.responses.get(22)!.error).toBeUndefined();
    const reloadedText = reloaded.messages
      .filter((message) => message.method === "session/update")
      .map((message) => message.params.update?.content?.text ?? "")
      .join("\n");
    expect(reloadedText).not.toContain("was not delivered:");
    expect(reloadedText).not.toContain(steerText);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    httpFixture?.stop();
    fixture.close();
  }
}, 60_000);

test("a withdrawn ACP steer is not reported after a kill", async () => {
  const fixture = heldCallFixture();
  const steerText = "WITHDRAWN_ACP_STEER";
  let client: AcpClient | undefined;
  let httpFixture: ReturnType<typeof startModernMcpHttpFixture> | undefined;
  try {
    const held = await startHeldSession(fixture, "withdraw");
    client = held.client;
    httpFixture = held.httpFixture;
    const sessionId = held.sessionId;

    sendSteeringPrompt(client, 11, steerText);
    sendPrompt(client, 12, "barrier");
    expect((await readResponse(client, 12)).error.code).toBe(-32600);

    client.send({
      jsonrpc: "2.0",
      method: "$/cancel_request",
      params: { requestId: 11 },
    });
    sendPrompt(client, 13, "barrier-after-withdraw");
    const afterWithdraw = await readUntilResponses(client, [11, 13]);
    expect(afterWithdraw.responses.get(11)!.result?.stopReason).toBe("cancelled");
    expect(afterWithdraw.responses.get(11)!.result?._meta?.fx?.steering).toBe("dropped");
    expect(afterWithdraw.responses.get(13)!.error.code).toBe(-32600);

    const log = readFileSync(join(sessionDir(fixture.home, sessionId), "log.jsonl"), "utf8");
    const kinds = parseCompleteJsonlLines<any>(log).map((line) => line.kind);
    expect(kinds).toContain("input_accepted");
    expect(kinds).toContain("input_withdrawn");

    const exited = client.waitForExit();
    client.kill("SIGKILL");
    await exited;
    expect(client.signalCode).toBe("SIGKILL");
    client = undefined;

    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 20);
    client.send({
      jsonrpc: "2.0",
      id: 21,
      method: "session/load",
      params: { sessionId, cwd: fixture.workspace, mcpServers: [] },
    });
    const loaded = await readUntilResponses(client, [21]);
    expect(loaded.responses.get(21)!.error).toBeUndefined();
    const updatesText = loaded.messages
      .filter((message) => message.method === "session/update")
      .map((message) => message.params.update?.content?.text ?? "")
      .join("\n");
    expect(updatesText).not.toContain("was not delivered:");
    expect(updatesText).not.toContain(steerText);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    httpFixture?.stop();
    fixture.close();
  }
}, 60_000);
