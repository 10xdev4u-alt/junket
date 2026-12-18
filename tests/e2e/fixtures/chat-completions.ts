import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupIsolatedTestHome, createIsolatedTestHome, runTeardownSync } from "../../evals/eval-helpers";
import { endPending, untilStopped } from "./held-replies";

/// `cachedTokens` adds the detail a server that caches prompts reports, as
/// `fixtures/custom-endpoint-captures/chat-text.sse` shows it; `outputTokens`
/// is the completion count the server reports, 3 unless a case needs another.
export function completion(model: string, text = "local reply", inputTokens = 12, cachedTokens?: number, outputTokens = 3) {
  const details = cachedTokens === undefined ? {} : { prompt_tokens_details: { cached_tokens: cachedTokens } };
  const chunks = [
    { id: "chat-local", model, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
    { id: "chat-local", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { id: "chat-local", model, choices: [], usage: { prompt_tokens: inputTokens, ...details, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens } },
  ];
  return new Response(chunks.map(value => `data: ${JSON.stringify(value)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

/// A reply whose text arrives in the given parts, one chunk each, so a client
/// sees the same text delivered across several deltas as a provider streams it.
export function streamedText(model: string, parts: string[], inputTokens = 3) {
  const chunks = [
    ...parts.map((part) => ({ id: "chat-stream", model, choices: [{ index: 0, delta: { content: part }, finish_reason: null }] })),
    { id: "chat-stream", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { id: "chat-stream", model, choices: [], usage: { prompt_tokens: inputTokens, completion_tokens: parts.length, total_tokens: inputTokens + parts.length } },
  ];
  return new Response(chunks.map(value => `data: ${JSON.stringify(value)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

export function toolCompletion(model: string, name: string, args: unknown, callId = "call-local") {
  const chunks = [
    { id: "chat-tool", model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: callId, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
    { id: "chat-tool", model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ];
  return new Response(chunks.map(value => `data: ${JSON.stringify(value)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

/// A response whose headers never arrive, for a server that accepts a request
/// and then says nothing. The fixture's `close()` ends it.
export function neverAnswers(): Promise<Response> {
  return new Promise(() => {});
}

/// A streamed reply that sends one empty assistant chunk and then stops
/// sending, without closing.
export function stallsAfterFirstChunk(model: string): Response {
  const first = { id: "chat-stall", model, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] };
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(first)}\n\n`));
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

type Reply = Response | Promise<Response>;

/// `routes` answers paths other than `/v1/chat/completions`, such as
/// `/v1/models`; a path with no route answers 500, so a request junket should not
/// make fails loudly.
export function createConfiguredProviderFixture(respond?: (body: any) => Reply, routes: Record<string, (body: any) => Reply> = {}) {
  const home = realpathSync(createIsolatedTestHome());
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    const workspace = join(home, "workspace");
    mkdirSync(workspace);
    mkdirSync(join(home, ".junket"), { mode: 0o700 });
    const requests: Array<{ path: string; method: string; authorization: string | null; headers: Record<string, string>; at: number; body: any }> = [];
    // The replies still out; `close()` ends them, so a held reply ends with the server.
    const pending = new Set<() => void>();
    const handle = async (request: Request): Promise<Response> => {
      const path = new URL(request.url).pathname;
      const body = request.method === "POST" ? await request.json() : null;
      requests.push({ path, method: request.method, authorization: request.headers.get("authorization"), headers: Object.fromEntries(request.headers), at: performance.now(), body });
      if (routes[path]) return routes[path](body);
      if (path !== "/v1/chat/completions") return new Response("unexpected endpoint", { status: 500 });
      return respond ? respond(body) : completion((body as any).model);
    };
    const activeServer = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: (request) => untilStopped(pending, handle(request), "fixture closed"),
    });
    server = activeServer;
    const settingsPath = join(home, ".junket", "settings.json");
    const settings = {
      provider: "local", permission_mode: "ask",
      providers: {
        local: { protocol: "openai-chat-completions", base_url: `http://127.0.0.1:${activeServer.port}/v1`, auth: { type: "none" }, model_metadata: { "local-model": { context_window: 262144, max_output_tokens: 8192, supports_tool_use: true } } },
        remote: { protocol: "openai-chat-completions", base_url: `http://127.0.0.1:${activeServer.port}/v1`, auth: { type: "bearer", env: "JUNKET_TEST_PROVIDER_TOKEN" }, model_metadata: { "remote-model": { context_window: 262144, max_output_tokens: 8192, supports_tool_use: true } } },
      },
      models: { local: "local-model", remote: "remote-model" },
    };
    const save = () => writeFileSync(settingsPath, JSON.stringify(settings), { mode: 0o600 });
    save();
    // A configured connection needs no inherited credential. The launch helpers
    // keep a developer's gateway names (`keepCredentials`), so this profile
    // unsets every one it does not replace: otherwise a developer's VERCEL_TOKEN
    // would reach a fake provider's child (`CREDENTIAL_ENV_KEYS`, eval-helpers).
    const env = {
      HOME: home, JUNKET_PROVIDER: undefined, JUNKET_MODEL: undefined, JUNKET_AUTH_MODE: undefined,
      AI_GATEWAY_API_KEY: "unrelated-gateway-token", VERCEL_OIDC_TOKEN: undefined, VERCEL_TOKEN: undefined,
      JUNKET_GATEWAY_CHAT_URL: `http://127.0.0.1:${activeServer.port}/unexpected-gateway`,
      JUNKET_GATEWAY_BASE_URL: `http://127.0.0.1:${activeServer.port}/unexpected-gateway`,
      JUNKET_TEST_PROVIDER_TOKEN: "own-provider-token", JUNKET_SOUND: "0", NO_COLOR: "1",
    };
    return {
      home,
      workspace,
      requests,
      env,
      settings,
      settingsPath,
      save,
      // How many replies are still out: held by a test, or not sent yet.
      heldReplyCount() {
        return pending.size;
      },
      close() {
        runTeardownSync([
          ["server.stop", () => activeServer.stop(true)],
          ["end held replies", () => endPending(pending)],
          ["cleanupIsolatedTestHome", () => cleanupIsolatedTestHome(home)],
        ]);
      },
    };
  } catch (err) {
    runTeardownSync(
      [
        ["server.stop", () => server?.stop(true)],
        ["cleanupIsolatedTestHome", () => cleanupIsolatedTestHome(home)],
      ],
      true,
    );
    throw err;
  }
}

/// The instructions of a request: the system messages before its conversation
/// starts. A provider's prompt cache stops at the first byte that differs, so
/// these must stay as they were for as long as the session lives.
export function instructionsText(body: any): string {
  const messages = body.messages as any[];
  const first = messages.findIndex(message => message.role !== "system");
  return JSON.stringify(messages.slice(0, first < 0 ? messages.length : first));
}

/// The conversation of a request: every message after its instructions.
export function conversationText(body: any): string {
  const messages = body.messages as any[];
  const first = messages.findIndex(message => message.role !== "system");
  return JSON.stringify(first < 0 ? [] : messages.slice(first));
}

/// A provider's prompt cache covers a request only up to the first message that
/// differs from the request before it, so the next request must open with every
/// message the last one carried, byte for byte.
export function promptExtends(previous: any, next: any): boolean {
  const before = previous.messages as any[];
  const after = next.messages as any[];
  if (after.length < before.length) return false;
  return before.every((message, index) => JSON.stringify(after[index]) === JSON.stringify(message));
}

/// The text a chat-completions request carries across its messages, in order:
/// string content as-is, and the text parts of a content array. A system
/// message carries the runtime context a gateway request keeps in `prompt`.
export function promptText(body: any): string {
  return (body.messages as any[])
    .map(message => {
      // An assistant message that only calls tools carries `content: null`, so a
      // reader of the conversation's text must treat it as no text rather than
      // call through it (a `tool_calls` array is not content either).
      if (typeof message.content === "string") return message.content;
      if (!Array.isArray(message.content)) return "";
      return message.content.filter(part => part?.type === "text").map(part => part.text).join("");
    })
    .join("\n");
}

/// The text a chat-completions request carries as a tool call's result, the
/// way the next turn reports what ran: a `tool` message whose `tool_call_id`
/// matches the call.
export function toolResultText(body: any, callId: string): string {
  const message = (body.messages as any[]).find((entry) => entry.role === "tool" && entry.tool_call_id === callId);
  if (!message) throw new Error(`Missing tool result for ${callId}`);
  return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
}
