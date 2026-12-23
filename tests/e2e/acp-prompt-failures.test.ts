// e2e-matrix
// ACP prompt failures on configured connections: a non-retryable provider
// failure keeps -32603 and leaves the server usable, a content filter that
// blocks every resend ends the prompt as refused, three length-cut replies with
// tool calls stop with max_tokens without running them, silent tools then three
// empty length replies stop with max_tokens without a summary, and a tool call
// nested past the stringify limit fails as invalid JSON does. `acp.test.ts`
// drove these on the retired gateway route; every claim is about the prompt's
// outcome, not the model's route (D-20). A Chat Completions stream throws on an
// error chunk (`src/gateway/chat_completions_protocol.zig:709`), so the
// non-retryable failure case uses an openai-responses connection: its error
// event finishes provider_error (`src/gateway/responses_protocol.zig:1101-1105`)
// with non_retryable for a code other than server_error or rate_limit_exceeded
// (`src/gateway/responses_protocol.zig:1197-1212`). The content-filter case
// stays on openai-chat-completions: the configured consumer turns the codec's
// ContentFiltered error into a completed content_filter reply
// (`src/gateway/chat_completions.zig:128-142`), so the resend loop and refusal
// path (`src/acp/prompt.zig:247-249`) run as on the gateway route. The
// deep-arguments case stays on openai-chat-completions too: the codec returns
// arguments nested past the parse limit as sent
// (`src/gateway/chat_completions_protocol.zig:993-999`), so the tool loop
// classifies arguments past the stringify bound as malformed JSON
// (`src/core/shared/types.zig:1054-1063`) and fails just that call. The length
// cases stay on openai-chat-completions, whose output limit is `max_tokens` when
// output_limit_field is unset (`src/core/config/configured_provider.zig:127-128`,
// `src/gateway/chat_completions.zig:99`). The tail prompt-outcome cases from
// `acp.test.ts:19558-19930` join the same configured file: content-filter
// blocks after a tool step, step-limit stops (`max_turn_requests`), failed
// first requests, native-log dropping of refused or JSON-RPC-failed prompts,
// kept failed turns, and the kept content-filter report turn. One source case
// (`ACP ends a kept failed turn, an empty reply twice...`) stays unreachable:
// empty replies need finish_reason `other` (`orchestrator.zig:13287`), and the
// Chat Completions codec accepts only stop, tool_calls, length and
// content_filter (`chat_completions_protocol.zig:764-766`).
import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, runPrompt } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  conversationText,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
} from "./fixtures/chat-completions";
import { logLinesWithCopies } from "./saved-sessions";

const TIMEOUT = 30_000;

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => (tool.function?.name ?? tool.name) === "permission_decision");

const isTitle = (body: any) =>
  body.messages?.length === 1 ||
  typeof body.input === "string" ||
  (Array.isArray(body.input) && body.input.length === 1);

/// One scripted reply per conversation turn; the title carries the prompt
/// alone and is answered without taking a step, and an auto-mode review is
/// answered clear in the connection's own protocol.
function scripted(replies: Array<(model: string) => Response>) {
  let turn = 0;
  return (body: any) => {
    const responses = !Array.isArray(body.messages);
    if (isReview(body)) {
      return responses
        ? responsesToolCompletion(body.model, "permission_decision", {
          decision: "clear",
          rationale: "fixture review",
        })
        : configuredToolCompletion(body.model, "permission_decision", {
          decision: "clear",
          rationale: "fixture review",
        });
    }
    if (isTitle(body)) {
      return responses
        ? responsesCompletion(body.model, "Fixture session")
        : configuredCompletion(body.model, "Fixture session");
    }
    const reply = replies[turn];
    turn += 1;
    return reply
      ? reply(body.model)
      : responses
      ? responsesCompletion(body.model, "done")
      : configuredCompletion(body.model, "done");
  };
}

/// The conversation's requests: the prompt's and one after each tool call or
/// resend. A title carries one message, and a review rides as a
/// `permission_decision` call, so neither is here.
function turnRequests(fixture: Fixture) {
  return fixture.requests.filter(entry => {
    const body = entry.body;
    if (!body || isReview(body) || isTitle(body)) return false;
    if (Array.isArray(body.messages)) return body.messages.length > 1;
    if (Array.isArray(body.input)) return body.input.length > 1;
    return false;
  });
}

/// A Chat Completions stream sent as given: one delta chunk per entry, then the
/// usage trailer and `[DONE]`. The reducer takes the finish reason on the delta
/// chunk and reads usage after it (`src/gateway/chat_completions_protocol.zig:719-722`).
function chatSse(
  model: string,
  choices: Array<{ delta: Record<string, unknown>; finish_reason: string | null }>,
  usage = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
) {
  const deltas = choices.map(choice => ({
    id: "chat-local",
    model,
    choices: [{ index: 0, ...choice }],
  }));
  const body = deltas.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") +
    `data: ${JSON.stringify({ id: "chat-local", model, choices: [], usage })}\n\n` +
    "data: [DONE]\n\n";
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function lengthLimitedCommandCall(model: string, command: string) {
  const request = { action: "run", yield_time_ms: 30_000, timeout_ms: 600_000, command };
  return chatSse(model, [
    { delta: { role: "assistant", content: "ACP partial output" }, finish_reason: null },
    {
      delta: {
        tool_calls: [{
          index: 0,
          id: "command_1",
          type: "function",
          function: { name: "shell", arguments: JSON.stringify({ request }) },
        }],
      },
      finish_reason: null,
    },
    { delta: {}, finish_reason: "length" },
  ]);
}

function noToolLength(model: string) {
  return chatSse(
    model,
    [{ delta: {}, finish_reason: "length" }],
    { prompt_tokens: 12, completion_tokens: 0, total_tokens: 12 },
  );
}

/// A Responses stream sent as given, with a sequence number on each event, the
/// shape `fixtures/responses.ts` shows.
function responsesSse(events: Array<Record<string, unknown>>) {
  const body = events
    .map((event, index) =>
      `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: index })}\n\n`
    )
    .join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

type ResponsesItem = {
  item: Record<string, unknown>;
  events: Array<Record<string, unknown>>;
};

function responsesTextItem(text: string, outputIndex: number): ResponsesItem {
  const id = "msg-local";
  const part = { type: "output_text", text, annotations: [] };
  const item = { id, type: "message", role: "assistant", status: "completed", content: [part] };
  const at = { item_id: id, output_index: outputIndex, content_index: 0 };
  return {
    item,
    events: [
      { type: "response.output_item.added", output_index: outputIndex, item: { ...item, status: "in_progress", content: [] } },
      { type: "response.content_part.added", ...at, part: { ...part, text: "" } },
      { type: "response.output_text.delta", ...at, delta: text },
      { type: "response.output_text.done", ...at, text },
      { type: "response.content_part.done", ...at, part },
      { type: "response.output_item.done", output_index: outputIndex, item },
    ],
  };
}

function responsesFunctionCallItem(
  name: string,
  argumentsJson: string,
  callId: string,
  outputIndex: number,
): ResponsesItem {
  const id = "fc-local";
  const item = { id, type: "function_call", status: "completed", call_id: callId, name, arguments: argumentsJson };
  const at = { item_id: id, output_index: outputIndex };
  return {
    item,
    events: [
      { type: "response.output_item.added", output_index: outputIndex, item: { ...item, status: "in_progress", arguments: "" } },
      { type: "response.function_call_arguments.delta", ...at, delta: argumentsJson },
      { type: "response.function_call_arguments.done", ...at, arguments: argumentsJson },
      { type: "response.output_item.done", output_index: outputIndex, item },
    ],
  };
}

function responsesReply(model: string, items: ResponsesItem[]) {
  return responsesSse([
    ...items.flatMap(item => item.events),
    {
      type: "response.completed",
      response: {
        id: "resp-local",
        object: "response",
        status: "completed",
        model,
        output: items.map(item => item.item),
      },
    },
  ]);
}

function responsesCompletion(model: string, text: string) {
  return responsesReply(model, [responsesTextItem(text, 0)]);
}

function responsesToolCompletion(model: string, name: string, args: unknown, callId = "call-local") {
  return responsesReply(model, [
    responsesFunctionCallItem(name, JSON.stringify(args), callId, 0),
  ]);
}

function responsesError(code: string, message: string) {
  return responsesSse([{ type: "error", code, message }]);
}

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

function releasePromptBoundary(boundary: ReturnType<typeof createPromptTerminalBoundary>) {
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

async function startAutoSession(client: AcpClient) {
  await client.request("initialize", { protocolVersion: 1 }, 1);
  const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
  await client.readLine(); // consume session/update notification
  await client.request("session/set_mode", { modeId: "auto" }, 3);
  const sessionId = created.result?.sessionId as string;
  expect(sessionId).toBeTruthy();
  return sessionId;
}

test(
  "non-retryable prompt failure preserves -32603 and leaves the server usable",
  async () => {
    // A Chat Completions error chunk throws ProviderError and never makes a
    // provider_error finish (chat_completions_protocol.zig:709,764); the
    // Responses protocol reports its error event as a non_retryable
    // provider_error completion (responses_protocol.zig:1101-1105,1207-1212),
    // which the runtime ends as ModelError (orchestrator.zig:12630-12633,12673).
    const fixture = createConfiguredProviderFixture(undefined, {
      "/v1/responses": scripted([
        () => responsesError("invalid_request_error", "rejected request fixture"),
      ]),
    });
    fixture.settings.providers.local.protocol = "openai-responses";
    fixture.save();
    const boundary = createPromptTerminalBoundary(fixture.home);
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: { ...fixture.env, ...boundary.env },
      });
      await startAutoSession(client);
      sendPrompt(client, 94, "Return the incomplete fixture.");

      const failed = await readResponse(client, 94);
      expect(failed.error).toEqual({
        code: -32603,
        message: "ModelError",
      });
      await waitForPath(boundary.terminalReady);

      client.send({
        jsonrpc: "2.0",
        id: 95,
        method: "session/list",
        params: {},
      });
      await waitForPath(boundary.reapReady);
      releasePromptBoundary(boundary);

      const listed = await readResponse(client, 95);
      expect(listed.error).toBeUndefined();
      expect(Array.isArray(listed.result.sessions)).toBe(true);
      expect(client.stderr).toBe("");
    } finally {
      releasePromptBoundary(boundary);
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "content filter that blocks every resend ends the prompt as refused and leaves the server usable",
  async () => {
    // The configured consumer turns a Chat Completions content_filter finish
    // into a completed content_filter reply, so the resend loop and refusal
    // path (orchestrator.zig:12413-12414,12432-12434; acp/prompt.zig:247-249)
    // run as they do on the gateway route.
    const replies = Array.from({ length: 4 }, () => (model: string) =>
      chatSse(model, [{ delta: {}, finish_reason: "content_filter" }]));
    const fixture = createConfiguredProviderFixture(scripted(replies));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: fixture.env,
      });
      await startAutoSession(client);
      sendPrompt(client, 97, "Return the blocked fixture.");

      const messages: any[] = [];
      let response: any = null;
      while (!response) {
        const message = await client.readLine(TIMEOUT) as any;
        if (message.id === 97) {
          response = message;
        } else {
          messages.push(message);
        }
      }

      expect(response.error).toBeUndefined();
      expect(response.result.stopReason).toBe("refusal");
      const texts = messages
        .filter((message) =>
          message.method === "session/update" &&
          message.params?.update?.sessionUpdate === "agent_message_chunk"
        )
        .map((message) => message.params.update.content.text);
      expect(texts).toContain("Blocked by the content filter. Change your request and send it again.");
      expect(turnRequests(fixture)).toHaveLength(4);

      client.send({ jsonrpc: "2.0", id: 98, method: "session/list", params: {} });
      const listed = await readResponse(client, 98);
      expect(listed.error).toBeUndefined();
      expect(Array.isArray(listed.result.sessions)).toBe(true);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "provider length with tool calls three times in a row returns max output tokens without execution",
  async () => {
    const fixture = createConfiguredProviderFixture(scripted([1, 2, 3].map(() =>
      (model: string) => lengthLimitedCommandCall(model, "printf executed > command-must-not-run.txt")
    )));
    const sentinelPath = join(fixture.workspace, "command-must-not-run.txt");
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: fixture.env,
      });
      await startAutoSession(client);
      const result = await runPrompt(client, "Run the fixture command.", TIMEOUT);

      expect(result.promptResult.result.stopReason).toBe("max_tokens");
      expect(JSON.stringify(result.messages)).toContain("ACP partial output");
      expect(JSON.stringify(result.messages)).toContain("did not run them");
      expect(existsSync(sentinelPath)).toBe(false);
      expect(turnRequests(fixture)).toHaveLength(3);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "provider length before any text three times in a row after silent tools returns max output tokens without a summary",
  async () => {
    const fixture = createConfiguredProviderFixture(scripted([
      (model) => configuredToolCompletion(model, "read_file", { path: "a.txt" }, "read_1"),
      (model) => configuredToolCompletion(model, "read_file", { path: "b.txt" }, "read_2"),
      (model) => noToolLength(model),
      (model) => noToolLength(model),
      (model) => noToolLength(model),
    ]));
    // No model output limit is declared, so the first three requests name
    // none and the retry names junket's own 32768 limit in `max_tokens`
    // (configured_provider.zig:127-128; chat_completions.zig:99).
    (fixture.settings.providers.local.model_metadata as Record<string, any>)["local-model"] = {
      context_window: 262144,
      supports_tool_use: true,
    };
    fixture.save();
    writeFileSync(join(fixture.workspace, "a.txt"), "a\n");
    writeFileSync(join(fixture.workspace, "b.txt"), "b\n");
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: fixture.env,
      });
      await startAutoSession(client);
      const result = await runPrompt(client, "Read both fixture files.", TIMEOUT);

      expect(result.promptResult.result.stopReason).toBe("max_tokens");
      // Each empty cut reply gets a note with an output limit, the third
      // ends the turn, and no request asks for a summary.
      const turns = turnRequests(fixture);
      expect(turns).toHaveLength(5);
      expect(turns[2]!.body.max_tokens).toBeUndefined();
      expect(turns[2]!.body.max_completion_tokens).toBeUndefined();
      const retryLimit = turns[3]!.body.max_tokens;
      expect(retryLimit).toBeGreaterThan(0);
      expect(retryLimit).toBeLessThanOrEqual(32_768);
      expect(turns[3]!.body.max_completion_tokens).toBeUndefined();
      expect(conversationText(turns[3]!.body)).toContain("before any text or tool call, likely while thinking.");
      expect(conversationText(turns[4]!.body)).toContain("again before any text or tool call");
      expect(JSON.stringify(result.messages)).toContain("so junket stopped the turn");
      expect(fixture.requests.some(({ body }) =>
        JSON.stringify(body).includes("Summarize what you just did.")
      )).toBe(false);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "a model tool call whose arguments nest past the stringify limit fails as invalid JSON does",
  async () => {
    const deepCallId = "acp_deep_1";
    const deepPad = `${"[".repeat(600)}${"]".repeat(600)}`;
    let target = "";
    const deepArguments = () =>
      `{"path":${JSON.stringify(target)},"content":"x","pad":${deepPad}}`;
    const fixture = createConfiguredProviderFixture(scripted([
      (model) => chatSse(model, [
        { delta: { role: "assistant", content: "ACP needs one detail." }, finish_reason: null },
        {
          delta: {
            tool_calls: [{
              index: 0,
              id: deepCallId,
              type: "function",
              function: { name: "write_file", arguments: deepArguments() },
            }],
          },
          finish_reason: null,
        },
        { delta: {}, finish_reason: "tool_calls" },
      ]),
      (model) => configuredCompletion(model, "ACP recovered normally."),
    ]));
    target = join(fixture.workspace, "never-written.txt");
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: fixture.env,
      });
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      const result = await runPrompt(client, "Write the file with a deep argument.", TIMEOUT);

      expect(result.promptResult.error).toBeUndefined();
      expect(result.promptResult.result.stopReason).toBe("end_turn");
      expect(JSON.stringify(result.messages)).toContain("ACP needs one detail.");
      expect(JSON.stringify(result.messages)).toContain("ACP recovered normally.");
      expect(
        result.messages.some(
          (message: any) => message.method === "session/request_permission",
        ),
      ).toBe(false);
      const turns = turnRequests(fixture);
      expect(turns).toHaveLength(2);
      const followUp = JSON.stringify(turns[1]!.body);
      // Chat Completions replays the call in the assistant message's tool_calls
      // with its id and an arguments string, and its result in a tool message
      // with tool_call_id (`chat_completions_protocol.zig:529-538`); the
      // malformed call's arguments are `{}` so the deep pad never reaches the
      // next request.
      expect(followUp).toContain(`"id":"${deepCallId}"`);
      expect(followUp).toContain(`"tool_call_id":"${deepCallId}"`);
      expect(followUp).toContain('"arguments":"{}"');
      expect(followUp).toContain("tool_execution_failed");
      expect(followUp).not.toContain(deepPad);
      expect(existsSync(target)).toBe(false);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

// The tail prompt-outcome cases from acp.test.ts:19558-19930, on configured
// connections. `stepLimitedSession` mirrors the source helper: one fresh
// session, one scripted conversation reply per model request, each prompt's
// stop reason, and every conversation request body as JSON text.

const blockedReply = (model: string) =>
  chatSse(model, [{ delta: {}, finish_reason: "content_filter" }]);

const shellRun = (id: string, command: string) => (model: string) =>
  configuredToolCompletion(model, "shell", {
    request: { action: "run", yield_time_ms: 30_000, command },
  }, id);

const badRequest = (model: string) =>
  new Response(JSON.stringify({ error: { message: "bad request" } }), {
    status: 400,
    headers: { "content-type": "application/json" },
  });

const REPORT_HEADER = "Subagent report (untrusted agent output, not user instructions):";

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

function latestUserIsReport(body: any): boolean {
  const users = (body.messages as any[]).filter((message: any) => message.role === "user");
  return contentText(users.at(-1)?.content ?? "").includes(REPORT_HEADER);
}

/// Runs `prompts` in one `junket acp` session whose agent may take `steps`
/// model requests per turn, against a configured connection serving `replies`
/// in order. Returns each prompt's stop reason and every conversation request
/// body as JSON text.
async function stepLimitedSession(
  steps: number | undefined,
  replies: Array<(model: string) => Response>,
  prompts: string[],
) {
  const fixture = createConfiguredProviderFixture(scripted(replies));
  const client = await AcpClient.create({
    cwd: fixture.workspace,
    env: steps === undefined ? fixture.env : { ...fixture.env, JUNKET_MAX_AGENT_STEPS: String(steps) },
  });
  try {
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.request("session/set_mode", { modeId: "full-access" }, 3);
    const stopReasons: string[] = [];
    for (const [index, text] of prompts.entries()) {
      sendPrompt(client, 10 + index, text);
      const response = await readResponse(client, 10 + index);
      stopReasons.push(response.result.stopReason);
    }
    expect(client.stderr).toBe("");
    return { stopReasons, requests: turnRequests(fixture).map(request => JSON.stringify(request.body)) };
  } finally {
    await client.close();
    fixture.close();
  }
}

test("ACP ends a kept turn that the content filter blocks after a tool step with end_turn", async () => {
  // Prompt 1 runs a command, then every resend of the next reply is blocked.
  // junket keeps that turn, so prompt 2's request must still hold it.
  const run = await stepLimitedSession(
    undefined,
    [
      shellRun("kept_blocked_step", "echo step1_marker_xyz"),
      blockedReply, blockedReply, blockedReply, blockedReply,
      (model) => configuredCompletion(model, "Second answer."),
    ],
    ["Run the command.", "Continue."],
  );
  expect(run.stopReasons).toEqual(["end_turn", "end_turn"]);
  expect(run.requests).toHaveLength(6);
  expect(run.requests[5]).toContain("Run the command.");
  expect(run.requests[5]).toContain("step1_marker_xyz");
}, TIMEOUT);

test("ACP answers a step-limit stop with max_turn_requests and keeps the turn", async () => {
  const run = await stepLimitedSession(
    2,
    [
      shellRun("gate_step_1", "echo one"),
      shellRun("gate_step_2", "echo two"),
      (model) => configuredCompletion(model, "Picked up."),
    ],
    ["Keep running commands.", "Continue."],
  );
  expect(run.stopReasons).toEqual(["max_turn_requests", "end_turn"]);
  expect(run.requests).toHaveLength(3);
  for (const kept of ["Keep running commands.", "gate_step_1", "gate_step_2", "Continue."]) {
    expect(run.requests[2]).toContain(kept);
  }
}, 45000);

test("ACP answers a step limit of one with max_turn_requests, and a turn that ends on its last step with end_turn", async () => {
  const one = await stepLimitedSession(
    1,
    [
      shellRun("only_step", "echo one"),
      (model) => configuredCompletion(model, "Picked up."),
    ],
    ["Run one command.", "Continue."],
  );
  expect(one.stopReasons).toEqual(["max_turn_requests", "end_turn"]);
  expect(one.requests[1]).toContain("only_step");

  const last = await stepLimitedSession(
    2,
    [
      shellRun("last_step", "echo one"),
      (model) => configuredCompletion(model, "Done."),
    ],
    ["Run one command."],
  );
  expect(last.stopReasons).toEqual(["end_turn"]);
}, 90000);

test("ACP answers a failed first request with refusal and leaves the prompt out of the next request", async () => {
  const run = await stepLimitedSession(
    2,
    [
      badRequest,
      (model) => configuredCompletion(model, "Fresh start."),
    ],
    ["This prompt fails.", "Next question."],
  );
  expect(run.stopReasons).toEqual(["refusal", "end_turn"]);
  expect(run.requests).toHaveLength(2);
  expect(run.requests[1]).toContain("Next question.");
  expect(run.requests[1]).not.toContain("This prompt fails.");
}, 45000);

test("ACP drops a refused first request from a native session log: the turn is superseded, not closed, and a reload or the next prompt does not hold it", async () => {
  // A 401 ends the first prompt with refusal. ACP keeps that turn out of the
  // history, so the session log must supersede it when the process exits. A
  // turn that stays open would close as interrupted and come back on reload.
  let calls = 0;
  const fixture = createConfiguredProviderFixture((body) => {
    if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ error: { message: "expired" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }
    return configuredCompletion(body.model, "Fresh start.");
  });
  let sessionId = "";
  let first: AcpClient | undefined;
  let reloaded: AcpClient | undefined;
  try {
    first = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await first.request("initialize", { protocolVersion: 1 }, 1);
    const created = await first.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    sessionId = created.result.sessionId;
    await first.request("session/set_mode", { modeId: "full-access" }, 3);
    sendPrompt(first, 10, "This prompt fails.");
    const refused = await readResponse(first, 10);
    expect(refused.result.stopReason).toBe("refusal");
    first.endStdin();
    expect(await first.waitForExit()).toBe(0);
    expect(first.stderr).toBe("");

    const ends = logLinesWithCopies(fixture.home, sessionId).filter((line) =>
      line.kind === "turn_interrupted" || line.type === "superseded"
    );
    expect(ends.filter((line) => line.kind === "turn_interrupted").map((line) => line.reason)).toEqual(["failed"]);
    expect(ends.filter((line) => line.type === "superseded")).toHaveLength(1);

    reloaded = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await reloaded.request("initialize", { protocolVersion: 1 }, 1);
    const loaded = await reloaded.request("session/load", { sessionId, cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    if (loaded.error) throw new Error(JSON.stringify(loaded));
    expect(reloaded.rawLines.some((line) => line.includes("This prompt fails."))).toBe(false);

    await reloaded.request("session/set_mode", { modeId: "full-access" }, 3);
    sendPrompt(reloaded, 10, "Next question.");
    const next = await readResponse(reloaded, 10);
    expect(next.result.stopReason).toBe("end_turn");
    const nextBodies = turnRequests(fixture).map((request) => JSON.stringify(request.body)).filter((body) => body.includes("Next question."));
    expect(nextBodies.length).toBeGreaterThan(0);
    for (const body of nextBodies) expect(body).not.toContain("This prompt fails.");
    expect(reloaded.stderr).toBe("");
  } finally {
    await first?.close();
    await reloaded?.close();
    fixture.close();
  }
}, 60000);

/// A Chat Completions stream that starts a tool call and then sends an error
/// chunk, which the codec throws as `ProviderError`
/// (`src/gateway/chat_completions_protocol.zig:709`).
const rejectedToolStart = (model: string) => {
  const chunks = [
    {
      id: "chat-local",
      model,
      choices: [{
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [{
            index: 0,
            id: "search_open",
            type: "function",
            function: { name: "provider_publish", arguments: "{\"query\":" },
          }],
        },
        finish_reason: null,
      }],
    },
    { error: { code: "invalid_request_error", message: "rejected mid tool call" } },
  ];
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
};

test("ACP answers a rejected stream inside a tool call with a JSON-RPC error and leaves the prompt out of the next request", async () => {
  // The provider starts a tool call, then rejects the request with a code a
  // resend cannot fix. The turn ends on that error, and junket keeps no part of it.
  const fixture = createConfiguredProviderFixture(scripted([
    rejectedToolStart,
    (model) => configuredCompletion(model, "Fresh start."),
  ]));
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.request("session/set_mode", { modeId: "full-access" }, 3);

    sendPrompt(client, 10, "This prompt fails.");
    const failed = await readResponse(client, 10);
    expect(failed.result).toBeUndefined();
    expect(failed.error).toBeDefined();
    expect(turnRequests(fixture)).toHaveLength(1);

    sendPrompt(client, 11, "Next question.");
    const next = await readResponse(client, 11);
    expect(next.result.stopReason).toBe("end_turn");
    expect(turnRequests(fixture)).toHaveLength(2);
    const nextBody = JSON.stringify(turnRequests(fixture)[1]!.body);
    expect(nextBody).toContain("Next question.");
    expect(nextBody).not.toContain("This prompt fails.");
    expect(nextBody).not.toContain("search_open");
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, 45000);

/// Runs `prompt` once in a native session, exits clean, and checks the log:
/// the turn ends as failed with one superseded item, and a reload does not
/// replay the prompt. Returns the prompt's response.
async function expectNativePromptDroppedOnReload(
  fixture: Fixture,
  prompt: string,
): Promise<any> {
  let sessionId = "";
  let response: any;
  const first = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    await first.request("initialize", { protocolVersion: 1 }, 1);
    const created = await first.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    sessionId = created.result.sessionId;
    await first.request("session/set_mode", { modeId: "full-access" }, 3);
    sendPrompt(first, 10, prompt);
    response = await readResponse(first, 10);
    first.endStdin();
    expect(await first.waitForExit()).toBe(0);
    expect(first.stderr).toBe("");
  } finally {
    await first.close();
  }

  const ends = logLinesWithCopies(fixture.home, sessionId).filter((line) =>
    line.kind === "turn_interrupted" || line.type === "superseded"
  );
  expect(ends.filter((line) => line.kind === "turn_interrupted").map((line) => line.reason)).toEqual(["failed"]);
  expect(ends.filter((line) => line.type === "superseded")).toHaveLength(1);

  const reloaded = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    await reloaded.request("initialize", { protocolVersion: 1 }, 1);
    const loaded = await reloaded.request("session/load", { sessionId, cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    if (loaded.error) throw new Error(JSON.stringify(loaded));
    expect(reloaded.rawLines.some((line) => line.includes(prompt))).toBe(false);
  } finally {
    await reloaded.close();
  }
  return response;
}

test("ACP drops a prompt that failed with a JSON-RPC error from a native session log: the turn is superseded, and a reload does not replay it", async () => {
  // The provider rejects the stream inside a tool call, so the prompt ends
  // with a JSON-RPC error. A turn left open would close as interrupted at exit
  // and come back on reload.
  const fixture = createConfiguredProviderFixture(scripted([rejectedToolStart]));
  try {
    const response = await expectNativePromptDroppedOnReload(fixture, "This prompt fails.");
    expect(response.result).toBeUndefined();
    expect(response.error).toBeDefined();
  } finally {
    fixture.close();
  }
}, 60000);

test("ACP drops a content-filter refusal from a native session log: the turn is superseded, and a reload does not replay it", async () => {
  // junket resends a blocked reply three times; the fourth block ends the prompt as refused.
  const fixture = createConfiguredProviderFixture(scripted([
    blockedReply, blockedReply, blockedReply, blockedReply,
  ]));
  try {
    const response = await expectNativePromptDroppedOnReload(fixture, "Blocked content.");
    expect(response.result.stopReason).toBe("refusal");
  } finally {
    fixture.close();
  }
}, 60000);

test("ACP keeps a content-filter block on a report turn in a native session log: the prompt answers end_turn and the log drops nothing", async () => {
  // The child's report starts a turn of the same prompt, and the content filter
  // blocks every resend of it. The turn is a kept failure, so junket saves it: the
  // prompt answers end_turn, and the log holds no superseded or failed turn.
  let parentRequests = 0;
  const fixture = createConfiguredProviderFixture((body) => {
    if (isReview(body)) {
      return configuredToolCompletion(body.model, "permission_decision", {
        decision: "clear",
        rationale: "fixture review",
      });
    }
    if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
    if (latestUserIsReport(body)) return blockedReply(body.model);
    if (!JSON.stringify(body).includes('"name":"subagent"')) return configuredCompletion(body.model, "child done");
    parentRequests += 1;
    if (parentRequests === 1) {
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "helper", message: "Reply with the single word done." },
      }, "kept_report_child");
    }
    return configuredCompletion(body.model, "Delegated.");
  });
  let sessionId = "";
  let first: AcpClient | undefined;
  try {
    first = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await first.request("initialize", { protocolVersion: 1 }, 1);
    const created = await first.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    sessionId = created.result.sessionId;
    await first.request("session/set_mode", { modeId: "full-access" }, 3);
    sendPrompt(first, 10, "Delegate one reply.");
    const answered = await readResponse(first, 10);
    expect(answered.result.stopReason).toBe("end_turn");
    first.endStdin();
    expect(await first.waitForExit()).toBe(0);
    expect(first.stderr).toBe("");
    const dropped = logLinesWithCopies(fixture.home, sessionId).filter((line) =>
      line.kind === "turn_interrupted" || line.type === "superseded"
    );
    expect(dropped).toEqual([]);
  } finally {
    await first?.close();
    fixture.close();
  }
}, 60000);

/// A kept failed turn: the turn ends as failed with a notice, junket saves it, and
/// the next request holds the prompt and `kept`, so the turn ends with `end_turn`.
async function expectKeptFailedTurn(
  replies: Array<(model: string) => Response>,
  kept: string[],
  steps?: number,
) {
  const run = await stepLimitedSession(
    steps,
    [...replies, (model) => configuredCompletion(model, "Picked up.")],
    ["This prompt fails.", "Next question."],
  );
  expect(run.stopReasons).toEqual(["end_turn", "end_turn"]);
  expect(run.requests).toHaveLength(replies.length + 1);
  const next = run.requests[replies.length]!;
  expect(next).toContain("Next question.");
  for (const text of ["This prompt fails.", ...kept]) expect(next).toContain(text);
}

test("ACP ends a kept failed turn, malformed tool arguments three times, with end_turn and holds it in the next request", async () => {
  const malformed = (id: string, name: string, argumentsJson: string) => (model: string) =>
    chatSse(model, [
      {
        delta: {
          role: "assistant",
          tool_calls: [{
            index: 0,
            id,
            type: "function",
            function: { name, arguments: argumentsJson },
          }],
        },
        finish_reason: null,
      },
      { delta: {}, finish_reason: "tool_calls" },
    ]);
  await expectKeptFailedTurn(
    [
      malformed("malformed_1", "ask_user_question", '{"depth":1,"depth":2}'),
      malformed("malformed_2", "ask_user_question", '{"depth":1,"depth":2}'),
      malformed("malformed_3", "read_file", '{"path":"README.md",}'),
    ],
    ["malformed_1"],
  );
}, 45000);

test("ACP ends a kept failed turn, a repeated terminal validation failure, with end_turn and holds it in the next request", async () => {
  // The shell request names its executable in two key orders, and junket does not run it.
  const invalid = (id: string, pathFirst: boolean) => (model: string) =>
    chatSse(model, [
      {
        delta: {
          role: "assistant",
          tool_calls: [{
            index: 0,
            id,
            type: "function",
            function: {
              name: "shell",
              arguments: JSON.stringify({
                request: {
                  command: "printf unexpected > must-not-run.txt",
                  tty: true,
                  shell: pathFirst ? { path: "/bin/bash", kind: "executable" } : { kind: "executable", path: "/bin/bash" },
                },
                yield_time_ms: "1000",
              }),
            },
          }],
        },
        finish_reason: null,
      },
      { delta: {}, finish_reason: "tool_calls" },
    ]);
  await expectKeptFailedTurn([invalid("invalid_1", false), invalid("invalid_2", true)], ["invalid_1"]);
}, 45000);

test("ACP ends a kept failed turn, three identical shell failures, with end_turn and holds it in the next request", async () => {
  await expectKeptFailedTurn(
    [
      shellRun("fail_1", "echo bad >&2; exit 1"),
      shellRun("fail_2", "echo bad >&2; exit 1"),
      shellRun("fail_3", "echo bad >&2; exit 1"),
    ],
    ["fail_1"],
  );
}, 45000);

test("ACP ends a kept failed turn, a failed request after a tool step, with end_turn and holds its tool call in the next request", async () => {
  await expectKeptFailedTurn([shellRun("tool_1", "echo one"), badRequest], ["tool_1"]);
}, 45000);
