// e2e-matrix
// MCP servers may write a protocol key with a JSON escape (mode becomes
// m\u006fde): junket decodes it, so every row asks the same question and ends
// the same way as its plain row, and an escaped isError still fails the call
// and reaches the model as true. `acp.test.ts` drove these on the retired
// gateway route; every claim is about junket's JSON key reader and tool result
// projection, not the model's route (D-20).
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
import { MCP_TOOL_NAME } from "./fixtures/acp-mcp";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
  toolResultText,
} from "./fixtures/chat-completions";
import { processAlive } from "./process-alive";

const LIVE_TIMEOUT = 120_000;
const MCP_STDIO_FIXTURE = join(import.meta.dirname, "fixtures", "mcp-modern-stdio.mjs");
const MCP_LEGACY_STDIO_FIXTURE = join(import.meta.dirname, "fixtures", "mcp-legacy-stdio.mjs");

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

async function expectMcpProcessExited(pidPath: string): Promise<void> {
  const pid = Number(readFileSync(pidPath, "utf8").trim());
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return;
    await Bun.sleep(20);
  }
  throw new Error(`MCP process ${pid} did not exit`);
}

/** The `tool_call_update`s a prompt sent for one call. */
function reportUpdatesFor(messages: any[], callId: string): any[] {
  return messages.filter((message: any) =>
    message.method === "session/update" &&
    message.params?.update?.sessionUpdate === "tool_call_update" &&
    message.params.update.toolCallId === callId);
}

/**
 * Runs one MCP server through junket as an ACP agent, with some of the server's keys written with an escape
 * (`JUNKET_MCP_ESCAPE_KEYS`: mode becomes m\u006fde). The client answers what it is asked, as a user would.
 */
async function driveEscapedKeys(opts: {
  fixture: "modern" | "legacy";
  mode: string;
  keys: string[];
  capabilities: Record<string, unknown>;
  /** How long to wait for the prompt to end, 20 seconds by default. */
  wait?: number;
}) {
  const fixture = createConfiguredProviderFixture(scripted([
    (model: string) => configuredToolCompletion(model, "toolbox", { open: MCP_TOOL_NAME }, "select_escaped"),
    (model: string) => configuredToolCompletion(model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "escaped-keys" } }, "call_escaped"),
    (model: string) => configuredCompletion(model, "ACP escaped keys complete"),
  ]));
  const pidPath = join(fixture.home, "mcp-escaped-keys.pid");
  const wirePath = join(fixture.home, "mcp-escaped-keys.wire.jsonl");
  const tracePath = join(fixture.home, "trace.log");
  const shown: Array<Record<string, any>> = [];
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({
      cwd: fixture.workspace,
      env: { ...fixture.env, JUNKET_TRACE_LOG: tracePath, JUNKET_TRACE_SCOPES: "mcp" },
    });
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: { elicitation: opts.capabilities } }, 1);
    const escape = opts.keys.length > 0 ? { JUNKET_MCP_ESCAPE_KEYS: opts.keys.join(",") } : {};
    const declared = "form" in opts.capabilities && "url" in opts.capabilities ? "both" : "form" in opts.capabilities ? "form" : "url" in opts.capabilities ? "url" : "none";
    const server = opts.fixture === "modern"
      ? acpStdioServer("unused", pidPath, opts.mode, { JUNKET_MCP_WIRE_LOG: wirePath, JUNKET_MCP_EXPECT_ELICITATION: declared, ...escape })
      : {
        name: "fixture",
        command: process.execPath,
        args: [MCP_LEGACY_STDIO_FIXTURE],
        env: Object.entries({
          JUNKET_MCP_RESULT_TEXT: "unused",
          JUNKET_MCP_PID_PATH: pidPath,
          JUNKET_MCP_MODE: opts.mode,
          JUNKET_MCP_LEGACY_VERSION: "2025-11-25",
          JUNKET_MCP_LEGACY_DISCOVERY_METHOD_NOT_FOUND: "1",
          JUNKET_MCP_WIRE_LOG: wirePath,
          ...(declared === "form" ? { JUNKET_MCP_ALLOW_FORM_ONLY: "1" } : {}),
          ...escape,
        }).map(([name, value]) => ({ name, value })),
      };
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [server] }, 2) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    client.setElicitationHandler((params) => {
      shown.push(params);
      if (params.mode === "url") return { action: "accept" };
      const properties = params.requestedSchema?.properties ?? {};
      return { action: "accept", content: "choice" in properties ? { choice: properties.choice.enum[0] } : { confirmed: true } };
    });
    let ended = true;
    let endError = "";
    let alive = true;
    let messages: any[] = [];
    try {
      messages = (await runPrompt(client, "Call the supplied MCP tool.", opts.wait ?? 20_000)).messages;
    } catch (error) {
      ended = false;
      endError = error instanceof Error ? error.message : String(error);
    }
    alive = client.isRunning();
    const trace = (existsSync(tracePath) ? readFileSync(tracePath, "utf8") : "").split("\n").filter(Boolean);
    const wire = (existsSync(wirePath) ? readFileSync(wirePath, "utf8") : "")
      .trim().split("\n").filter(Boolean).map((line) => JSON.parse(line).message as Record<string, any>);
    const statuses = reportUpdatesFor(messages, "call_escaped").map((update: any) => update.params.update.status);
    let toolText = "";
    try {
      const turns = turnRequests(fixture);
      toolText = toolResultText(turns[2]!.body, "call_escaped");
    } catch {
      toolText = "";
    }
    return { shown, ended, endError, alive, statuses, trace, wire, toolText };
  } finally {
    await client?.close();
    if (existsSync(pidPath)) await expectMcpProcessExited(pidPath);
    fixture.close();
  }
}

// A server may write a protocol key with a JSON escape (m\u006fde). The engine decodes it, as core and the ACP
// projection do with std.json, so every row below must come out as its plain row does: what the person is asked,
// and how the call ends. An escaped key must never turn into a prompt the server did not mean, or skip one.
const ESCAPED_KEY_CASES: Array<[label: string, probe: Parameters<typeof driveEscapedKeys>[0], asked: Array<[string, string | null]>, ended: string]> = [
  ["a URL question, plain", { fixture: "modern", mode: "mrtr_url_required", keys: [], capabilities: { url: {} } }, [["url", "https://example.test/connect"]], "completed"],
  ["a URL question with mode escaped", { fixture: "modern", mode: "mrtr_url_required", keys: ["mode"], capabilities: { url: {} } }, [["url", "https://example.test/connect"]], "completed"],
  ["a URL question with url escaped", { fixture: "modern", mode: "mrtr_url_required", keys: ["url"], capabilities: { url: {} } }, [["url", "https://example.test/connect"]], "completed"],
  ["a URL question with mode and url escaped", { fixture: "modern", mode: "mrtr_url_required", keys: ["mode", "url"], capabilities: { url: {} } }, [["url", "https://example.test/connect"]], "completed"],
  ["a URL question to a client that takes forms only, plain", { fixture: "modern", mode: "mrtr_url_required", keys: [], capabilities: { form: {} } }, [], "the server asked for input junket can't give."],
  ["a URL question to a client that takes forms only, mode escaped", { fixture: "modern", mode: "mrtr_url_required", keys: ["mode"], capabilities: { form: {} } }, [], "the server asked for input junket can't give."],
  ["a form, plain", { fixture: "modern", mode: "mrtr_input_required", keys: [], capabilities: { form: {} } }, [["form", null]], "completed"],
  ["a form with requestedSchema escaped", { fixture: "modern", mode: "mrtr_input_required", keys: ["requestedSchema"], capabilities: { form: {} } }, [["form", null]], "completed"],
  ["a 2025 URL question, plain", { fixture: "legacy", mode: "url_required_error", keys: [], capabilities: { form: {}, url: {} } }, [["url", "https://example.test/authorize"]], "held"],
  ["a 2025 URL question with mode escaped", { fixture: "legacy", mode: "url_required_error", keys: ["mode"], capabilities: { form: {}, url: {} } }, [["url", "https://example.test/authorize"]], "held"],
  ["a 2025 URL question with url escaped", { fixture: "legacy", mode: "url_required_error", keys: ["url"], capabilities: { form: {}, url: {} } }, [["url", "https://example.test/authorize"]], "held"],
  ["a 2025 URL question with elicitationId escaped", { fixture: "legacy", mode: "url_required_error", keys: ["elicitationId"], capabilities: { form: {}, url: {} } }, [["url", "https://example.test/authorize"]], "held"],
  ["a 2025 form, plain", { fixture: "legacy", mode: "direct_form", keys: [], capabilities: { form: {}, url: {} } }, [["form", null]], "completed"],
  ["a 2025 form with mode escaped", { fixture: "legacy", mode: "direct_form", keys: ["mode"], capabilities: { form: {}, url: {} } }, [["form", null]], "completed"],
  ["a 2025 URL question to a client that takes forms only, plain", { fixture: "legacy", mode: "url_required_error", keys: [], capabilities: { form: {} } }, [], "MCP protocol error -32042: URL elicitation required"],
  ["a 2025 URL question to a client that takes forms only, mode escaped", { fixture: "legacy", mode: "url_required_error", keys: ["mode"], capabilities: { form: {} } }, [], "MCP protocol error -32042: URL elicitation required"],
  ["a 2025 form with requestedSchema escaped", { fixture: "legacy", mode: "direct_form", keys: ["requestedSchema"], capabilities: { form: {}, url: {} } }, [["form", null]], "completed"],
];

test(
  "ACP asks about a URL or a form the same way whether the server writes a key plain or with an escape",
  async () => {
    for (const [label, probe, asked, ended] of ESCAPED_KEY_CASES) {
      // A held call never ends, so the wait is short: the question reaches the client within a second or two.
      const run = await driveEscapedKeys({ ...probe, wait: ended === "held" ? 6_000 : undefined });
      try {
        expect(run.shown.map((request) => [request.mode, request.url ?? null])).toEqual(asked);
        if (ended === "completed") expect(run.statuses.at(-1)).toBe("completed");
        else if (ended === "held") {
          // Held for the whole wait, not ended by a crash or an error: the wait ran out (the client's read
          // or the prompt timed out), the server was called once and never cancelled, and the trace holds no
          // refusal of the question or of its answer.
          expect(run.ended).toBe(false);
          expect(run.endError).toMatch(/^ACP (readLine timeout|prompt timed out)/);
          // A crash of junket can end the wait the same way, so the process must still be there.
          expect(run.alive).toBe(true);
          expect(run.wire.filter((message) => message.method === "tools/call")).toHaveLength(1);
          expect(run.wire.find((message) => message.method === "notifications/cancelled")).toBeUndefined();
          expect(run.trace.join("\n")).not.toMatch(/MCP question not answered|MCP answer not sent|MCP elicitation answer (not sent|dropped)|answered cancel|answered decline/);
        }
        else if (ended === "failed") expect(run.statuses.at(-1)).toBe("failed");
        else {
          expect(run.statuses.at(-1)).toBe("failed");
          expect(run.toolText).toContain(ended);
        }
      } catch (error) {
        throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  },
  600_000,
);

// A tool result that says isError with an escape is still the server saying so. junket reports what the server said.
test(
  "ACP reports a tool result whose isError is written with an escape as failed, with isError true to the model",
  async () => {
    const plain = await driveEscapedKeys({ fixture: "modern", mode: "tool_failure", keys: [], capabilities: {} });
    expect(plain.statuses.at(-1)).toBe("failed");
    expect(plain.toolText).toContain('"isError":true');
    const escaped = await driveEscapedKeys({ fixture: "modern", mode: "tool_failure", keys: ["isError"], capabilities: {} });
    expect(escaped.statuses.at(-1)).toBe("failed");
    expect(escaped.toolText).toContain('"isError":true');
  },
  LIVE_TIMEOUT,
);
