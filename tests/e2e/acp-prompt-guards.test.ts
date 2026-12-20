// e2e-matrix
// Two ACP prompt-guard cases on a configured provider connection: a prompt
// above the old CLI 1 MiB limit reaches the provider byte for byte with the
// declared output limit, and code mode's permission rules deterministically
// deny or allow an external write whose parent folders are missing.
// `acp.test.ts` drove both on the retired gateway route; every claim is about
// the ACP prompt path and permission rules, not the model's route (D-20). On
// the configured route the model catalog comes from the settings-declared
// metadata with no catalog request of its own
// (`src/gateway/host_chat_completions.zig:65`,
// `src/gateway/chat_completions.zig:58-63`), so the old gateway's one catalog
// fetch (`modelRequests` = 1) is zero `/v1/models` requests; the output limit
// is written as `max_tokens` when `output_limit_field` is unset
// (`src/gateway/chat_completions.zig:99`,
// `src/gateway/chat_completions_protocol.zig:581`), and the prompt arrives in
// chat-completions messages read with `promptText`/`conversationText`
// (`tests/e2e/fixtures/chat-completions.ts:150`).
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  conversationText,
  createConfiguredProviderFixture,
  promptText,
  toolCompletion as configuredToolCompletion,
} from "./fixtures/chat-completions";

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
  "ACP sends a prompt above the old CLI limit with one capability snapshot",
  async () => {
    const fixture = createConfiguredProviderFixture(scripted([
      (model) => configuredCompletion(model, "ACP_LARGE_PROMPT_COMPLETE"),
    ]));
    (fixture.settings.providers.local.model_metadata as Record<string, any>)["local-model"] = {
      context_window: 2_000_000,
      max_output_tokens: 64_000,
      supports_tool_use: true,
    };
    fixture.save();
    const submitted = `ACP-BEGIN-${"x".repeat(1024 * 1024 + 1)}-END`;
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: fixture.env,
      });
      await startAutoSession(client);
      // The configured connection declares its catalog, so opening the session
      // sends no `/v1/models` request; the capability snapshot is the settings
      // metadata the prompt request below applies.
      expect(fixture.requests.filter((entry) => entry.path === "/v1/models")).toHaveLength(0);

      const result = await runPrompt(client, submitted, 60_000);

      expect(result.promptResult.error, JSON.stringify(result.promptResult)).toBeUndefined();
      expect(result.promptResult.result.stopReason).toBe("end_turn");
      const turns = turnRequests(fixture);
      expect(turns).toHaveLength(1);
      expect(fixture.requests.every((entry) => entry.path === "/v1/chat/completions")).toBe(true);
      const body = turns[0]!.body;
      // `local-model` leaves `output_limit_field` unset, so the declared
      // metadata's output limit is the chat-completions `max_tokens` field.
      expect(body.max_tokens).toBe(64_000);
      const user = (body.messages as any[]).findLast((message) => message.role === "user");
      expect(user).toBeDefined();
      // The configured route carries the prompt as chat-completions messages,
      // not the gateway's `prompt` parts array.
      expect(promptText({ messages: [user] })).toBe(submitted);
      expect(conversationText(body)).toContain(submitted);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  90_000,
);

test(
  "code mode deterministically gates external missing-parent writes by rule",
  async () => {
    let deniedTarget = "";
    let allowedTarget = "";
    const deniedFixture = createConfiguredProviderFixture(scripted([
      (model) => configuredToolCompletion(model, "write_file", { path: deniedTarget, content: "denied\n" }, "acp_external_deny"),
      (model) => configuredCompletion(model, "ACP denial complete"),
    ]));
    const allowedFixture = createConfiguredProviderFixture(scripted([
      (model) => configuredToolCompletion(model, "write_file", { path: allowedTarget, content: "allowed\n" }, "acp_external_allow"),
      (model) => configuredCompletion(model, "ACP approval complete"),
    ]));
    const deniedExternal = join(deniedFixture.home, "external");
    const allowedExternal = join(allowedFixture.home, "external");
    mkdirSync(deniedExternal);
    mkdirSync(allowedExternal);
    deniedTarget = join(deniedExternal, "missing", "nested", "denied.txt");
    allowedTarget = join(allowedExternal, "missing", "nested", "allowed.txt");
    (deniedFixture.settings as any).permission = {
      edit: {
        [`${deniedExternal}/**`]: "deny",
      },
    };
    deniedFixture.save();
    (allowedFixture.settings as any).permission = {
      edit: {
        [`${allowedExternal}/**`]: "allow",
      },
    };
    allowedFixture.save();
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: deniedFixture.workspace,
        env: deniedFixture.env,
      });
      await startAutoSession(client);
      const denied = await runPrompt(
        client,
        "Execute the requested denied external write.",
        TIMEOUT,
      );
      expect(existsSync(join(deniedExternal, "missing"))).toBe(false);
      expect(JSON.stringify(denied.messages)).toContain("tool_call_update");
      expect(JSON.stringify(denied.messages)).toContain('"status":"failed"');
      expect(client.stderr).toBe("");
      await client.close();

      client = await AcpClient.create({
        cwd: allowedFixture.workspace,
        env: allowedFixture.env,
      });
      await startAutoSession(client);
      const allowed = await runPrompt(
        client,
        "Execute the requested allowed external write.",
        TIMEOUT,
      );

      expect(readFileSync(allowedTarget, "utf8")).toBe("allowed\n");
      expect(JSON.stringify(allowed.messages)).toContain("tool_call_update");
      expect(JSON.stringify(allowed.messages)).toContain("completed");
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      deniedFixture.close();
      allowedFixture.close();
    }
  },
  TIMEOUT,
);
