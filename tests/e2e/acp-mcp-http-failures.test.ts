// e2e-matrix
// ACP holds HTTP MCP servers that redirect or answer with a bad status or media
// type: each session opens, the server fails when its tools first load, and the
// toolbox tells the model it is unavailable while the session goes on.
// `acp.test.ts` drove this on the retired gateway route; every claim is about
// what junket advertises to the model and sends to the server, not the model's
// route (D-20). On the configured route the model's requests carry a title
// request and auto-mode reviews too, answered by `scripted`, and the turn
// assertions read `turnRequests`. The prompt arrives as chat-completions
// messages instead of the gateway's `prompt` array, read with `promptText`
// (tests/e2e/fixtures/chat-completions.ts:167).
import { expect, test } from "bun:test";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
import { MCP_TOOL_NAME } from "./fixtures/acp-mcp";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  promptText as configuredPromptText,
  toolCompletion as configuredToolCompletion,
  toolResultText,
} from "./fixtures/chat-completions";
import { startModernMcpHttpFixture } from "./fixtures/mcp-modern-http";

const TIMEOUT = 30_000;

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;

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

/// The conversation's requests: the prompt's and one after each tool call. A
/// title carries one message, and a review rides as a `permission_decision`
/// call, so neither is here.
function turnRequests(fixture: Fixture) {
  return fixture.requests.filter(entry =>
    (entry.body?.messages?.length ?? 0) > 1 && !isReview(entry.body));
}

test(
  "ACP holds HTTP MCP servers that redirect or answer with a bad status or media type",
  async () => {
    const modes = [
      "redirect",
      "error_status",
      "wrong_content_type",
      "encoded",
      "bad_request_result",
      "version_retry_error_status",
    ] as const;
    const fixture = createConfiguredProviderFixture(scripted(modes.flatMap((mode) => [
      (model: string) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, `select_${mode}`),
      (model: string) => configuredCompletion(model, `${mode} checked`),
    ])));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: fixture.env,
      });
      await client.request("initialize", { protocolVersion: 1 }, 1);

      // The session opens; the server fails when its tools first load, and
      // the model hears it is unavailable.
      const observed: Array<Record<string, unknown>> = [];
      for (const mode of modes) {
        const httpFixture = startModernMcpHttpFixture(mode);
        try {
          const created = await client.request(
            "session/new",
            {
              cwd: fixture.workspace,
              mcpServers: [{
                type: "http",
                name: "fixture",
                url: httpFixture.url,
                headers: [],
              }],
            },
          ) as any;
          expect(created.error).toBeUndefined();
          await client.readLine();
          const start = turnRequests(fixture).length;
          const prompt = await runPrompt(client, `Use the ${mode} server.`, TIMEOUT);
          expect(prompt.promptResult.result.stopReason).toBe("end_turn");
          const turns = turnRequests(fixture);
          expect(turns).toHaveLength(start + 2);
          const promptText = configuredPromptText(turns[start]!.body);
          const serverLine = promptText.match(/<server name="fixture"[^>]*>/)?.[0] ?? "(none)";
          const selected = toolResultText(turns[start + 1]!.body, `select_${mode}`);
          const methods = httpFixture.requests.map((entry) => entry.message?.method);
          observed.push({
            mode,
            ready: serverLine.includes('state="ready"'),
            unavailable: selected.includes("MCP server 'fixture' is unavailable"),
            // The first start's requests: a failed version retry probes
            // twice; a result under 400 is refused, so that 400 reads as a
            // 2025 server's and initialize follows. Later starts depend on
            // the backoff, so they aren't counted.
            ...(mode === "version_retry_error_status" || mode === "bad_request_result" ? { methods: methods.slice(0, 2) } : {}),
          });
        } finally {
          httpFixture.stop();
        }
      }
      // A JSON-RPC answer sent as text/plain, or a result under HTTP 400,
      // is refused like the others.
      expect(observed).toEqual(modes.map((mode) => ({
        mode,
        ready: false,
        unavailable: true,
        ...(mode === "version_retry_error_status"
          ? { methods: ["server/discover", "server/discover"] }
          : mode === "bad_request_result"
          ? { methods: ["server/discover", "initialize"] }
          : {}),
      })));
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);
