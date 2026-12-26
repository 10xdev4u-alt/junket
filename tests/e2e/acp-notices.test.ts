// e2e-matrix
// Where notices go on a configured connection: context notices (an editor that
// advertises ACP v1 session notices reads them as `notice` updates, and one
// that does not reads them as agent text, as before), startup warnings
// (a refused JUNKET_GATEWAY_BASE_URL and an ignored socks5 HTTPS_PROXY are
// named once on the first session when the client takes notices, and never to
// a client that does not), and response-language streaming (a Hangul reply to
// a mixed-script request stays, a drifted Han reply is hidden until its retry,
// an English reply streams its first chunk across byte 4096 before finishing,
// a turn-ending language failure reaches the editor as one agent message
// and not a notice, and three length-cut tool-call replies end `max_tokens`
// with two info notes and a warning, keeping the saved reply as an agent
// message). `acp.test.ts` drove these on the retired gateway route; every
// claim is about junket's own notices and response-language handling, so none
// depends on the model's route (D-20). The configured provider declares
// `max_output_tokens` up front (`src/core/config/configured_provider.zig:124`),
// so the length-cut case sets the fixture's limit to 32000 and every note
// names it; the gateway case's first count-less note is unreachable. Two
// turn-ending failure cases (`acp.test.ts:6941-7130`) run on an
// openai-responses connection, whose error event finishes `provider_error`
// (`src/gateway/responses_protocol.zig:1101-1105`) and whose completed turns
// carry text for the language guard: a provider error reaches a notices editor
// as one agent message, not a notice, and a plain editor gets a provider error
// and a language failure as one agent message each. The preview-cancellation
// case (`acp.test.ts:2989`) retries a partial stream through the connection's
// `timeouts.stall_ms` bound: a configured stream that closes before finish is
// `IncompleteStream` without a resend (`src/gateway/client.zig:53-67`), while a
// stalled stream is a retryable transport failure
// (`src/core/agent/stream_provider.zig:136-147`, `configured_transport.zig:258-285`).
// It synchronizes on the second request rather than the gateway client's
// `event type=text-delta` trace (`src/gateway/client.zig:9694`), which the
// configured transport does not emit.
import { expect, test } from "bun:test";
import { AcpClient, runPrompt, waitForCondition } from "./fixtures/acp-client";
import { createConfiguredProviderFixture, completion as configuredCompletion, toolCompletion as configuredToolCompletion } from "./fixtures/chat-completions";
import { startModernMcpHttpFixture } from "./fixtures/mcp-modern-http";

const TIMEOUT = 30_000;

// A short description limit and no room for the tool's schema, so the search
// can only show the tool's description cut short, which is what junket reports.
const CONTEXT_LIMIT_ARGS = ["--context-limit", "mcp_description_bytes=8", "--context-limit", "mcp_selected_schema_bytes=8"];

function searchThenAnswer() {
  let searched = false;
  return (body: any) => {
    // A title request carries the prompt alone; a review rides as a
    // `permission_decision` call. Neither takes the toolbox search.
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    if (body.tools?.some((tool: any) => tool.function?.name === "permission_decision")) {
      return configuredToolCompletion(body.model, "permission_decision", { decision: "clear", rationale: "fixture review" });
    }
    if (!searched) {
      searched = true;
      return configuredToolCompletion(body.model, "toolbox", { search: "echo", server: "fixture" }, "search_notice");
    }
    return configuredCompletion(body.model, "ACP notices complete");
  };
}

test("context notices go to an editor that shows notices as ACP v1 Session Notices", async () => {
  const httpFixture = startModernMcpHttpFixture("json");
  const fixture = createConfiguredProviderFixture(searchThenAnswer());
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env, args: [...CONTEXT_LIMIT_ARGS, "acp"] });
  try {
    const initialized = await client.request("initialize", { protocolVersion: 1, clientCapabilities: { session: { notices: {} } } }, 1) as any;
    expect(initialized.error).toBeUndefined();
    const created = await client.request(
      "session/new",
      {
        cwd: fixture.workspace,
        mcpServers: [{ type: "http", name: "fixture", url: httpFixture.url, headers: [], _meta: { fx: { alwaysLoaded: false } } }],
      },
      2,
    ) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const prompt = await runPrompt(client, "Find the echo tool.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    const updates = prompt.messages.map((message: any) => message.params?.update).filter(Boolean);
    const notices = updates.filter((update: any) => update.sessionUpdate === "notice");
    expect(notices.length).toBeGreaterThan(0);
    expect(notices[0].severity).toBe("info");
    expect(notices[0].title).toStartWith("MCP description for");
    const texts = updates.filter((update: any) => update.sessionUpdate === "agent_message_chunk").map((update: any) => update.content?.text ?? "");
    expect(texts.join("")).not.toContain("[context]");
    expect(client.stderr).toBe("");
  } finally { await client.close(); fixture.close(); httpFixture.stop(); }
}, TIMEOUT);

test("an editor that sets session.notices to false gets context notices as agent messages", async () => {
  // ACP v1 advertises notices only with an object, `{}`.
  const httpFixture = startModernMcpHttpFixture("json");
  const fixture = createConfiguredProviderFixture(searchThenAnswer());
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env, args: [...CONTEXT_LIMIT_ARGS, "acp"] });
  try {
    const init = await client.request("initialize", { protocolVersion: 1, clientCapabilities: { session: { notices: false } } }, 1) as any;
    expect(init.error).toBeUndefined();
    const created = await client.request(
      "session/new",
      {
        cwd: fixture.workspace,
        mcpServers: [{ type: "http", name: "fixture", url: httpFixture.url, headers: [], _meta: { fx: { alwaysLoaded: false } } }],
      },
      2,
    ) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const prompt = await runPrompt(client, "Find the echo tool.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    const updates = prompt.messages.map((message: any) => message.params?.update).filter(Boolean);
    expect(updates.filter((update: any) => update.sessionUpdate === "notice")).toEqual([]);
    const texts = updates.filter((update: any) => update.sessionUpdate === "agent_message_chunk").map((update: any) => update.content?.text ?? "");
    expect(texts.join("")).toContain("[context] MCP description for");
    expect(client.stderr).toBe("");
  } finally { await client.close(); fixture.close(); httpFixture.stop(); }
}, TIMEOUT);

/// A refused JUNKET_GATEWAY_BASE_URL and startup notes are named once per
/// process: a warning notice on the first session, none on the next.
async function acpGatewayWarningLines(
  fixture: ReturnType<typeof createConfiguredProviderFixture>,
  env: Record<string, string | undefined>,
  options: { notices?: boolean; loadFirst?: string } = {},
): Promise<string[]> {
  const client = await AcpClient.create({ cwd: fixture.workspace, env: { ...fixture.env, ...env }, args: ["acp"] });
  try {
    const clientCapabilities = options.notices === false ? {} : { session: { notices: {} } };
    await client.request("initialize", { protocolVersion: 1, clientCapabilities }, 1);
    if (options.loadFirst !== undefined) {
      const loaded = (await client.request(
        "session/load",
        { sessionId: options.loadFirst, cwd: fixture.workspace, mcpServers: [] },
        2,
      )) as any;
      expect(loaded.error).toBeUndefined();
    }
    for (const id of [3, 4]) {
      const created = (await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, id)) as any;
      expect(created.error).toBeUndefined();
    }
    return client.rawLines.filter((line) => line.includes("JUNKET_GATEWAY_BASE_URL="));
  } finally {
    await client.close();
  }
}

test("ACP sends the refused JUNKET_GATEWAY_BASE_URL warning once, as a warning notice on the first session", async () => {
  const fixture = createConfiguredProviderFixture();
  try {
    const lines = await acpGatewayWarningLines(fixture, {
      JUNKET_GATEWAY_BASE_URL: "https://example.com/v1",
    });
    expect(lines).toHaveLength(1);
    const update = JSON.parse(lines[0]!).params.update;
    expect(update.sessionUpdate).toBe("notice");
    expect(update.severity).toBe("warning");
    expect(update.title).toBe(
      // The production warning tail is src/core/shared/gateway_base_url.zig:218
      // (as tests/e2e/ask-presentation.test.ts:322 and cli.test.ts:2001 assert);
      // the source acp.test.ts string with "junket uses the default gateway;"
      // is stale and never ran because that file is out of the matrix.
      "JUNKET_GATEWAY_BASE_URL=https://example.com/v1 is ignored: it is not an http:// address. This variable takes only a loopback http:// address with a port, such as http://127.0.0.1:8080.",
    );
  } finally {
    fixture.close();
  }
}, 60_000);

test("ACP sends no gateway warning to a client that does not take session notices", async () => {
  const fixture = createConfiguredProviderFixture();
  try {
    const lines = await acpGatewayWarningLines(
      fixture,
      { JUNKET_GATEWAY_BASE_URL: "https://example.com/v1" },
      { notices: false },
    );
    expect(lines).toEqual([]);
  } finally {
    fixture.close();
  }
}, 60_000);

test("ACP sends the refused JUNKET_GATEWAY_BASE_URL warning once when the first session is a session/load", async () => {
  const fixture = createConfiguredProviderFixture((body) => {
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    return configuredCompletion(body.model, "SAVED_FOR_LOAD");
  });
  let saver: AcpClient | undefined;
  try {
    // A chat saved by an earlier process with no refused value.
    saver = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env, args: ["acp"] });
    await saver.request("initialize", { protocolVersion: 1 }, 1);
    const saved = (await saver.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2)) as any;
    const sessionId = saved.result.sessionId as string;
    expect((await runPrompt(saver, "Save this chat.", TIMEOUT)).promptResult.result.stopReason).toBe("end_turn");
    await saver.close();
    saver = undefined;

    const lines = await acpGatewayWarningLines(
      fixture,
      { JUNKET_GATEWAY_BASE_URL: "https://example.com/v1" },
      { loadFirst: sessionId },
    );
    expect(lines).toHaveLength(1);
    const update = JSON.parse(lines[0]!).params.update;
    expect(update.sessionUpdate).toBe("notice");
    expect(update.severity).toBe("warning");
    expect(JSON.parse(lines[0]!).params.sessionId).toBe(sessionId);
  } finally {
    await saver?.close();
    fixture.close();
  }
}, 60_000);

test("ACP shows no gateway warning for a loopback JUNKET_GATEWAY_BASE_URL", async () => {
  const fixture = createConfiguredProviderFixture();
  try {
    // The configured fixture's env already names its loopback fake server.
    const lines = await acpGatewayWarningLines(fixture, {});
    expect(lines).toEqual([]);
  } finally {
    fixture.close();
  }
}, 60_000);

/// Startup notes go to the first session only. This starts two sessions and
/// returns each notice with the session it came on.
async function acpStartupNotices(
  fixture: ReturnType<typeof createConfiguredProviderFixture>,
  env: Record<string, string | undefined>,
): Promise<{ sessionIds: string[]; notices: { sessionId: string; severity: string; title: string }[] }> {
  const client = await AcpClient.create({ cwd: fixture.workspace, env: { ...fixture.env, ...env }, args: ["acp"] });
  try {
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: { session: { notices: {} } } }, 1);
    const sessionIds: string[] = [];
    for (const id of [2, 3]) {
      const created = (await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, id)) as any;
      expect(created.error).toBeUndefined();
      sessionIds.push(created.result.sessionId);
    }
    const notices = client.rawLines.flatMap((line) => {
      const message = JSON.parse(line);
      const update = message.params?.update;
      if (update?.sessionUpdate !== "notice") return [];
      return [{ sessionId: message.params.sessionId, severity: update.severity, title: update.title }];
    });
    return { sessionIds, notices };
  } finally {
    await client.close();
  }
}

// The proxy note is the text net_proxy.ignoredProxyNote returns for an
// HTTPS_PROXY that names a socks5 proxy.
const IGNORED_PROXY_NOTE =
  "HTTPS_PROXY names a socks5 proxy, which junket does not support, so junket connects directly. Use an http:// proxy URL.";
const IGNORED_PROXY_ENV = {
  HTTPS_PROXY: "socks5://127.0.0.1:1080",
  https_proxy: undefined,
  HTTP_PROXY: undefined,
  http_proxy: undefined,
  ALL_PROXY: undefined,
  all_proxy: undefined,
};

test("ACP sends an ignored proxy note once, as a warning notice on the first session", async () => {
  const fixture = createConfiguredProviderFixture();
  try {
    const { sessionIds, notices } = await acpStartupNotices(fixture, IGNORED_PROXY_ENV);
    expect(notices).toEqual([{ sessionId: sessionIds[0], severity: "warning", title: IGNORED_PROXY_NOTE }]);
  } finally {
    fixture.close();
  }
}, 60_000);

test("ACP sends the ignored proxy note and the refused JUNKET_GATEWAY_BASE_URL warning in order, once each", async () => {
  const fixture = createConfiguredProviderFixture();
  try {
    const { sessionIds, notices } = await acpStartupNotices(fixture, {
      ...IGNORED_PROXY_ENV,
      JUNKET_GATEWAY_BASE_URL: "https://example.com/v1",
    });
    expect(notices).toEqual([
      { sessionId: sessionIds[0], severity: "warning", title: IGNORED_PROXY_NOTE },
      {
        sessionId: sessionIds[0],
        severity: "warning",
        title: "JUNKET_GATEWAY_BASE_URL=https://example.com/v1 is ignored: it is not an http:// address. This variable takes only a loopback http:// address with a port, such as http://127.0.0.1:8080.",
      },
    ]);
  } finally {
    fixture.close();
  }
}, 60_000);

// Response-language and streaming cases from acp.test.ts:6966-7130.

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

/// One scripted reply per conversation turn; the title carries the prompt
/// alone and is answered without taking a step, and an auto-mode review is
/// answered clear.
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

function turnRequests(fixture: ReturnType<typeof createConfiguredProviderFixture>) {
  return fixture.requests.filter(entry =>
    (entry.body?.messages?.length ?? 0) > 1 && !isReview(entry.body));
}

/// A Chat Completions stream with the given text pieces, no usage trailer.
function sseText(model: string, parts: string[]): Response {
  const chunks = [
    ...parts.map((part) => ({
      id: "chat-local",
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: part }, finish_reason: null }],
    })),
    { id: "chat-local", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ];
  return new Response(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

async function startNoticeSession(client: AcpClient, notices = true) {
  const init = await client.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: notices ? { session: { notices: {} } } : {},
  }, 1) as any;
  expect(init.error).toBeUndefined();
  const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
  expect(created.error).toBeUndefined();
  await client.readLine(); // consume the session/update notification
  await client.request("session/set_mode", { modeId: "auto" }, 3);
  return created.result?.sessionId as string;
}

function noticeUpdates(messages: any[]) {
  const updates = messages.map((message) => message.params?.update).filter(Boolean);
  return {
    messages: updates
      .filter((update) => update.sessionUpdate === "agent_message_chunk")
      .map((update) => ({ text: update.content?.text as string, messageId: update.messageId as string })),
    notices: updates
      .filter((update) => update.sessionUpdate === "notice")
      .map((update) => ({ severity: update.severity, title: update.title })),
  };
}

async function noticeTurn(client: AcpClient, text: string) {
  const { promptResult, messages } = await runPrompt(client, text, TIMEOUT);
  expect(promptResult.error).toBeUndefined();
  return { stopReason: promptResult.result.stopReason as string, ...noticeUpdates(messages) };
}

async function noticeFailedTurn(client: AcpClient, text: string) {
  const { promptResult, messages } = await runPrompt(client, text, TIMEOUT);
  expect(promptResult.result).toBeUndefined();
  return { error: promptResult.error as { code: number; message: string }, ...noticeUpdates(messages) };
}

test("an ACP turn keeps a Hangul reply when the request has an invalid word before an English clause", async () => {
  const hangul = "잠금 파일이 다시 손상되었습니다. 즉시 확인하겠습니다.";
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => sseText(model, [hangul]),
  ]));
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await startNoticeSession(client);
    const turn = await noticeTurn(client, "Bunu 1and Korece yaz. The lockfile is broken again.");
    expect(turn.stopReason).toBe("end_turn");
    expect(turn.notices).toEqual([]);
    expect(turn.messages.map((message) => message.text).join("")).toBe(hangul);
    expect(turnRequests(fixture)).toHaveLength(1);
    expect(JSON.stringify(turnRequests(fixture)[0]!.body)).not.toContain("The previous candidate used a different language");
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test("a long CJK reply in the history keeps a drifted reply's Han text from the client until its retry", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    // 4500 bytes of Han, so the 4096-byte probe cut falls inside a character.
    (model) => sseText(model, ["中文".repeat(750)]),
    // The English request's first answer: a Latin label, then Han text.
    (model) => sseText(model, ["notes.txt: ", "我会先检查锁文件和依赖清单。接下来我将检查项目中的锁文件及其对应的清单文件。"]),
    (model) => sseText(model, ["The file holds Chinese text."]),
  ]));
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await startNoticeSession(client);
    const long = await noticeTurn(client, "请写一段很长的中文说明。");
    expect(long.stopReason).toBe("end_turn");

    const drifted = await noticeTurn(client, "What does this file say?");
    expect(drifted.stopReason).toBe("end_turn");
    expect(drifted.messages.map((message) => message.text).join("")).toBe("The file holds Chinese text.");
    expect(turnRequests(fixture)).toHaveLength(3);
    expect(JSON.stringify(turnRequests(fixture)[2]!.body)).toContain("The previous candidate used a different language");
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test("an English reply with a character across byte 4096 streams its first chunk before the reply completes", async () => {
  // A 4089-byte code block, then a 3-byte dash that byte 4096 cuts through.
  const firstChunk = "```\n" + "x".repeat(4080) + "\n```\nHello—" + " More English prose arrives early.";
  let firstChunkSeen!: () => void;
  const seen = new Promise<void>((resolve) => (firstChunkSeen = resolve));
  const fixture = createConfiguredProviderFixture((body) => {
    if (isReview(body)) {
      return configuredToolCompletion(body.model, "permission_decision", {
        decision: "clear",
        rationale: "fixture review",
      });
    }
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    const encoder = new TextEncoder();
    const chunk = (content: string | null, finish: string | null) => ({
      id: "chat-local",
      model: body.model,
      choices: [{ index: 0, delta: content === null ? {} : { role: "assistant", content }, finish_reason: finish }],
    });
    return new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk(firstChunk, null))}\n\n`));
        // The rest waits until the client has the first chunk, so a reply held
        // until completion never finishes.
        await seen;
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk(" Final chunk after the first.", null))}\n\n`));
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk(null, "stop"))}\n\n`));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream" } });
  });
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await startNoticeSession(client);
    const promptId = 4242;
    client.send({
      jsonrpc: "2.0",
      id: promptId,
      method: "session/prompt",
      params: { prompt: [{ type: "text", text: "The lockfile is broken again." }] },
    });
    const chunks: string[] = [];
    let promptResult: any = null;
    const deadline = Date.now() + TIMEOUT;
    while (promptResult === null && Date.now() < deadline) {
      const message = await client.readLine(Math.min(10_000, Math.max(1_000, deadline - Date.now()))) as any;
      if (message.id === promptId) {
        promptResult = message;
      } else if (message.method === "session/update" && message.params?.update?.sessionUpdate === "agent_message_chunk") {
        chunks.push(String(message.params.update.content?.text ?? ""));
        firstChunkSeen();
      }
    }
    expect(promptResult?.result?.stopReason).toBe("end_turn");
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.join("")).toContain("Hello—");
    expect(chunks.join("")).toContain("Final chunk after the first.");
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test("a turn-ending response-language failure reaches an editor that shows notices as an agent message, not a notice", async () => {
  const wrongLanguage = (model: string) => sseText(model, ["我会先检查锁文件和依赖清单。"]);
  const fixture = createConfiguredProviderFixture(scripted([
    wrongLanguage,
    wrongLanguage,
    // The correction works the second time: nothing ends the turn.
    wrongLanguage,
    (model) => sseText(model, ["ACP corrected reply"]),
  ]));
  const LANGUAGE_FAILURE_TEXT = "The model answered in a different language.\n└ Retry, or name the language in your message.";
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await startNoticeSession(client);
    const failed = await noticeFailedTurn(client, "The lockfile is broken again.");
    expect(failed.error).toBeDefined();
    expect(failed.notices).toEqual([]);
    expect(failed.messages.map((message) => message.text)).toEqual([LANGUAGE_FAILURE_TEXT]);
    // One correction request, then the failure.
    expect(turnRequests(fixture)).toHaveLength(2);

    const corrected = await noticeTurn(client, "Check the lockfile once more.");
    expect(corrected.stopReason).toBe("end_turn");
    expect(corrected.notices).toEqual([]);
    expect(corrected.messages.map((message) => message.text).join("")).toBe("ACP corrected reply");
    expect(turnRequests(fixture)).toHaveLength(4);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

/// A Chat Completions stream that announces a tool call and then stops at
/// the length limit, as the gateway route's length-cut events did.
function lengthCutToolCall(model: string, n: number): Response {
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
            id: `cut_${n}`,
            type: "function",
            function: { name: "glob_files", arguments: JSON.stringify({ pattern: "*" }) },
          }],
        },
        finish_reason: null,
      }],
    },
    { id: "chat-local", model, choices: [{ index: 0, delta: {}, finish_reason: "length" }] },
  ];
  return new Response(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

test("an editor that shows notices gets the third output limit cut in a row as a warning notice and the saved reply as an agent message", async () => {
  // The third cut ends the turn. The warning sits beside ACP v1's
  // max_tokens stop reason, and the reply junket saves stays in the
  // conversation (`tests/tla/acp/AcpNotices.tla` ConversationStaysMessages).
  const fixture = createConfiguredProviderFixture(scripted([1, 2, 3].map((n) => (model: string) => lengthCutToolCall(model, n))));
  (fixture.settings.providers.local.model_metadata as Record<string, any>)["local-model"].max_output_tokens = 32_000;
  fixture.save();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await startNoticeSession(client);

    const cut = await noticeTurn(client, "Answer past the output limit three times.");
    expect(cut.stopReason).toBe("max_tokens");
    // Two notes that junket goes on, then the warning.
    expect(cut.notices.map((notice) => notice.severity)).toEqual(["info", "info", "warning"]);
    // The configured provider declares max_output_tokens up front, so both
    // notes name 32000 tokens (the source gateway's count-less first note is
    // unreachable on this route).
    expect(cut.notices[0]!.title).toStartWith("The reply reached the output limit of 32000 tokens before its tool call was complete.");
    expect(cut.notices[1]!.title).toStartWith("The reply reached the output limit of 32000 tokens before its tool call was complete.");
    expect(cut.notices[2]).toEqual({
      severity: "warning",
      title: "The response hit the provider's length limit and may be incomplete.",
    });
    expect(cut.messages.map((message) => message.text).join("").trim()).toBe(
      "The reply reached the output limit of 32000 tokens 3 times in a row before its tool calls were complete, so junket did not run them. Continue with a follow-up prompt if needed.",
    );

    expect(turnRequests(fixture)).toHaveLength(3);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

/// A Responses stream sent as given, with a sequence number on each event.
function responsesSse(events: Array<Record<string, unknown>>) {
  const body = events
    .map((event, index) =>
      `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: index })}\n\n`
    )
    .join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function responsesError(code: string, message: string) {
  return responsesSse([{ type: "error", code, message }]);
}

function responsesText(model: string, text: string) {
  const id = "msg-local";
  const part = { type: "output_text", text, annotations: [] };
  const item = { id, type: "message", role: "assistant", status: "completed", content: [part] };
  const at = { item_id: id, output_index: 0, content_index: 0 };
  return responsesSse([
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.content_part.added", ...at, part: { ...part, text: "" } },
    { type: "response.output_text.delta", ...at, delta: text },
    { type: "response.output_text.done", ...at, text },
    { type: "response.content_part.done", ...at, part },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp-local", object: "response", status: "completed", model, output: [item] } },
  ]);
}

test("a turn-ending provider error reaches an editor that shows notices as an agent message, not a notice", async () => {
  const fixture = createConfiguredProviderFixture(undefined, {
    "/v1/responses": () => responsesError("invalid_request_error", "ACP_TURN_ENDING_PROVIDER_ERROR"),
  });
  fixture.settings.providers.local.protocol = "openai-responses";
  fixture.save();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await startNoticeSession(client);

    const failed = await noticeFailedTurn(client, "Fail on a provider error.");
    expect(failed.error).toBeDefined();
    expect(failed.notices).toEqual([]);
    expect(failed.messages.map((message) => message.text)).toEqual(["invalid_request_error: ACP_TURN_ENDING_PROVIDER_ERROR"]);
    expect(fixture.requests).toHaveLength(1);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test("an editor without notices gets a turn-ending provider error and language failure as one agent message each, as before", async () => {
  const replies = [
    () => responsesError("invalid_request_error", "ACP_TURN_ENDING_PROVIDER_ERROR"),
    (model: string) => responsesText(model, "我会先检查锁文件和依赖清单。"),
    (model: string) => responsesText(model, "我会先检查锁文件和依赖清单。"),
  ];
  let reply = 0;
  const fixture = createConfiguredProviderFixture(undefined, {
    "/v1/responses": (body: any) => replies[reply++]!(body.model ?? "local-model"),
  });
  fixture.settings.providers.local.protocol = "openai-responses";
  fixture.save();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await startNoticeSession(client, false);

    // No chunk follows the text, such as a line break.
    const provider = await noticeFailedTurn(client, "Fail on a provider error.");
    expect(provider.notices).toEqual([]);
    expect(provider.messages.map((message) => message.text)).toEqual(["invalid_request_error: ACP_TURN_ENDING_PROVIDER_ERROR"]);

    const language = await noticeFailedTurn(client, "The lockfile is broken again.");
    expect(language.notices).toEqual([]);
    expect(language.messages.map((message) => message.text)).toEqual([
      "The model answered in a different language.\n└ Retry, or name the language in your message.",
    ]);

    expect(fixture.requests).toHaveLength(3);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

const occurrenceCount = (text: string, needle: string) => text.split(needle).length - 1;

/// A Chat Completions stream that sends `text` and stays open, so the
/// connection's `stall_ms` bound or the test's cancel ends it.
function partialReplyStream(model: string, text: string, id: string): Response {
  const chunk = {
    id,
    model,
    choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
  };
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

test("ACP cancellation preserves earlier preview while replacement language is rejected", async () => {
  const partialText = "The accepted English preview before the connection stopped.";
  const rejectedText = "我会先检查锁文件和依赖清单。";
  const laterText = "The later English answer is complete.";
  let turns = 0;
  const fixture = createConfiguredProviderFixture(body => {
    if (isReview(body)) {
      return configuredToolCompletion(body.model, "permission_decision", {
        decision: "clear",
        rationale: "fixture review",
      });
    }
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    turns += 1;
    if (turns === 1) return partialReplyStream(body.model, partialText, "chat-stall");
    if (turns === 2) return partialReplyStream(body.model, rejectedText, "chat-replacement");
    return configuredCompletion(body.model, laterText);
  });
  (fixture.settings.providers.local as any).timeouts = { stall_ms: 1_000 };
  fixture.save();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const sessionId = await startNoticeSession(client);
    client.send({
      jsonrpc: "2.0",
      id: 40,
      method: "session/prompt",
      params: { prompt: [{ type: "text", text: "Explain the repository findings in English without using tools." }] },
    });
    await waitForCondition("the replacement request", () => turnRequests(fixture).length === 2, TIMEOUT);
    expect(client.rawLines.join("\n")).toContain(partialText);
    expect(client.rawLines.join("\n")).not.toContain(rejectedText);
    expect(JSON.stringify(turnRequests(fixture)[1]!.body)).not.toContain(partialText);

    client.send({ jsonrpc: "2.0", id: 41, method: "session/cancel", params: {} });
    const responses = new Map<number, any>();
    while (responses.size < 2) {
      const message = await client.readLine() as any;
      if (message.id === 40 || message.id === 41) responses.set(message.id, message);
    }
    expect(responses.get(40)?.result?.stopReason).toBe("cancelled");
    expect(responses.get(41)?.result).toBeNull();
    expect(turnRequests(fixture)).toHaveLength(2);

    await client.close();
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 50);
    client.send({
      jsonrpc: "2.0",
      id: 51,
      method: "session/load",
      params: { sessionId, cwd: fixture.workspace, mcpServers: [] },
    });
    const loaded: any[] = [];
    while (true) {
      const message = await client.readLine() as any;
      if (message.id === 51) {
        expect(message.error).toBeUndefined();
        break;
      }
      loaded.push(message);
    }
    expect(occurrenceCount(JSON.stringify(loaded), partialText)).toBe(1);
    expect(JSON.stringify(loaded)).not.toContain(rejectedText);

    const later = await runPrompt(client, "Return another English answer.", TIMEOUT);
    expect(later.promptResult.result.stopReason).toBe("end_turn");
    expect(JSON.stringify(later.messages)).toContain(laterText);
    expect(JSON.stringify(later.messages)).not.toContain(partialText);
    expect(turnRequests(fixture)).toHaveLength(3);
    const lastBody = JSON.stringify(turnRequests(fixture)[2]!.body);
    expect(lastBody).toContain(partialText);
    expect(lastBody).not.toContain(rejectedText);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);
