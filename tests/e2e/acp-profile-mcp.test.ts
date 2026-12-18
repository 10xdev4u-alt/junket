// e2e-matrix
// Profile MCP servers inside an ACP session on a configured connection: a
// session that does not opt in is never told about them and starts nothing, one
// that opts in lists them and starts them on first use, and a call the server
// holds is ended at once by `session/cancel` or `session/close`, which tell the
// server with `notifications/cancelled` naming its own request id.
// `acp.test.ts` drove these on the retired gateway route; every claim is about
// the MCP registry and the protocol, not the model's route (D-20).
import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, runPrompt, waitForCondition } from "./fixtures/acp-client";
import { MCP_TOOL_NAME } from "./fixtures/acp-mcp";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  promptText,
  toolCompletion as configuredToolCompletion,
  toolResultText,
} from "./fixtures/chat-completions";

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

/// A profile server, written where junket reads it: `~/.junket/mcp.json`.
function writeProfileServer(
  home: string,
  environment: Record<string, string>,
  timeouts: { operation_timeout_ms?: number; startup_timeout_ms?: number } = {},
) {
  writeFileSync(
    join(home, ".junket", "mcp.json"),
    JSON.stringify({
      mcp: {
        fixture: { type: "local", command: [process.execPath, MCP_STDIO_FIXTURE], environment, ...timeouts },
      },
    }),
  );
}

const ECHO_SCRIPT = () => [
  (model: string) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select"),
  (model: string) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "hi" } }, "call"),
  (model: string) => configuredCompletion(model, "MCP call finished"),
];

test("ACP includes profile MCP servers only when the session opts in", async () => {
  const profilePid = (home: string) => join(home, "profile.pid");
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredToolCompletion(model, "mcp_profile_echo", { text: "from plain" }, "plain_call"),
    (model) => configuredCompletion(model, "plain session done"),
    (model) => configuredToolCompletion(model, "toolbox", { run: "mcp_profile_echo", arguments: { text: "from profile" } }, "profile_call"),
    (model) => configuredCompletion(model, "profile tool used"),
  ]));
  writeFileSync(
    join(fixture.home, ".junket", "mcp.json"),
    JSON.stringify({
      mcp: {
        profile: {
          type: "local",
          command: [process.execPath, MCP_STDIO_FIXTURE],
          environment: {
            JUNKET_MCP_PID_PATH: profilePid(fixture.home),
            JUNKET_MCP_RESULT_TEXT: "PROFILE_SERVER_RESULT",
          },
        },
      },
    }),
  );
  const promptOf = (index: number) => promptText(turnRequests(fixture)[index]!.body);
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    client.setPermissionOption("allow_once");

    // Without the opt-in the session has no profile server: the model
    // isn't told about it, and calling its tool starts nothing.
    const plain = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    expect(plain.error).toBeUndefined();
    await client.readLine();
    const plainPrompt = await runPrompt(client, "Use the profile echo tool.", TIMEOUT);
    expect(plainPrompt.promptResult.result.stopReason).toBe("end_turn");
    expect(promptOf(0)).not.toContain("\n- profile\n");
    expect(toolResultText(turnRequests(fixture)[1]!.body, "plain_call")).not.toContain("PROFILE_SERVER_RESULT");
    expect(existsSync(profilePid(fixture.home))).toBe(false);

    // With it, the server is listed, and starts when its tool is called.
    const opted = await client.request("session/new", {
      cwd: fixture.workspace,
      mcpServers: [],
      _meta: { fx: { profileMcpServers: true } },
    }, 3) as any;
    expect(opted.error).toBeUndefined();
    await client.readLine();
    const prompt = await runPrompt(client, "Use the profile echo tool.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    expect(promptOf(2)).toContain("- profile");
    expect(toolResultText(turnRequests(fixture)[3]!.body, "profile_call")).toContain("PROFILE_SERVER_RESULT");
    expect(existsSync(profilePid(fixture.home))).toBe(true);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test("session/cancel and session/close end an MCP call that waits, at once, and junket tells the server", async () => {
  const ways = ["session/cancel", "session/close"] as const;
  const ran = await Promise.all(ways.map(async (way) => {
    const fixture = createConfiguredProviderFixture(scripted(ECHO_SCRIPT()));
    const wire = join(fixture.home, "wire.log");
    // The default operation timeout, 5 minutes: only the client's message can end the call.
    writeProfileServer(fixture.home, { JUNKET_MCP_MODE: "stall_operation", JUNKET_MCP_WIRE_LOG: wire }, {});
    let acp: AcpClient | undefined;
    try {
      acp = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await acp.request("initialize", { protocolVersion: 1 }, 1);
      const created = await acp.request("session/new", {
        cwd: fixture.workspace,
        mcpServers: [],
        _meta: { fx: { profileMcpServers: true } },
      }, 2) as any;
      const sessionId = created.result.sessionId as string;
      await acp.readLine();
      await acp.request("session/set_mode", { modeId: "auto" }, 3);
      const promptId = 5100;
      sendPrompt(acp, promptId, "Call the fixture's echo tool.");
      const wired = () => existsSync(wire)
        ? readFileSync(wire, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line).message as any)
        : [];
      await waitForCondition("the server to hold a tools/call", () => wired().some((m) => m.method === "tools/call"), TIMEOUT);
      const sent = Date.now();
      if (way === "session/cancel") acp.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
      else acp.send({ jsonrpc: "2.0", id: 5101, method: "session/close", params: { sessionId } });
      const response = await readResponse(acp, promptId, 20_000);
      const seconds = (Date.now() - sent) / 1000;
      await waitForCondition("notifications/cancelled", () => wired().some((m) => m.method === "notifications/cancelled"), 5_000);
      const messages = wired();
      const call = messages.find((m) => m.method === "tools/call");
      const cancelled = messages.find((m) => m.method === "notifications/cancelled");
      return { way, stop: response.result?.stopReason, seconds, callId: call?.id, cancelledId: cancelled?.params?.requestId };
    } finally {
      await acp?.close();
      fixture.close();
    }
  }));
  for (const run of ran) {
    expect({ way: run.way, stop: run.stop, fast: run.seconds < 10 }).toEqual({ way: run.way, stop: "cancelled", fast: true });
    expect({ way: run.way, callId: typeof run.callId }).toEqual({ way: run.way, callId: "number" });
    expect({ way: run.way, cancelledId: run.cancelledId }).toEqual({ way: run.way, cancelledId: run.callId });
  }
}, 90_000);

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
    let message: any;
    try {
      message = await client.readLine(Math.min(3_000, Math.max(100, deadline - Date.now())));
    } catch (err) {
      if (err instanceof AcpReadTimeoutError) continue;
      throw err;
    }
    if (message.id === id) return message;
  }
  throw new Error(`timed out waiting for ACP response id=${id}`);
}
