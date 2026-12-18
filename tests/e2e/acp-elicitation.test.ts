// e2e-matrix
// What a client that advertises no elicitation at all may ask for on a
// configured connection: an MCP server that ends a call asking for input the
// client cannot give, and the capability shapes junket accepts. `acp.test.ts`
// drove these on the retired gateway route; every claim is about ACP capability
// negotiation and MCP input requests, not about the model's route (D-20).
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, runPrompt } from "./fixtures/acp-client";
import { MCP_TOOL_NAME } from "./fixtures/acp-mcp";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
  toolResultText,
} from "./fixtures/chat-completions";
import { processAlive } from "./process-alive";

const TIMEOUT = 30_000;
const MCP_STDIO_FIXTURE = join(import.meta.dirname, "fixtures", "mcp-modern-stdio.mjs");
const UNANSWERABLE = "MCP server 'fixture' ended the call: the server asked for input junket can't give.";

/// The model reaches the supplied server through Junket's toolbox: select it,
/// run it, then answer. Auto mode's review and the title request are answered
/// first, so they never take a scripted step.
function selectRunThenAnswer(selectId: string, callId: string, text: string) {
  const steps = [
    ["toolbox", { open: MCP_TOOL_NAME }],
    ["toolbox", { run: MCP_TOOL_NAME, arguments: { text } }],
  ] as const;
  let step = 0;
  return (body: any) => {
    if (body.tools?.some((tool: any) => tool.function?.name === "permission_decision")) {
      return configuredToolCompletion(body.model, "permission_decision", { decision: "clear", rationale: "fixture review" });
    }
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    const next = steps[step];
    step += 1;
    if (next) return configuredToolCompletion(body.model, next[0], next[1], step === 1 ? selectId : callId);
    return configuredCompletion(body.model, "ACP MRTR boundary complete");
  };
}

test("ACP without elicitation capability returns input-required without a direct request", async () => {
  const fixture = createConfiguredProviderFixture(selectRunThenAnswer("select_mrtr", "call_mrtr", "acp"));
  const mcpPid = join(fixture.home, "mcp-mrtr.pid");
  const acp = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    await acp.request("initialize", { protocolVersion: 1 }, 1);
    const created = await acp.request(
      "session/new",
      {
        cwd: fixture.workspace,
        mcpServers: [acpStdioServer("unused", mcpPid, "mrtr_input_required")],
      },
      2,
    ) as any;
    expect(created.error).toBeUndefined();
    await acp.request("session/set_mode", { modeId: "auto" }, 3);

    const prompt = await runPrompt(acp, "Call the supplied MRTR MCP tool.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    // The editor can't answer questions, so the call fails and the model hears
    // why. The conversation's requests are the prompt's and one after each
    // toolbox call; the title and the review are not here.
    const requests = conversationRequests(fixture.requests);
    expect(requests).toHaveLength(3);
    expect(toolResultText(requests[2].body, "call_mrtr")).toContain(UNANSWERABLE);
    const failedUpdate = prompt.messages.find((message: any) =>
      message.params?.update?.toolCallId === "call_mrtr" &&
      message.params?.update?.status === "failed"
    );
    expect(acpContentText(failedUpdate?.params?.update?.content)).toContain(UNANSWERABLE);
    expect(prompt.messages.some((message: any) => message.method === "elicitation/create")).toBe(false);
    expect(acp.stderr).toBe("");
  } finally {
    await acp.close();
    if (existsSync(mcpPid)) await expectMcpProcessExited(mcpPid);
    fixture.close();
  }
}, TIMEOUT);

test("ACP never sends a URL mode the client did not advertise", async () => {
  const fixture = createConfiguredProviderFixture(selectRunThenAnswer("select_unadvertised", "call_unadvertised", "unadvertised"));
  const mcpPid = join(fixture.home, "mcp-unadvertised-url.pid");
  const directRequests: Array<Record<string, unknown>> = [];
  const acp = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    await acp.request(
      "initialize",
      { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } },
      1,
    );
    const created = await acp.request(
      "session/new",
      {
        cwd: fixture.workspace,
        mcpServers: [acpStdioServer("unused", mcpPid, "mrtr_url_required", {
          JUNKET_MCP_EXPECT_ELICITATION: "form",
        })],
      },
      2,
    ) as any;
    expect(created.error).toBeUndefined();
    await acp.request("session/set_mode", { modeId: "auto" }, 3);
    acp.setElicitationHandler((params) => {
      directRequests.push(params);
      return { action: "accept" };
    });

    const prompt = await runPrompt(acp, "Call the MCP tool without widening client capabilities.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    // The editor takes forms only, so a URL request fails the call and the model
    // hears why, with no direct request ever sent.
    const requests = conversationRequests(fixture.requests);
    expect(requests).toHaveLength(3);
    expect(toolResultText(requests[2].body, "call_unadvertised")).toContain(UNANSWERABLE);
    expect(directRequests).toHaveLength(0);
    const failedUpdate = prompt.messages.find((message: any) =>
      message.params?.update?.toolCallId === "call_unadvertised" &&
      message.params?.update?.status === "failed"
    );
    expect(acpContentText(failedUpdate?.params?.update?.content)).toContain(UNANSWERABLE);
    expect(acp.stderr).toBe("");
  } finally {
    await acp.close();
    if (existsSync(mcpPid)) await expectMcpProcessExited(mcpPid);
    fixture.close();
  }
}, TIMEOUT);

test("ACP form elicitation answers an MCP server's input request", async () => {
  const fixture = createConfiguredProviderFixture(selectRunThenAnswer("select_form", "call_form", "acp-form"));
  const mcpPid = join(fixture.home, "mcp-v2-form.pid");
  const wirePath = join(fixture.home, "mcp-v2-form.wire.jsonl");
  const directRequests: Array<Record<string, any>> = [];
  const acp = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    await acp.request(
      "initialize",
      { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } },
      1,
    );
    const created = await acp.request(
      "session/new",
      {
        cwd: fixture.workspace,
        _meta: { fx: { hooks: { captureContent: true } } },
        mcpServers: [acpStdioServer("unused", mcpPid, "mrtr_input_required", {
          JUNKET_MCP_WIRE_LOG: wirePath,
          JUNKET_MCP_EXPECT_ELICITATION: "form",
        })],
      },
      2,
    ) as any;
    expect(created.error).toBeUndefined();
    await acp.request("session/set_mode", { modeId: "auto" }, 3);
    acp.setElicitationHandler((params) => {
      directRequests.push(params);
      return { action: "accept", content: { confirmed: true } };
    });

    const prompt = await runPrompt(acp, "Call the supplied MRTR MCP tool and use the form response.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    expect(conversationRequests(fixture.requests)).toHaveLength(3);
    expect(directRequests).toHaveLength(1);
    const wait = acp.hookEvents.find(event => event.type === "wait.start");
    expect(wait.data).toMatchObject({ kind: "mcp_form", callId: "call_form", server: "fixture" });
    expect(acp.hookEvents.find(event => event.type === "wait.end").data).toMatchObject({ requestId: wait.data.requestId, outcome: "accepted" });
    expect(directRequests[0]).toMatchObject({
      toolCallId: "call_form",
      mode: "form",
      requestedSchema: { type: "object", properties: { confirmed: { type: "boolean" } } },
    });
    const calls = readFileSync(wirePath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).message as Record<string, any>)
      .filter((message) => message.method === "tools/call");
    expect(calls).toHaveLength(2);
    expect(calls[1]?.params?.inputResponses).toEqual({
      confirm: { action: "accept", content: { confirmed: true } },
    });
    expect(calls[1]?.params?.requestState).toBe("opaque");
    // A shared server hears the union of its sessions' question UIs, which the
    // owner declares as form and URL. A session that runs its own copy, as on a
    // home whose owner socket path is too long, declares only what this editor
    // did: form.
    expect([
      { elicitation: { form: {} } },
      { elicitation: { form: {}, url: {} } },
    ]).toContainEqual(calls[1]?.params?._meta?.["io.modelcontextprotocol/clientCapabilities"]);
    expect(acp.stderr).toBe("");
  } finally {
    await acp.close();
    if (existsSync(mcpPid)) await expectMcpProcessExited(mcpPid);
    fixture.close();
  }
}, TIMEOUT);

test("ACP capability shapes require explicit non-null modes", async () => {
  const cases = [
    { label: "null", clientCapabilities: { elicitation: null }, supportsForm: false },
    { label: "empty", clientCapabilities: { elicitation: {} }, supportsForm: false },
    { label: "null-modes", clientCapabilities: { elicitation: { form: null, url: null } }, supportsForm: false },
    { label: "both", clientCapabilities: { elicitation: { form: {}, url: {} } }, supportsForm: true },
  ] as const;

  for (const testCase of cases) {
    const fixture = createConfiguredProviderFixture(selectRunThenAnswer("select_cap", "call_cap", testCase.label));
    const mcpPid = join(fixture.home, `mcp-cap-${testCase.label}.pid`);
    const wirePath = join(fixture.home, `mcp-cap-${testCase.label}.wire.jsonl`);
    const directRequests: Array<Record<string, unknown>> = [];
    const acp = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    try {
      await acp.request(
        "initialize",
        { protocolVersion: 1, clientCapabilities: testCase.clientCapabilities },
        1,
      );
      const created = await acp.request(
        "session/new",
        {
          cwd: fixture.workspace,
          mcpServers: [acpStdioServer("unused", mcpPid, "mrtr_input_required", {
            JUNKET_MCP_WIRE_LOG: wirePath,
            JUNKET_MCP_EXPECT_ELICITATION: testCase.supportsForm ? "both" : "none",
          })],
        },
        2,
      ) as any;
      expect(created.error).toBeUndefined();
      await acp.request("session/set_mode", { modeId: "auto" }, 3);
      acp.setElicitationHandler((params) => {
        directRequests.push(params);
        return { action: "accept", content: { confirmed: true } };
      });

      const prompt = await runPrompt(acp, `Exercise ${testCase.label} ACP elicitation capabilities.`, TIMEOUT);
      expect(prompt.promptResult.result.stopReason).toBe("end_turn");
      expect(directRequests).toHaveLength(testCase.supportsForm ? 1 : 0);
      // Answered or not, the call's result goes back to the model.
      expect(conversationRequests(fixture.requests)).toHaveLength(3);
      const calls = readFileSync(wirePath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line).message)
        .filter((message) => message.method === "tools/call");
      expect(calls).toHaveLength(testCase.supportsForm ? 2 : 1);
      expect(acp.stderr).toBe("");
    } finally {
      await acp.close();
      if (existsSync(mcpPid)) await expectMcpProcessExited(mcpPid);
      fixture.close();
    }
  }
}, TIMEOUT);

test("ACP form elicitation resumes the exact modern MCP operation", async () => {
  const fixture = createConfiguredProviderFixture(selectRunThenAnswer("select_form", "call_form", "acp-form"));
  const mcpPid = join(fixture.home, "mcp-elicitation-form.pid");
  const wirePath = join(fixture.home, "mcp-elicitation-form.wire.jsonl");
  const directRequests: Array<Record<string, any>> = [];
  const acp = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    const initialized = await acp.request(
      "initialize",
      { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } },
      1,
    ) as any;
    expect(initialized.error).toBeUndefined();
    const created = await acp.request(
      "session/new",
      {
        cwd: fixture.workspace,
        _meta: { fx: { hooks: { captureContent: true } } },
        mcpServers: [acpStdioServer("unused", mcpPid, "mrtr_input_required", {
          JUNKET_MCP_WIRE_LOG: wirePath,
          JUNKET_MCP_EXPECT_ELICITATION: "form",
        })],
      },
      2,
    ) as any;
    expect(created.error).toBeUndefined();
    const sessionId = created.result.sessionId as string;
    await acp.request("session/set_mode", { modeId: "auto" }, 3);
    acp.setElicitationHandler((params, id) => {
      directRequests.push(params);
      if (typeof id === "number") {
        acp.send({
          jsonrpc: "2.0",
          id: id + 100_000,
          result: { action: "cancel" },
        });
      }
      queueMicrotask(() => acp.send({
        jsonrpc: "2.0",
        id,
        result: { action: "cancel" },
      }));
      return { action: "accept", content: { confirmed: true } };
    });

    const prompt = await runPrompt(acp, "Call the supplied MRTR MCP tool and use the form response.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    expect(conversationRequests(fixture.requests)).toHaveLength(3);
    expect(directRequests).toHaveLength(1);
    const wait = acp.hookEvents.find(event => event.type === "wait.start");
    expect(wait.data).toMatchObject({ kind: "mcp_form", callId: "call_form", server: "fixture" });
    expect(acp.hookEvents.find(event => event.type === "wait.end").data).toMatchObject({ requestId: wait.data.requestId, outcome: "accepted" });
    // One engine handle covers the call and its retry with the answer.
    const requests = acp.hookEvents.filter(event => event.type === "mcp.request");
    expect(requests).toHaveLength(1);
    expect(requests[0].data.requestIdKind).toBe("engine");
    expect(directRequests[0]).toMatchObject({
      sessionId,
      toolCallId: "call_form",
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: { confirmed: { type: "boolean" } },
        required: ["confirmed"],
        additionalProperties: false,
      },
    });
    expect(directRequests[0]?.message).toContain("MCP server fixture");
    expect(directRequests[0]?.elicitationId).toBeUndefined();

    const wire = readFileSync(wirePath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).message as Record<string, any>);
    const calls = wire.filter((message) => message.method === "tools/call");
    expect(calls).toHaveLength(2);
    expect(calls[1]?.id).not.toBe(calls[0]?.id);
    expect(calls[0]?.params?.inputResponses).toBeUndefined();
    expect(calls[1]?.params?.inputResponses).toEqual({
      confirm: { action: "accept", content: { confirmed: true } },
    });
    expect(calls[1]?.params?.requestState).toBe("opaque");
    expect(calls[1]?.params?.name).toBe(calls[0]?.params?.name);
    expect(calls[1]?.params?.arguments).toEqual(calls[0]?.params?.arguments);
    // A shared server hears the union of its sessions' question UIs: the owner
    // declares form and URL. A session that runs its own copy, as on a home
    // whose owner socket path is too long, declares only what this editor did:
    // form.
    expect([
      { elicitation: { form: {} } },
      { elicitation: { form: {}, url: {} } },
    ]).toContainEqual(calls[1]?.params?._meta?.[
      "io.modelcontextprotocol/clientCapabilities"
    ]);
    expect(acp.stderr).toBe("");
  } finally {
    await acp.close();
    if (existsSync(mcpPid)) await expectMcpProcessExited(mcpPid);
    fixture.close();
  }
}, TIMEOUT);

test("session cancellation interrupts a pending MCP elicitation", async () => {
  const fixture = createConfiguredProviderFixture(selectRunThenAnswer("select_cancelled_form", "call_cancelled_form", "cancelled-form"));
  const mcpPid = join(fixture.home, "mcp-elicitation-cancel.pid");
  const acp = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  let directRequestSeen = false;
  let elicitationRequestId: number | string | null = null;
  try {
    await acp.request(
      "initialize",
      { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } },
      1,
    );
    const created = await acp.request(
      "session/new",
      {
        cwd: fixture.workspace,
        mcpServers: [acpStdioServer("unused", mcpPid, "mrtr_input_required", {
          JUNKET_MCP_EXPECT_ELICITATION: "form",
        })],
      },
      2,
    ) as any;
    expect(created.error).toBeUndefined();
    const sessionId = created.result.sessionId as string;
    await acp.request("session/set_mode", { sessionId, modeId: "auto" }, 3);
    acp.setElicitationHandler((_params, id) => {
      directRequestSeen = true;
      elicitationRequestId = id;
      return undefined;
    });

    const promptId = 2713;
    const cancelId = 2714;
    sendPrompt(acp, promptId, "Cancel this pending MCP elicitation.");
    while (!directRequestSeen) await acp.readLine();
    acp.send({
      jsonrpc: "2.0",
      id: cancelId,
      method: "session/cancel",
      params: { sessionId },
    });

    const responses = new Map<number, any>();
    let requestCancellation: any = null;
    const deadline = Date.now() + 3_000;
    while ((responses.size < 2 || requestCancellation === null) && Date.now() < deadline) {
      let message: any;
      try {
        message = await acp.readLine(Math.max(100, deadline - Date.now()));
      } catch (error) {
        if (error instanceof AcpReadTimeoutError) break;
        throw error;
      }
      if (message.method === "$/cancel_request") requestCancellation = message;
      if (message.id === promptId || message.id === cancelId) {
        responses.set(message.id, message);
      }
    }
    expect(responses.get(cancelId)?.result).toBeNull();
    expect(responses.get(promptId)?.result?.stopReason).toBe("cancelled");
    expect(requestCancellation).toMatchObject({
      jsonrpc: "2.0",
      method: "$/cancel_request",
      params: { requestId: elicitationRequestId },
    });
    expect(acp.stderr).toBe("");
  } finally {
    await acp.close();
    if (existsSync(mcpPid)) await expectMcpProcessExited(mcpPid);
    fixture.close();
  }
}, TIMEOUT);

function sendPrompt(client: AcpClient, id: number, text: string): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { prompt: [{ type: "text", text }] },
  });
}

function conversationRequests(requests: Array<{ body: any }>) {
  const isReview = (body: any) => body?.tools?.some((tool: any) => tool.function?.name === "permission_decision");
  return requests.filter(entry => (entry.body?.messages?.length ?? 0) > 1 && !isReview(entry.body));
}

function acpContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(acpContentText).join("");
  if (content && typeof content === "object") {
    const value = content as Record<string, unknown>;
    return [acpContentText(value.text), acpContentText(value.value), acpContentText(value.content)].join("");
  }
  return "";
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
