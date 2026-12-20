// e2e-matrix
// ACP prompt failures on configured connections: a non-retryable provider
// failure keeps -32603 and leaves the server usable, a content filter that
// blocks every resend ends the prompt as refused, three length-cut replies with
// tool calls stop with max_tokens without running them, silent tools then three
// empty length replies stop with max_tokens without a summary, and a tool call
// nested past the stringify limit fails as invalid JSON does. `acp.test.ts`
// drove these on the retired gateway route; every claim is about the prompt's
// outcome, not the model's route (D-20). A Chat Completions stream throws on an
// error chunk (`src/gateway/chat_completions_protocol.zig:709`), on a
// content_filter finish (`src/gateway/chat_completions_protocol.zig:980`), and on
// tool arguments past 64 levels (`src/gateway/chat_completions_protocol.zig:996`),
// so the failure, filter and deep-arguments cases use an openai-responses
// connection instead: its error event finishes provider_error
// (`src/gateway/responses_protocol.zig:1101-1105`) with non_retryable for a code
// other than server_error or rate_limit_exceeded
// (`src/gateway/responses_protocol.zig:1197-1212`), its incomplete content_filter
// reason maps to the content_filter finish (`src/gateway/responses_protocol.zig:2649-2656`),
// and its event depth check skips brackets inside a JSON string
// (`src/gateway/responses_protocol.zig:935`, `src/core/shared/json_depth.zig:29-33`)
// so the tool loop classifies arguments past the stringify limit as malformed
// (`src/core/shared/types.zig:1058-1059`). The length cases stay on
// openai-chat-completions, whose output limit is `max_tokens` when
// output_limit_field is unset (`src/core/config/configured_provider.zig:127-128`,
// `src/gateway/chat_completions.zig:99`).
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

function responsesSerializedToolCall(
  model: string,
  name: string,
  argumentsJson: string,
  callId: string,
  commentary?: string,
) {
  const items = commentary === undefined ? [] : [responsesTextItem(commentary, 0)];
  items.push(responsesFunctionCallItem(name, argumentsJson, callId, items.length));
  return responsesReply(model, items);
}

function responsesIncomplete(model: string, reason: string) {
  return responsesSse([
    {
      type: "response.created",
      response: { id: "resp-local", object: "response", status: "in_progress", model, output: [] },
    },
    {
      type: "response.incomplete",
      response: {
        id: "resp-local",
        object: "response",
        status: "incomplete",
        incomplete_details: { reason },
        model,
        output: [],
      },
    },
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
    // A Chat Completions content_filter finish throws ContentFiltered
    // (chat_completions_protocol.zig:980), so the resend loop and refusal path
    // (orchestrator.zig:12413-12414,12432-12434; acp/prompt.zig:247-249) need a
    // protocol that reports it as a finish: Responses maps incomplete reason
    // content_filter to it (responses_protocol.zig:2649-2656).
    const replies = Array.from({ length: 4 }, () => (model: string) =>
      responsesIncomplete(model, "content_filter"));
    const fixture = createConfiguredProviderFixture(undefined, {
      "/v1/responses": scripted(replies),
    });
    fixture.settings.providers.local.protocol = "openai-responses";
    fixture.save();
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
    const fixture = createConfiguredProviderFixture(undefined, {
      "/v1/responses": scripted([
        (model) => responsesSerializedToolCall(
          model,
          "write_file",
          deepArguments(),
          deepCallId,
          "ACP needs one detail.",
        ),
        (model) => responsesCompletion(model, "ACP recovered normally."),
      ]),
    });
    target = join(fixture.workspace, "never-written.txt");
    fixture.settings.providers.local.protocol = "openai-responses";
    fixture.save();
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
      // Responses sends the call as a function_call item with call_id and an
      // arguments string, and its result as function_call_output
      // (responses_protocol.zig:151-164); the malformed call's arguments are
      // `{}` so the deep pad never reaches the next request.
      expect(followUp).toContain(`"call_id":"${deepCallId}"`);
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
