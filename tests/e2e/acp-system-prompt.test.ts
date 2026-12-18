// e2e-matrix
// A client's system prompt on a configured connection: four shapes `session/new`
// refuses, the prompt landing in the system slot ahead of junket's own text, its
// restore on `session/load`, the session log's one `client_prompt` entry, and a
// log whose saved prompt is a list of bytes refused at load. `acp.test.ts` drove
// these on the retired gateway route; every claim is about what junket sends and
// stores, not about the model's route (D-20).
import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
} from "./fixtures/chat-completions";
import { endedLogLines, rebuildLog } from "./saved-sessions";

const TIMEOUT = 30_000;

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

/// The conversation's requests: the prompt's and one after each tool call. A
/// title carries one message, and a review rides as a `permission_decision`
/// call, so neither is here.
function turnRequests(fixture: Fixture) {
  return fixture.requests.filter(entry =>
    (entry.body?.messages?.length ?? 0) > 1 && !isReview(entry.body));
}

/// The text of one role's messages, the way the request carries it: a string
/// as-is, and the text parts of a content array.
function roleText(body: any, role: "system" | "user"): string {
  return (body.messages as any[])
    .filter(message => message.role === role)
    .map(message => {
      if (typeof message.content === "string") return message.content;
      if (!Array.isArray(message.content)) return "";
      return message.content.filter((part: any) => part?.type === "text").map((part: any) => part.text).join("");
    })
    .join("\n");
}

test("ACP delivers a client system prompt in the system slot and restores it on load", async () => {
  const marker = "MINI_BROWSER_SYSTEM_PROMPT";
  let turn = 0;
  const replies = ["I am the browser assistant.", "Still the browser assistant.", "The other session still works."];
  const fixture = createConfiguredProviderFixture((body: any) => {
    if (isReview(body)) return configuredCompletion(body.model, "fixture review");
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    const text = replies[turn] ?? "done";
    turn += 1;
    return configuredCompletion(body.model, text);
  });
  const systemText = (body: any) => roleText(body, "system");
  const userText = (body: any) => roleText(body, "user");
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const init = await client.request("initialize", {
      protocolVersion: 1,
      _meta: { fx: { terminal: false } },
    }, 1) as any;
    expect(init.result.agentCapabilities.sessionCapabilities.systemPrompt).toEqual({});

    for (const [id, params, message] of [
      [20, { systemPrompt: [] }, "systemPrompt must contain at least one content block"],
      [21, { systemPromptMode: "append" }, "systemPromptMode requires systemPrompt"],
      [22, {
        systemPrompt: [{ type: "text", text: "x" }],
        systemPromptMode: "override",
      }, 'systemPromptMode supports only "append"'],
      [23, { systemPrompt: [{ type: "image", data: "AA==", mimeType: "image/png" }] },
        "systemPrompt supports text content blocks only"],
    ] as const) {
      const rejected = await client.request("session/new", {
        cwd: fixture.workspace,
        mcpServers: [],
        ...params,
      }, id) as any;
      expect(rejected.error.code).toBe(-32602);
      expect(rejected.error.message).toBe(message);
    }
    expect(existsSync(join(fixture.home, ".junket", "sessions"))
      ? readdirSync(join(fixture.home, ".junket", "sessions")).filter((name) => !name.startsWith("."))
      : []).toEqual([]);

    const created = await client.request("session/new", {
      cwd: fixture.workspace,
      mcpServers: [],
      systemPrompt: [
        { type: "text", text: `You are the assistant inside Mini, a macOS browser. ${marker}` },
        { type: "text", text: "Use the browser tools for navigation." },
      ],
      systemPromptMode: "append",
    }, 2) as any;
    expect(created.error).toBeUndefined();
    const sessionId = created.result.sessionId as string;
    await client.readLine();
    const first = await runPrompt(client, "Who are you?", TIMEOUT);
    expect(first.promptResult.result.stopReason).toBe("end_turn");
    const firstSystem = systemText(turnRequests(fixture)[0]!.body);
    expect(firstSystem).toContain(
      `<client_instructions>\nYou are the assistant inside Mini, a macOS browser. ${marker}\n\nUse the browser tools for navigation.\n</client_instructions>`,
    );
    expect(firstSystem.indexOf("# Identity and context")).toBeLessThan(firstSystem.indexOf(marker));
    expect(firstSystem).toContain("A client application hosts this conversation");
    expect(firstSystem).not.toContain("which junket renders in the terminal");
    expect(userText(turnRequests(fixture)[0]!.body)).not.toContain(marker);
    await client.close();

    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 10);
    const loaded = await client.request("session/load", {
      sessionId,
      cwd: fixture.workspace,
      mcpServers: [],
    }, 11) as any;
    expect(loaded.error).toBeUndefined();
    const second = await runPrompt(client, "And now?", TIMEOUT);
    expect(second.promptResult.result.stopReason).toBe("end_turn");
    const secondSystem = systemText(turnRequests(fixture)[1]!.body);
    expect(secondSystem).toContain(`<client_instructions>\nYou are the assistant inside Mini, a macOS browser. ${marker}`);
    // This client did not opt out of the terminal prompt.
    expect(secondSystem).toContain("which junket renders in the terminal");

    // junket ends on its own when its input closes, so its log is read strictly: a torn last line is a bug.
    client.endStdin();
    expect(await client.waitForExit()).toBe(0);
    expect(client.stderr).toBe("");

    // v2 keeps the prompt as one setting in the session's own log
    // (D46): nothing beside the log can go bad on its own.
    const prompts = (endedLogLines(fixture.home, sessionId) as any[])
      .filter((line) => line.kind === "set" && line.key === "client_prompt");
    expect(prompts).toHaveLength(1);
    expect(JSON.stringify(prompts[0].value)).toContain(marker);
    expect(existsSync(join(fixture.home, ".junket", "session-files"))).toBe(false);
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test("ACP refuses to load a session whose saved client system prompt is a list of bytes", async () => {
  const fixture = createConfiguredProviderFixture((body: any) => {
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    return configuredCompletion(body.model, "I am the browser assistant.");
  });
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", {
      cwd: fixture.workspace,
      mcpServers: [],
      systemPrompt: [{ type: "text", text: "You run inside Mini." }],
      systemPromptMode: "append",
    }, 2) as any;
    expect(created.error).toBeUndefined();
    const sessionId = created.result.sessionId as string;
    await client.readLine();
    const first = await runPrompt(client, "Who are you?", TIMEOUT);
    expect(first.promptResult.result.stopReason).toBe("end_turn");
    // `rebuildLog` reads the log strictly, so junket ends on its own first: `close` could kill it mid-write.
    client.endStdin();
    expect(await client.waitForExit()).toBe(0);

    // Bytes that are not UTF-8, and a terminal's escape sequence.
    for (const bytes of [[255], [27, 91, 50, 74]]) {
      rebuildLog(fixture.home, sessionId, (line) =>
        line.kind === "set" && line.key === "client_prompt" ? { ...line, value: bytes } : line);
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await client.request("initialize", { protocolVersion: 1 }, 10);
      const loaded = await client.request("session/load", {
        sessionId,
        cwd: fixture.workspace,
        mcpServers: [],
      }, 11) as any;
      expect(loaded.error.message).toBe("Session client system prompt could not be restored");
      client.endStdin();
      expect(await client.waitForExit()).toBe(0);
      expect(client.stderr).toBe("");
    }
    expect(turnRequests(fixture)).toHaveLength(1);
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);
