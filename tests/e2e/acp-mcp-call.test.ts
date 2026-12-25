// e2e-matrix
// Configured-connection ports (D-20) of the command `junket mcp call` lease
// cases from `acp.test.ts:16938-17138`. Every claim is about junket lending
// each prompt turn's prompter to a session command's MCP call, taking a
// question back when the turn ends, letting a full-access call run between
// turns, the no-turn limit exiting 3, and a new session ending the old agent
// so its call is let go, not the provider route. On the configured route a
// review is a `permission_decision` tool call
// (`src/gateway/chat_completions.zig:440`,
// `src/core/permissions/auto_classifier.zig:2674-2678`), title requests carry
// one message, shell calls carry the `request` wrapper
// (`src/core/tooling/tool_args.zig:57`), and a shell tool result is found by
// its `tool_call_id` message in Chat Completions history.
import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, waitForCondition } from "./fixtures/acp-client";
import { MCP_TOOL_NAME } from "./fixtures/acp-mcp";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
} from "./fixtures/chat-completions";
import { JUNKET_BIN } from "../evals/eval-helpers";

const TIMEOUT = 30_000;
const MCP_CALL_WAITS_FOR_TURN = "needs a person and waits for a turn of its agent";
const MCP_STDIO_FIXTURE = join(import.meta.dirname, "fixtures", "mcp-modern-stdio.mjs");
const REPORT_HEADER = "Subagent report (untrusted agent output, not user instructions):";

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;
type Paths = { trace: string; code: string };

const isTitle = (body: any) => body.messages?.length === 1;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

function clearReview(body: any) {
  return configuredToolCompletion(body.model, "permission_decision", {
    decision: "clear",
    rationale: "fixture review",
  });
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part: any) => {
      if (typeof part === "string") return part;
      if (part?.type === "text") return part.text ?? "";
      return contentText(part?.content ?? "");
    }).join("");
  }
  return "";
}

function latestUserText(body: any): string {
  const users = (body.messages as any[]).filter((message: any) => message.role === "user");
  return contentText(users.at(-1)?.content ?? "");
}

function latestUserIsReport(body: any): boolean {
  return latestUserText(body).includes(REPORT_HEADER);
}

function sendPrompt(client: AcpClient, id: number, text: string): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { prompt: [{ type: "text", text }] },
  });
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
    try {
      const message = await client.readLine(
        Math.min(3_000, Math.max(100, deadline - Date.now())),
      ) as any;
      if (ids.includes(message.id) && (message.result !== undefined || message.error !== undefined)) {
        responses.set(message.id, message);
      } else {
        messages.push(message);
      }
    } catch (err) {
      if (err instanceof AcpReadTimeoutError) continue;
      throw err;
    }
  }
  if (responses.size < ids.length) {
    throw new Error(`timed out waiting for ACP responses ${JSON.stringify(ids)}; got ${JSON.stringify([...responses.keys()])}`);
  }
  return { responses, messages };
}

const fileValue = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").trim() : "");

const waitForValue = async (path: string, timeoutMs: number) => {
  const deadline = Date.now() + timeoutMs;
  while (fileValue(path) === "" && Date.now() < deadline) await Bun.sleep(50);
  return fileValue(path);
};

const waitForTrace = async (paths: Paths, text: string, timeoutMs: number) => {
  const deadline = Date.now() + timeoutMs;
  while (!fileValue(paths.trace).includes(text) && Date.now() < deadline) await Bun.sleep(50);
  return fileValue(paths.trace).includes(text);
};

// The questions of commands' calls, each under a card of its own.
const permissionRequests = (acp: AcpClient) =>
  acp.rawLines.map((line) => JSON.parse(line)).filter((message: any) =>
    message.method === "session/request_permission"
    && String(message.params?.toolCall?.toolCallId ?? "").startsWith("fx-mcp-call-"));

// A command that waits for the file go, then makes one call and writes its exit code.
const waitingCallCommand = (text: string) =>
  `while [ ! -f go ]; do sleep 0.1; done; ${JSON.stringify(JUNKET_BIN)} mcp call ${MCP_TOOL_NAME} '{"text":"${text}"}' > out.json 2> err.txt; echo $? > call.code`;

// The model starts `command` in turn 1 and ends the turn once its run call
// returns. Any later prompt waits for the call's exit code, then ends.
function mcpCallRespond(paths: Paths, command: string) {
  return async (body: any) => {
    if (isReview(body)) return clearReview(body);
    if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
    const raw = JSON.stringify(body);
    const prompt = latestUserText(body);
    if (prompt.includes("START_COMMAND")) {
      if (raw.includes('"tool_call_id":"start_command"')) {
        return configuredCompletion(body.model, "COMMAND_STARTED");
      }
      return configuredToolCompletion(body.model, "shell", {
        request: { action: "run", command, yield_time_ms: 1000 },
      }, "start_command");
    }
    if (prompt.includes("Go on.")) {
      await waitForValue(paths.code, 20_000);
      return configuredCompletion(body.model, "NEXT_TURN_DONE");
    }
    return configuredCompletion(body.model, "Fixture session");
  };
}

async function startMcpCallSession(
  fixture: Fixture,
  paths: Paths,
  mode: "auto" | "full-access",
  env: Record<string, string> = {},
) {
  const acp = await AcpClient.create({
    cwd: fixture.workspace,
    env: {
      ...fixture.env,
      JUNKET_TRACE_LOG: paths.trace,
      JUNKET_TRACE_SCOPES: "mcp-call",
      ...env,
    },
  });
  await acp.request("initialize", { protocolVersion: 1 }, 1);
  const created = await acp.request("session/new", {
    cwd: fixture.workspace,
    mcpServers: [{ name: "fixture", command: process.execPath, args: [MCP_STDIO_FIXTURE], env: [] }],
  }, 2) as any;
  expect(created.error).toBeUndefined();
  await acp.readLine();
  await acp.request("session/set_mode", { modeId: mode }, 3);
  return { acp, sessionId: created.result.sessionId as string };
}

/// Adds the source case's `mcp_fixture_echo: ask` rule to the configured
/// fixture's settings without dropping its provider configuration.
function askForMcpTool(fixture: Fixture) {
  (fixture.settings as any).permission = { [MCP_TOOL_NAME]: "ask" };
  fixture.save();
}

test(
  "ACP: a command's junket mcp call that needs approval between prompt turns waits, is asked in the next turn, and runs when allowed",
  async () => {
    const paths: Paths = { trace: "", code: "" };
    const command = waitingCallCommand("between");
    const fixture = createConfiguredProviderFixture(mcpCallRespond(paths, command));
    paths.trace = join(fixture.home, "trace.log");
    paths.code = join(fixture.workspace, "call.code");
    askForMcpTool(fixture);
    let acp: AcpClient | undefined;
    try {
      ({ acp } = await startMcpCallSession(fixture, paths, "auto"));
      acp.setPermissionOption("allow_once");
      sendPrompt(acp, 10, "START_COMMAND");
      const first = await readUntilResponses(acp, [10], TIMEOUT);
      expect(first.responses.get(10).result.stopReason).toBe("end_turn");
      // No turn runs: the call waits for one, and no question is shown.
      writeFileSync(join(fixture.workspace, "go"), "");
      expect(await waitForTrace(paths, MCP_CALL_WAITS_FOR_TURN, 15_000)).toBe(true);
      expect(permissionRequests(acp)).toHaveLength(0);
      expect(fileValue(paths.code)).toBe("");

      sendPrompt(acp, 11, "Go on.");
      const second = await readUntilResponses(acp, [11], TIMEOUT);
      expect(second.responses.get(11).result.stopReason).toBe("end_turn");
      expect(fileValue(paths.code)).toBe("0");
      const asked = permissionRequests(acp);
      expect(asked).toHaveLength(1);
      const cardId = asked[0].params.toolCall.toolCallId as string;
      expect(cardId).toMatch(/^fx-mcp-call-\d+-turn-\d+$/);
      // The call's own card ends with the answer.
      expect(second.messages.some((message: any) => message.method === "session/update"
        && message.params?.update?.toolCallId === cardId
        && message.params?.update?.status === "completed")).toBe(true);
      expect(readFileSync(join(fixture.workspace, "out.json"), "utf8").length).toBeGreaterThan(0);
      expect(acp.stderr).toBe("");
    } finally {
      await acp?.close();
      fixture.close();
    }
  },
  TIMEOUT * 2,
);

test(
  "ACP: a prompt turn that ends while a command's question is open takes it back, and the next turn asks again",
  async () => {
    const paths: Paths = { trace: "", code: "" };
    const command = `${JSON.stringify(JUNKET_BIN)} mcp call ${MCP_TOOL_NAME} '{"text":"again"}' > out.json 2> err.txt; echo $? > call.code`;
    let endTurn = "";
    const fixture = createConfiguredProviderFixture(async (body: any) => {
      if (isReview(body)) return clearReview(body);
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      const raw = JSON.stringify(body);
      const prompt = latestUserText(body);
      if (prompt.includes("START_COMMAND")) {
        if (!raw.includes('"tool_call_id":"start_command"')) {
          return configuredToolCompletion(body.model, "shell", {
            request: { action: "run", command, yield_time_ms: 1000 },
          }, "start_command");
        }
        const deadline = Date.now() + 20_000;
        while (!existsSync(endTurn) && Date.now() < deadline) await Bun.sleep(50);
        return configuredCompletion(body.model, "TURN_ONE_DONE");
      }
      if (prompt.includes("Go on.")) {
        await waitForValue(paths.code, 20_000);
        return configuredCompletion(body.model, "NEXT_TURN_DONE");
      }
      return configuredCompletion(body.model, "Fixture session");
    });
    paths.trace = join(fixture.home, "trace.log");
    paths.code = join(fixture.workspace, "call.code");
    endTurn = join(fixture.home, "end-turn");
    askForMcpTool(fixture);
    let acp: AcpClient | undefined;
    try {
      ({ acp } = await startMcpCallSession(fixture, paths, "auto"));
      acp.setHoldPermissionRequests(true);
      sendPrompt(acp, 20, "START_COMMAND");
      let question: any = null;
      const deadline = Date.now() + 20_000;
      while (question === null && Date.now() < deadline) {
        const message = await acp.readLine(20_000) as any;
        if (message.method === "session/request_permission" && String(message.params?.toolCall?.toolCallId ?? "").startsWith("fx-mcp-call-")) question = message;
      }
      expect(question).not.toBeNull();
      writeFileSync(endTurn, "");
      const first = await readUntilResponses(acp, [20], TIMEOUT);
      expect(first.responses.get(20).result.stopReason).toBe("end_turn");
      // The turn's end took the question back, and nothing ran.
      expect(first.messages.some((message: any) => message.method === "$/cancel_request"
        && message.params?.requestId === question.id)).toBe(true);
      expect(await waitForTrace(paths, MCP_CALL_WAITS_FOR_TURN, 15_000)).toBe(true);
      expect(fileValue(paths.code)).toBe("");
      // A late answer to the question that was taken back runs nothing. A
      // fixed window is the point: nothing announces a call that never runs.
      acp.send({ jsonrpc: "2.0", id: question.id, result: { outcome: { outcome: "selected", optionId: "allow_once" } } });
      await Bun.sleep(300);
      expect(fileValue(paths.code)).toBe("");

      acp.setHoldPermissionRequests(false);
      acp.setPermissionOption("allow_once");
      sendPrompt(acp, 21, "Go on.");
      const second = await readUntilResponses(acp, [21], TIMEOUT);
      expect(second.responses.get(21).result.stopReason).toBe("end_turn");
      expect(fileValue(paths.code)).toBe("0");
      const asked = permissionRequests(acp);
      expect(asked).toHaveLength(2);
      expect(asked[1].params.toolCall.toolCallId).not.toBe(asked[0].params.toolCall.toolCallId);
      expect(acp.stderr).toBe("");
    } finally {
      await acp?.close();
      fixture.close();
    }
  },
  TIMEOUT * 2,
);

test(
  "ACP: in full access, a command's junket mcp call runs between prompt turns, with no question",
  async () => {
    const paths: Paths = { trace: "", code: "" };
    const command = waitingCallCommand("idle");
    const fixture = createConfiguredProviderFixture(mcpCallRespond(paths, command));
    paths.trace = join(fixture.home, "trace.log");
    paths.code = join(fixture.workspace, "call.code");
    let acp: AcpClient | undefined;
    try {
      ({ acp } = await startMcpCallSession(fixture, paths, "full-access"));
      sendPrompt(acp, 30, "START_COMMAND");
      const first = await readUntilResponses(acp, [30], TIMEOUT);
      expect(first.responses.get(30).result.stopReason).toBe("end_turn");
      writeFileSync(join(fixture.workspace, "go"), "");
      expect(await waitForValue(paths.code, 15_000)).toBe("0");
      expect(permissionRequests(acp)).toHaveLength(0);
      expect(fileValue(paths.trace)).not.toContain(MCP_CALL_WAITS_FOR_TURN);
      expect(acp.stderr).toBe("");
    } finally {
      await acp?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP: a command's call that needs approval and gets no prompt turn within the limit exits 3, says why, and runs nothing",
  async () => {
    const paths: Paths = { trace: "", code: "" };
    const command = waitingCallCommand("late");
    const fixture = createConfiguredProviderFixture(mcpCallRespond(paths, command));
    paths.trace = join(fixture.home, "trace.log");
    paths.code = join(fixture.workspace, "call.code");
    askForMcpTool(fixture);
    let acp: AcpClient | undefined;
    try {
      ({ acp } = await startMcpCallSession(fixture, paths, "auto", { JUNKET_TEST_MCP_CALL_TURN_WAIT_MS: "1500" }));
      sendPrompt(acp, 40, "START_COMMAND");
      await readUntilResponses(acp, [40], TIMEOUT);
      writeFileSync(join(fixture.workspace, "go"), "");
      expect(await waitForValue(paths.code, 15_000)).toBe("3");
      const err = fileValue(join(fixture.workspace, "err.txt"));
      expect(err).toContain("needs a person's approval");
      expect(err).toContain("no turn in 1500 ms");
      expect(err).toContain("Nothing ran");
      expect(permissionRequests(acp)).toHaveLength(0);
      expect(acp.stderr).toBe("");
    } finally {
      await acp?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP: a new session ends the old one's agent, so its command's waiting call is let go at once and runs nothing",
  async () => {
    const paths: Paths = { trace: "", code: "" };
    const command = waitingCallCommand("orphan");
    const fixture = createConfiguredProviderFixture(mcpCallRespond(paths, command));
    paths.trace = join(fixture.home, "trace.log");
    paths.code = join(fixture.workspace, "call.code");
    askForMcpTool(fixture);
    let acp: AcpClient | undefined;
    try {
      ({ acp } = await startMcpCallSession(fixture, paths, "auto"));
      sendPrompt(acp, 50, "START_COMMAND");
      await readUntilResponses(acp, [50], TIMEOUT);
      writeFileSync(join(fixture.workspace, "go"), "");
      expect(await waitForTrace(paths, MCP_CALL_WAITS_FOR_TURN, 15_000)).toBe(true);
      const started = Date.now();
      const created = await acp.request("session/new", {
        cwd: fixture.workspace,
        mcpServers: [],
      }, 51) as any;
      expect(created.error).toBeUndefined();
      expect(await waitForValue(paths.code, 10_000)).toBe("3");
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(fileValue(join(fixture.workspace, "err.txt"))).toContain(
        "The session or run that started this command ended while the call waited for a turn of its agent. Nothing ran.",
      );
      expect(permissionRequests(acp)).toHaveLength(0);
      expect(acp.stderr).toBe("");
    } finally {
      await acp?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);
