// e2e-matrix
// Legacy MCP elicitation and URL consent over ACP on a configured connection:
// forms and links junket refuses are declined in junket's words, a modern URL
// round completes only after the editor's consent, a negotiated 2025 server's
// form uses the versioned direct adapter, and a late legacy completion is
// correlated once. `acp.test.ts` drove these on the retired gateway route;
// every claim is about ACP consent and MCP input requests, not the model's
// route (D-20).
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, runPrompt, waitForCondition } from "./fixtures/acp-client";
import { MCP_TOOL_NAME } from "./fixtures/acp-mcp";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
  toolResultText,
} from "./fixtures/chat-completions";
import { startLegacyStreamableHttpFixture } from "./fixtures/mcp-legacy-remote";
import { processAlive } from "./process-alive";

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

function selectRunThenAnswer(selectId: string, callId: string, text: string, answer = "ACP elicitation complete") {
  const steps = [
    ["toolbox", { open: MCP_TOOL_NAME }],
    ["toolbox", { run: MCP_TOOL_NAME, arguments: { text } }],
  ] as const;
  let step = 0;
  return (body: any) => {
    if (isReview(body)) {
      return configuredToolCompletion(body.model, "permission_decision", {
        decision: "clear",
        rationale: "fixture review",
      });
    }
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    const next = steps[step];
    step += 1;
    if (next) {
      return configuredToolCompletion(body.model, next[0], next[1], step === 1 ? selectId : callId);
    }
    return configuredCompletion(body.model, answer);
  };
}

function acpStdioServer(
  resultText: string,
  pidPath: string,
  mode = "normal",
  extraEnv: Record<string, string> = {},
) {
  return {
    name: "fixture",
    command: process.execPath,
    args: [MCP_STDIO_FIXTURE],
    env: [
      { name: "JUNKET_MCP_RESULT_TEXT", value: resultText },
      { name: "JUNKET_MCP_PID_PATH", value: pidPath },
      { name: "JUNKET_MCP_MODE", value: mode },
      ...Object.entries(extraEnv).map(([name, value]) => ({ name, value })),
    ],
  };
}

function acpRemoteServer(
  transport: "http" | "sse",
  url: string,
  workspace: string,
) {
  return {
    type: transport,
    name: "fixture",
    url,
    headers: [{ name: "X-Workspace", value: workspace }],
  };
}

async function expectMcpProcessExited(pidPath: string): Promise<void> {
  const pid = Number(readFileSync(pidPath, "utf8").trim());
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return;
    await Bun.sleep(20);
  }
  throw new Error(`MCP process ${pid} did not exit`);
}

function sendPrompt(client: AcpClient, id: number, text: string): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { prompt: [{ type: "text", text }] },
  });
}

test(
  "secret-like form fields are rejected before ACP publication or model exposure",
  async () => {
    const sentinel = "S10_SECRET_SENTINEL_7f3c";
    const fixture = createConfiguredProviderFixture(selectRunThenAnswer(
      "select_secret",
      "call_secret",
      "secret",
      "Secret form rejected",
    ));
    const pidPath = join(fixture.home, "mcp-elicitation-secret.pid");
    const wirePath = join(fixture.home, "mcp-elicitation-secret.wire.jsonl");
    const tracePath = join(fixture.home, "fx-trace.log");
    const directRequests: Array<Record<string, unknown>> = [];
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: {
          ...fixture.env,
          JUNKET_TRACE_LOG: tracePath,
          JUNKET_TRACE_SCOPES: "mcp",
        },
      });
      await client.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: { elicitation: { form: {} } },
        },
        1,
      );
      const created = await client.request(
        "session/new",
        {
          cwd: fixture.workspace,
          mcpServers: [acpStdioServer(
            "unused",
            pidPath,
            "mrtr_secret_required",
            {
              JUNKET_MCP_WIRE_LOG: wirePath,
              JUNKET_MCP_EXPECT_ELICITATION: "form",
            },
          )],
        },
        2,
      ) as any;
      expect(created.error).toBeUndefined();
      await client.readLine();
      await client.request("session/set_mode", { modeId: "auto" }, 3);
      client.setElicitationHandler((params) => {
        directRequests.push(params);
        return { action: "accept", content: {} };
      });

      const prompt = await runPrompt(
        client,
        "Call the MCP fixture that attempts a secret form.",
        TIMEOUT,
      );
      expect(prompt.promptResult.result.stopReason).toBe("end_turn");
      expect(directRequests).toHaveLength(0);
      expect(JSON.stringify(prompt.messages)).not.toContain(sentinel);
      expect(JSON.stringify(turnRequests(fixture).map((request) => request.body)))
        .not.toContain(sentinel);
      expect(readFileSync(wirePath, "utf8")).not.toContain(sentinel);
      if (existsSync(tracePath)) {
        expect(readFileSync(tracePath, "utf8")).not.toContain(sentinel);
      }
      expect(client.stderr).not.toContain(sentinel);
    } finally {
      await client?.close();
      if (existsSync(pidPath)) await expectMcpProcessExited(pidPath);
      fixture.close();
    }
  },
  TIMEOUT,
);

// The user hears that junket declined the form, on the path the client's capabilities pick, in junket's words alone.
for (const advertised of [true, false]) {
  test(
    `a form junket refuses is told to ${advertised ? "an editor that shows notices as a session notice" : "an editor with no notices as an operational message"}`,
    async () => {
      const sentinel = "S10_SECRET_SENTINEL_7f3c";
      const declined = "MCP server 'fixture' asked for input, and junket declined it: junket can't show the form: it is invalid, has a field type junket doesn't support, or asks for a secret.";
      const fixture = createConfiguredProviderFixture(selectRunThenAnswer(
        "select_secret",
        "call_secret",
        "secret",
        "Secret form declined",
      ));
      const pidPath = join(fixture.home, `mcp-declined-${advertised ? "notice" : "message"}.pid`);
      const directRequests: Array<Record<string, unknown>> = [];
      let client: AcpClient | undefined;
      try {
        client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
        await client.request(
          "initialize",
          {
            protocolVersion: 1,
            clientCapabilities: { elicitation: { form: {} }, ...(advertised ? { session: { notices: {} } } : {}) },
          },
          1,
        );
        const created = await client.request(
          "session/new",
          {
            cwd: fixture.workspace,
            mcpServers: [acpStdioServer("unused", pidPath, "mrtr_secret_required", { JUNKET_MCP_EXPECT_ELICITATION: "form" })],
          },
          2,
        ) as any;
        expect(created.error).toBeUndefined();
        await client.readLine();
        await client.request("session/set_mode", { modeId: "auto" }, 3);
        client.setElicitationHandler((params) => {
          directRequests.push(params);
          return { action: "accept", content: {} };
        });

        const prompt = await runPrompt(client, "Call the MCP fixture that attempts a secret form.", TIMEOUT);
        expect(prompt.promptResult.result.stopReason).toBe("end_turn");
        expect(directRequests).toHaveLength(0);
        const updates = prompt.messages.map((message) => message.params?.update).filter(Boolean);
        const notices = updates.filter((update) => update.sessionUpdate === "notice");
        const texts = updates
          .filter((update) => update.sessionUpdate === "agent_message_chunk")
          .map((update) => update.content?.text ?? "");
        if (advertised) {
          // The session notice path: one notice, and nothing in the conversation.
          expect(notices.map((notice) => notice.title)).toEqual([declined]);
          expect(notices[0].severity).toBe("info");
          expect(texts.join("")).not.toContain("junket declined it");
        } else {
          // The operational message path: no notice update, one message.
          expect(notices).toEqual([]);
          expect(texts.filter((text) => text.includes(declined))).toHaveLength(1);
        }
        // The form was still declined: the call did not go on.
        expect(JSON.stringify(turnRequests(fixture).map((request) => request.body)))
          .not.toContain("continued after elicitation");
        // junket's reason only: no field, value or control byte of the server's form.
        expect(JSON.stringify(prompt.messages)).not.toContain(sentinel);
        expect(JSON.stringify(prompt.messages)).not.toContain("accessToken");
        expect(client.stderr).not.toContain(sentinel);
      } finally {
        await client?.close();
        if (existsSync(pidPath)) await expectMcpProcessExited(pidPath);
        fixture.close();
      }
    },
    TIMEOUT,
  );
}

// One rule reads the URL of a URL question, in the engine and in core: a URL junket will not open is declined and says why,
// and a string that is no URL is refused as unreadable. `127.0.0.2` and `a.localhost` were declined with a form's
// words, and `http://example.test/x` was refused as unreadable, before the engine took core's rule.
const urlQuestionRows = [
  { url: "http://example.test/x", kind: "unsafe" },
  { url: "ftp://example.test/x", kind: "unsafe" },
  { url: "http://127.0.0.2/x", kind: "unsafe" },
  { url: "http://a.localhost/x", kind: "unsafe" },
  { url: "http://%6cocalhost/x", kind: "unsafe" },
  { url: "https://example.test/x ", kind: "unreadable" },
  { url: " https://example.test/x", kind: "unreadable" },
  { url: "https://[::1]\u00a0", kind: "unreadable" },
  { url: "https://u@example.test/x", kind: "unreadable" },
  { url: "not a url", kind: "unreadable" },
  { url: "https://[]/x", kind: "unreadable" },
  { url: "https://[::1]:foo]", kind: "unreadable" },
] as const;
const unsafeNotice = "MCP server 'fixture' asked for input, and junket declined it: the link in it is not a safe web address.";
for (const row of urlQuestionRows) {
  for (const era of ["2026", "2025"] as const) {
    test(
      `a ${row.kind} URL question (${JSON.stringify(row.url)}) from a ${era} server is ${row.kind === "unsafe" ? "declined with its true words" : "refused as unreadable"}, and never shown`,
      async () => {
        const fixture = createConfiguredProviderFixture(selectRunThenAnswer(
          "select_url",
          "call_url",
          "url-rule",
          "URL rule checked",
        ));
        const pidPath = join(fixture.home, "mcp-url-rule.pid");
        const wirePath = join(fixture.home, "mcp-url-rule.wire.jsonl");
        const legacy = era === "2025"
          ? startLegacyStreamableHttpFixture("2025-11-25", { mode: "elicitation_url", elicitationUrl: row.url, manualUrlCompletion: true })
          : null;
        const directRequests: Array<Record<string, unknown>> = [];
        let client: AcpClient | undefined;
        try {
          client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
          await client.request("initialize", { protocolVersion: 1, clientCapabilities: { elicitation: { url: {} } } }, 1);
          const created = await client.request(
            "session/new",
            {
              cwd: fixture.workspace,
              mcpServers: [legacy
                ? acpRemoteServer("http", legacy.url, fixture.workspace)
                : acpStdioServer("unused", pidPath, "mrtr_url_required", {
                  JUNKET_MCP_WIRE_LOG: wirePath,
                  JUNKET_MCP_EXPECT_ELICITATION: "url",
                  JUNKET_MCP_ELICITATION_URL: row.url,
                })],
            },
            2,
          ) as any;
          expect(created.error).toBeUndefined();
          await client.readLine();
          await client.request("session/set_mode", { modeId: "auto" }, 3);
          client.setElicitationHandler((params) => {
            directRequests.push(params);
            return { action: "accept" };
          });

          const prompt = await runPrompt(client, "Call the MCP tool that asks for a URL.", TIMEOUT);
          expect(prompt.promptResult.result.stopReason).toBe("end_turn");
          // The editor is never asked to open it.
          expect(directRequests).toHaveLength(0);
          const texts = prompt.messages
            .map((message) => message.params?.update)
            .filter((update) => update?.sessionUpdate === "agent_message_chunk")
            .map((update) => update.content?.text ?? "");
          if (row.kind === "unsafe") expect(texts.filter((text) => text.includes(unsafeNotice))).toHaveLength(1);
          else expect(texts.join("")).not.toContain("junket declined it");
          // What the server received.
          if (legacy) {
            expect(legacy.elicitationResponses).toHaveLength(1);
            if (row.kind === "unsafe") {
              expect(legacy.elicitationResponses[0]).toEqual({ jsonrpc: "2.0", id: 9001, result: { action: "decline" } });
            } else {
              expect(legacy.elicitationResponses[0]).toMatchObject({ jsonrpc: "2.0", id: 9001, error: { code: -32602 } });
            }
          } else {
            const wire = readFileSync(wirePath, "utf8").trim().split("\n").map((line) => JSON.parse(line).message as Record<string, any>);
            // No retry: the server is not answered a round junket did not take.
            expect(wire.filter((message) => message.method === "tools/call")).toHaveLength(1);
            const toolResult = toolResultText(turnRequests(fixture)[2]!.body, "call_url");
            if (row.kind === "unsafe") expect(toolResult).toContain("the server asked for input junket can't give");
            else expect(toolResult).toContain("the server's answer was malformed");
          }
        } finally {
          await client?.close();
          if (existsSync(pidPath)) await expectMcpProcessExited(pidPath);
          fixture.close();
          legacy?.stop();
        }
      },
      TIMEOUT,
    );
  }
}

// The same rule reads the URL of a 2025 server's -32042 error: an authority that only looks like an IPv6 literal is
// refused, and the editor is never asked to open it.
for (const url of ["https://[]/x", "https://[::1]:foo]"]) {
  test(
    `a -32042 URL question (${JSON.stringify(url)}) from a 2025-11-25 server is refused as unreadable, and never shown`,
    async () => {
      const fixture = createConfiguredProviderFixture(selectRunThenAnswer(
        "select_url",
        "call_url",
        "url-rule",
        "URL rule checked",
      ));
      const legacy = startLegacyStreamableHttpFixture("2025-11-25", {
        mode: "url_required_error",
        elicitationUrl: url,
        urlRequiredOperation: "tools",
      });
      const directRequests: Array<Record<string, unknown>> = [];
      let client: AcpClient | undefined;
      try {
        client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
        await client.request("initialize", { protocolVersion: 1, clientCapabilities: { elicitation: { url: {} } } }, 1);
        const created = await client.request(
          "session/new",
          { cwd: fixture.workspace, mcpServers: [acpRemoteServer("http", legacy.url, fixture.workspace)] },
          2,
        ) as any;
        expect(created.error).toBeUndefined();
        await client.readLine();
        await client.request("session/set_mode", { modeId: "auto" }, 3);
        client.setElicitationHandler((params) => {
          directRequests.push(params);
          return { action: "accept" };
        });
        const prompt = await runPrompt(client, "Call the MCP tool that asks for a URL.", TIMEOUT);
        expect(prompt.promptResult.result.stopReason).toBe("end_turn");
        expect(directRequests).toHaveLength(0);
        const texts = prompt.messages
          .map((message) => message.params?.update)
          .filter((update) => update?.sessionUpdate === "agent_message_chunk")
          .map((update) => update.content?.text ?? "");
        expect(texts.join("")).not.toContain("junket declined it");
      } finally {
        await client?.close();
        fixture.close();
        legacy.stop();
      }
    },
    TIMEOUT,
  );
}

// A server older than 2025-11-25 has no URL questions, so one in its -32042 error is a mode junket cannot take. The user hears
// that, and not the words for a form junket cannot show; the call ends with the -32042 error, as it does for any question junket
// declines, and the server is sent no answer.
for (const version of ["2025-03-26", "2025-06-18"] as const) {
  test(
    `a -32042 URL question from a ${version} server is declined as input junket can't take here, and never shown`,
    async () => {
      const fixture = createConfiguredProviderFixture(selectRunThenAnswer(
        "select_url",
        "call_url",
        "url-rule",
        "URL rule checked",
      ));
      const legacy = startLegacyStreamableHttpFixture(version, {
        mode: "url_required_error",
        elicitationUrl: "https://example.test/authorize",
        urlRequiredOperation: "tools",
      });
      const directRequests: Array<Record<string, unknown>> = [];
      let client: AcpClient | undefined;
      try {
        client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
        await client.request("initialize", { protocolVersion: 1, clientCapabilities: { elicitation: { url: {} } } }, 1);
        const created = await client.request(
          "session/new",
          { cwd: fixture.workspace, mcpServers: [acpRemoteServer("http", legacy.url, fixture.workspace)] },
          2,
        ) as any;
        expect(created.error).toBeUndefined();
        await client.readLine();
        await client.request("session/set_mode", { modeId: "auto" }, 3);
        client.setElicitationHandler((params) => {
          directRequests.push(params);
          return { action: "accept" };
        });
        const prompt = await runPrompt(client, "Call the MCP tool that asks for a URL.", TIMEOUT);
        expect(prompt.promptResult.result.stopReason).toBe("end_turn");
        expect(directRequests).toHaveLength(0);
        const texts = prompt.messages
          .map((message) => message.params?.update)
          .filter((update) => update?.sessionUpdate === "agent_message_chunk")
          .map((update) => update.content?.text ?? "");
        const declined = "MCP server 'fixture' asked for input, and junket declined it: it asks for input that junket can't take here.";
        expect(texts.filter((text) => text.includes(declined))).toHaveLength(1);
        expect(texts.join("")).not.toContain("junket can't show the form");
        // What the server and the model got stays as it was.
        expect(legacy.elicitationResponses).toHaveLength(0);
        expect(legacy.toolCallCalls).toBe(1);
        expect(toolResultText(turnRequests(fixture)[2]!.body, "call_url")).toContain("MCP protocol error -32042");
      } finally {
        await client?.close();
        fixture.close();
        legacy.stop();
      }
    },
    TIMEOUT,
  );
}

test(
  `ACP URL consent completes only after modern MCP retry without prefetching`,
  async () => {
    const fixture = createConfiguredProviderFixture(selectRunThenAnswer(
      "select_url",
      "call_url",
      "acp-url",
      "ACP URL elicitation complete",
    ));
    const pidPath = join(fixture.home, "mcp-elicitation-url.pid");
    const wirePath = join(fixture.home, "mcp-elicitation-url.wire.jsonl");
    let urlRequests = 0;
    const target = Bun.serve({
      port: 0,
      fetch() {
        urlRequests += 1;
        return new Response("browser-only authorization target");
      },
    });
    const targetUrl = `http://127.0.0.1:${target.port}/authorize?flow=test`;
    const directRequests: Array<Record<string, any>> = [];
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: fixture.env,
      });
      await client.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: { elicitation: { url: {} } },
        },
        1,
      );
      const created = await client.request(
        "session/new",
        {
          cwd: fixture.workspace,
          _meta: { fx: { hooks: { captureContent: true } } },
          mcpServers: [acpStdioServer(
            "unused",
            pidPath,
            "mrtr_url_required",
            {
              JUNKET_MCP_WIRE_LOG: wirePath,
              JUNKET_MCP_EXPECT_ELICITATION: "url",
              JUNKET_MCP_ELICITATION_URL: targetUrl,
            },
          )],
        },
        2,
      ) as any;
      const sessionId = created.result.sessionId as string;
      await client.readLine();
      await client.request("session/set_mode", { modeId: "auto" }, 3);
      client.setElicitationHandler((params) => {
        directRequests.push(params);
        return { action: "accept" };
      });

      const prompt = await runPrompt(
        client,
        "Call the supplied MCP tool and request URL consent.",
        TIMEOUT,
      );
      expect(prompt.promptResult.result.stopReason).toBe("end_turn");
      expect(directRequests).toHaveLength(1);
      const wait = client.hookEvents.find(event => event.type === "wait.start");
      expect(wait.data).toMatchObject({ kind: "mcp_url", callId: "call_url", server: "fixture" });
      expect(client.hookEvents.find(event => event.type === "wait.end").data).toMatchObject({ requestId: wait.data.requestId, outcome: "accepted" });
      const direct = directRequests[0]!;
      expect(direct).toMatchObject({
        sessionId,
        toolCallId: "call_url",
        mode: "url",
        url: targetUrl,
      });
      expect(direct.message).toContain("MCP server fixture");
      expect(direct.message).toContain("127.0.0.1");
      expect(direct.elicitationId).toMatch(/^fx-\d+$/);
      expect(urlRequests).toBe(0);

      const completions = prompt.messages.filter((message) =>
        message.method === "elicitation/complete"
      );
      expect(completions).toHaveLength(1);
      expect(completions[0]?.params).toEqual({
        elicitationId: direct.elicitationId,
      });

      const wire = readFileSync(wirePath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).message as Record<string, any>);
      const calls = wire.filter((message) => message.method === "tools/call");
      expect(calls).toHaveLength(2);
      expect(calls[1]?.id).not.toBe(calls[0]?.id);
      expect(calls[1]?.params?.inputResponses).toEqual({
        confirm: { action: "accept" },
      });
      // junket sends the spec's opaque string back as it came.
      expect(calls[1]?.params?.requestState).toEqual("opaque");
      expect(calls[1]?.params?.name).toBe(calls[0]?.params?.name);
      expect(calls[1]?.params?.arguments).toEqual(calls[0]?.params?.arguments);
      expect(turnRequests(fixture).every((request) =>
        !JSON.stringify(request.body).includes(targetUrl)
      )).toBe(true);
      expect(urlRequests).toBe(0);
    } finally {
      await client?.close();
      if (existsSync(pidPath)) await expectMcpProcessExited(pidPath);
      fixture.close();
      target.stop(true);
    }
  },
  TIMEOUT,
);

test(
  "negotiated legacy MCP form requests use the versioned direct adapter",
  async () => {
    const fixture = createConfiguredProviderFixture(selectRunThenAnswer(
      "select_legacy_form",
      "call_legacy_form",
      "legacy-form",
      "Legacy form elicitation complete",
    ));
    const legacy = startLegacyStreamableHttpFixture("2025-06-18", {
      mode: "elicitation_form",
    });
    const directRequests: Array<Record<string, any>> = [];
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: fixture.env,
      });
      await client.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: { elicitation: { form: {} } },
        },
        1,
      );
      const created = await client.request(
        "session/new",
        {
          cwd: fixture.workspace,
          mcpServers: [acpRemoteServer(
            "http",
            legacy.url,
            fixture.workspace,
          )],
        },
        2,
      ) as any;
      expect(created.error).toBeUndefined();
      await client.readLine();
      await client.request("session/set_mode", { modeId: "auto" }, 3);
      client.setElicitationHandler((params) => {
        directRequests.push(params);
        return { action: "accept", content: { confirmed: true } };
      });

      const prompt = await runPrompt(
        client,
        "Call the negotiated legacy MCP tool.",
        TIMEOUT,
      );
      expect(prompt.promptResult.result.stopReason).toBe("end_turn");
      expect(directRequests).toHaveLength(1);
      expect(directRequests[0]).toMatchObject({
        mode: "form",
        message: expect.stringContaining("MCP server fixture"),
        requestedSchema: {
          type: "object",
          properties: { confirmed: { type: "boolean" } },
          required: ["confirmed"],
        },
      });
      expect(legacy.elicitationResponses).toEqual([{
        jsonrpc: "2.0",
        id: 9001,
        result: { action: "accept", content: { confirmed: true } },
      }]);
      const initialize = legacy.requests.find((request) =>
        request.message?.method === "initialize"
      );
      expect(initialize?.message?.params?.protocolVersion).toBe("2025-11-25");
      expect(initialize?.message?.params?.capabilities?.elicitation).toEqual({
        form: {},
      });
      expect(legacy.requests.filter((request) =>
        request.message?.method === "tools/call"
      )).toHaveLength(1);
    } finally {
      await client?.close();
      fixture.close();
      legacy.stop();
    }
  },
  TIMEOUT,
);

test(
  `legacy URL completion is correlated from the notification listener to ACP`,
  async () => {
    const fixture = createConfiguredProviderFixture(selectRunThenAnswer(
      "select_legacy_url",
      "call_legacy_url",
      "legacy-url",
      "Legacy URL elicitation complete",
    ));
    let targetRequests = 0;
    const target = Bun.serve({
      port: 0,
      fetch() {
        targetRequests += 1;
        return new Response("legacy browser-only target");
      },
    });
    const targetUrl = `http://127.0.0.1:${target.port}/legacy-authorize`;
    const legacy = startLegacyStreamableHttpFixture("2025-11-25", {
      mode: "elicitation_url",
      elicitationUrl: targetUrl,
      manualUrlCompletion: true,
    });
    const directRequests: Array<Record<string, any>> = [];
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: fixture.env,
      });
      await client.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: { elicitation: { url: {} } },
        },
        1,
      );
      const created = await client.request(
        "session/new",
        {
          cwd: fixture.workspace,
          mcpServers: [acpRemoteServer(
            "http",
            legacy.url,
            fixture.workspace,
          )],
        },
        2,
      ) as any;
      expect(created.error).toBeUndefined();
      await client.readLine();
      await client.request("session/set_mode", { modeId: "auto" }, 3);
      client.setElicitationHandler((params) => {
        directRequests.push(params);
        return { action: "accept" };
      });

      const prompt = await runPrompt(
        client,
        "Call the negotiated legacy MCP URL tool.",
        TIMEOUT,
      );
      expect(prompt.promptResult.result.stopReason).toBe("end_turn");
      expect(directRequests).toHaveLength(1);
      const direct = directRequests[0]!;
      expect(direct).toMatchObject({
        mode: "url",
        url: targetUrl,
        message: expect.stringContaining("MCP server fixture"),
      });
      expect(direct.elicitationId).toMatch(/^fx-\d+$/);
      expect(legacy.elicitationResponses).toEqual([{
        jsonrpc: "2.0",
        id: 9001,
        result: { action: "accept" },
      }]);
      const completions = prompt.messages.filter((message) =>
        message.method === "elicitation/complete"
      );
      expect(completions).toHaveLength(0);

      legacy.sendUrlCompletion("unknown-legacy-url");
      legacy.sendUrlCompletion("legacy-url-1");
      legacy.sendUrlCompletion("legacy-url-1");
      const afterPrompt: any[] = [];
      while (!afterPrompt.some((message) =>
        message.method === "elicitation/complete"
      )) {
        afterPrompt.push(await client.readLine());
      }
      await waitForCondition(
        "late legacy completion frames",
        () => legacy.urlCompletionFramesSent === 3,
        TIMEOUT,
      );
      await Bun.sleep(50);
      afterPrompt.push(...client.drainBufferedMessages());
      const lateCompletions = afterPrompt.filter((message) =>
        message.method === "elicitation/complete"
      );
      expect(lateCompletions).toHaveLength(1);
      expect(lateCompletions[0]?.params).toEqual({
        elicitationId: direct.elicitationId,
      });
      expect(legacy.resumeCalls).toBe(1);
      expect(targetRequests).toBe(0);
      expect(turnRequests(fixture).every((request) =>
        !JSON.stringify(request.body).includes(targetUrl)
      )).toBe(true);
    } finally {
      await client?.close();
      fixture.close();
      legacy.stop();
      target.stop(true);
    }
  },
  TIMEOUT,
);

test(
  `legacy URL completion waits for ACP consent and publishes exactly once`,
  async () => {
    const fixture = createConfiguredProviderFixture(selectRunThenAnswer(
      "select_legacy_url_early",
      "call_legacy_url_early",
      "legacy-url-early",
      "Early legacy URL completion accepted",
    ));
    const legacy = startLegacyStreamableHttpFixture("2025-11-25", {
      mode: "elicitation_url",
      completeBeforeElicitationResponse: true,
    });
    let directRequestId: number | string | null = null;
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: fixture.env,
      });
      await client.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: { elicitation: { url: {} } },
        },
        1,
      );
      await client.request(
        "session/new",
        {
          cwd: fixture.workspace,
          mcpServers: [acpRemoteServer("http", legacy.url, fixture.workspace)],
        },
        2,
      );
      await client.readLine();
      await client.request("session/set_mode", { modeId: "auto" }, 3);
      client.setElicitationHandler((_, id) => {
        directRequestId = id;
        return undefined;
      });

      const promptId = 2711;
      sendPrompt(client, promptId, "Accept the early legacy URL completion.");
      const messages: any[] = [];
      while (directRequestId === null) messages.push(await client.readLine());
      await waitForCondition(
        "early legacy completion processing",
        () => legacy.urlCompletionFramesSent === 3,
        TIMEOUT,
      );
      await Bun.sleep(50);
      const beforeConsent = client.drainBufferedMessages();
      expect(beforeConsent.filter((message) =>
        message.method === "elicitation/complete"
      )).toHaveLength(0);

      client.send({
        jsonrpc: "2.0",
        id: directRequestId,
        result: { action: "accept" },
      });
      messages.push(...beforeConsent);
      let promptResult: any = null;
      const deadline = Date.now() + TIMEOUT;
      while (!promptResult && Date.now() < deadline) {
        const message = await client.readLine() as any;
        if (message.id === promptId && message.result) promptResult = message;
        else messages.push(message);
      }
      expect(promptResult?.result?.stopReason).toBe("end_turn");
      expect(messages.filter((message) =>
        message.method === "elicitation/complete"
      )).toHaveLength(1);
      expect(legacy.resumeCalls).toBe(1);
    } finally {
      await client?.close();
      fixture.close();
      legacy.stop();
    }
  },
  TIMEOUT,
);

test(
  "declined legacy URL consent suppresses an early completion",
  async () => {
    const fixture = createConfiguredProviderFixture(selectRunThenAnswer(
      "select_legacy_url_decline",
      "call_legacy_url_decline",
      "legacy-url-decline",
      "Early legacy URL completion declined",
    ));
    const legacy = startLegacyStreamableHttpFixture("2025-11-25", {
      mode: "elicitation_url",
      completeBeforeElicitationResponse: true,
    });
    let directRequestId: number | string | null = null;
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: fixture.env,
      });
      await client.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: { elicitation: { url: {} } },
        },
        1,
      );
      await client.request(
        "session/new",
        {
          cwd: fixture.workspace,
          mcpServers: [acpRemoteServer("http", legacy.url, fixture.workspace)],
        },
        2,
      );
      await client.readLine();
      await client.request("session/set_mode", { modeId: "auto" }, 3);
      client.setElicitationHandler((_, id) => {
        directRequestId = id;
        return undefined;
      });

      const promptId = 2712;
      sendPrompt(client, promptId, "Decline the early legacy URL completion.");
      const messages: any[] = [];
      while (directRequestId === null) messages.push(await client.readLine());
      await waitForCondition(
        "early legacy completion processing",
        () => legacy.urlCompletionFramesSent === 3,
        TIMEOUT,
      );
      await Bun.sleep(50);
      messages.push(...client.drainBufferedMessages());
      client.send({
        jsonrpc: "2.0",
        id: directRequestId,
        result: { action: "decline" },
      });
      let promptResult: any = null;
      const deadline = Date.now() + TIMEOUT;
      while (!promptResult && Date.now() < deadline) {
        const message = await client.readLine() as any;
        if (message.id === promptId && message.result) promptResult = message;
        else messages.push(message);
      }
      expect(promptResult?.result?.stopReason).toBe("end_turn");
      expect(messages.filter((message) =>
        message.method === "elicitation/complete"
      )).toHaveLength(0);
      expect(legacy.resumeCalls).toBe(1);
    } finally {
      await client?.close();
      fixture.close();
      legacy.stop();
    }
  },
  TIMEOUT,
);
