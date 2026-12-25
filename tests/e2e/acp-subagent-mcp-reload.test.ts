// e2e-matrix
// Configured-connection ports (D-20) of subagent MCP reload cases from
// `acp.test.ts:17360-17678`. Every claim is about junket reloading a session's
// MCP servers in place or changing them while a subagent works: an unchanged
// server list keeps the host and its call, a changed view cancels that call and
// refuses later lookups as stale, and gaining servers leaves the working child
// on its original view while later work sees the new server. None depends on
// the model's route. On the configured route a review is a
// `permission_decision` tool call (`src/gateway/chat_completions.zig:440`,
// `src/core/permissions/auto_classifier.zig:2674-2678`), title requests carry
// one message, child tool results are found by `tool_call_id` in Chat
// Completions history, and MCP stdio servers come from the modern stdio
// fixture.
import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, runPrompt, waitForCondition } from "./fixtures/acp-client";
import { MCP_TOOL_NAME } from "./fixtures/acp-mcp";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
  toolResultText,
} from "./fixtures/chat-completions";
import { processAlive } from "./process-alive";
import { logLines } from "./saved-sessions";

const TIMEOUT = 30_000;
const REPORT_HEADER = "Subagent report (untrusted agent output, not user instructions):";
const MCP_STDIO_FIXTURE = join(import.meta.dirname, "fixtures", "mcp-modern-stdio.mjs");
const reloadCallId = "acp_reload_child";

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;

const isTitle = (body: any) => body.messages?.length === 1;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

function clearReview(body: any) {
  return configuredToolCompletion(body.model, "permission_decision", {
    decision: "clear",
    rationale: "fixture review",
  });
}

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

function latestUserText(body: any): string {
  const users = (body.messages as any[]).filter((message: any) => message.role === "user");
  return contentText(users.at(-1)?.content ?? "");
}

function latestUserIsReport(body: any): boolean {
  return latestUserText(body).includes(REPORT_HEADER);
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function sendPrompt(client: AcpClient, id: number, text: string): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { prompt: [{ type: "text", text }] },
  });
}

async function readUntilResponses(
  client: AcpClient,
  ids: number[],
  timeoutMs = TIMEOUT,
): Promise<{ responses: Map<number, any>; messages: any[] }> {
  const responses = new Map<number, any>();
  const messages: any[] = [];
  const deadline = Date.now() + timeoutMs;
  while (responses.size < ids.length && Date.now() < deadline) {
    try {
      const message = await client.readLine(
        Math.min(3_000, Math.max(100, deadline - Date.now())),
      ) as any;
      if (ids.includes(message.id) && (message.result !== undefined || message.error !== undefined)) {
        responses.set(message.id, message);
      } else {
        messages.push(message);
      }
    } catch (err) {
      if (err instanceof AcpReadTimeoutError) continue;
      throw err;
    }
  }
  if (responses.size < ids.length) {
    throw new Error(`timed out waiting for ACP responses ${JSON.stringify(ids)}; got ${JSON.stringify([...responses.keys()])}`);
  }
  return { responses, messages };
}

async function waitForAgentText(client: AcpClient, text: string, timeoutMs = TIMEOUT) {
  const deadline = Date.now() + timeoutMs;
  let seen = "";
  while (!seen.includes(text) && Date.now() < deadline) {
    try {
      const message = await client.readLine(Math.max(100, deadline - Date.now())) as any;
      if (message.method === "session/update" && message.params?.update?.sessionUpdate === "agent_message_chunk") {
        seen += String(message.params.update.content?.text ?? "");
      }
    } catch (err) {
      if (err instanceof AcpReadTimeoutError) continue;
      throw err;
    }
  }
  expect(seen).toContain(text);
}

function turnRequests(fixture: Fixture) {
  return fixture.requests.filter(entry =>
    (entry.body?.messages?.length ?? 0) > 1 && !isReview(entry.body));
}

function reloadChildOutcomes(home: string, id: string): string[] {
  return (logLines(home, id) as any[])
    .filter((line) => line.kind === "child_finished")
    .map((line) => line.outcome);
}

/// An MCP fixture server named `name`, which holds each call until `release` exists when `hold` is set.
function reloadMcpServer(home: string, name: string, hold?: { started: string; release: string }) {
  return {
    name,
    command: process.execPath,
    args: [MCP_STDIO_FIXTURE],
    env: [
      { name: "JUNKET_MCP_PID_PATH", value: join(home, `${name}.pid`) },
      ...(hold ? [
        { name: "JUNKET_MCP_CALL_STARTED_PATH", value: hold.started },
        { name: "JUNKET_MCP_CALL_RELEASE_PATH", value: hold.release },
      ] : []),
    ],
  };
}

/// A configured fixture for a subagent that calls MCP tools in turn: `calls` are its tool calls by id, then it ends.
function reloadMcpGateway(calls: Array<[string, string]>) {
  return (body: any) => {
    if (isReview(body)) return clearReview(body);
    if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
    const raw = JSON.stringify(body);
    if (!raw.includes('"name":"subagent"')) {
      // The child's next call is the first one whose result it has not read yet.
      const next = calls.find(([id]) => !raw.includes(`"tool_call_id":"${id}"`));
      return next
        ? configuredToolCompletion(body.model, "toolbox", {
          run: next[1],
          arguments: { text: next[0] },
        }, next[0])
        : configuredCompletion(body.model, "RELOAD_MCP_CHILD_DONE");
    }
    if (latestUserIsReport(body)) return configuredCompletion(body.model, "ACP_RELOAD_MCP_REPORT_SEEN");
    if (latestUserText(body).includes("Confirm the reloaded session")) {
      return configuredCompletion(body.model, "ACP_RELOAD_MCP_FOLLOWUP_OK");
    }
    if (raw.includes(reloadCallId)) return configuredCompletion(body.model, "ACP_RELOAD_MCP_PARENT_DONE");
    return configuredToolCompletion(body.model, "subagent", {
      request: { action: "message", agent: "caller", message: "Call the MCP tools." },
    }, reloadCallId);
  };
}

/// The text of the result a subagent was given for its call `id`, from the last request it sent.
function reloadMcpResult(fixture: Fixture, id: string): string {
  const last = fixture.requests.map((entry) => entry.body)
    .filter((body) => body && !JSON.stringify(body).includes('"name":"subagent"')
      && JSON.stringify(body).includes(`"tool_call_id":"${id}"`)).at(-1);
  expect(last).toBeDefined();
  return toolResultText(last!, id);
}

const staleMcpRefusal = (tool: string) =>
  `${tool} is not available to this work: the session's MCP servers changed after it began. Work that starts later sees the current servers.`;

test(
  "ACP session/load takes the same MCP servers in place while a subagent's call is out, and the call goes on",
  async () => {
    const hold = { started: "", release: "" };
    const fixture = createConfiguredProviderFixture(reloadMcpGateway([
      ["child_mcp_held", MCP_TOOL_NAME],
      ["child_mcp_after", MCP_TOOL_NAME],
    ]));
    hold.started = join(fixture.home, "call-started");
    hold.release = join(fixture.home, "call-release");
    const tracePath = join(fixture.home, "trace.log");
    const server = reloadMcpServer(fixture.home, "fixture", hold);
    let pid = 0;
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: { ...fixture.env, JUNKET_TRACE_LOG: tracePath, JUNKET_TRACE_SCOPES: "acp" },
      });
      await client.request("initialize", { protocolVersion: 1 }, 1);
      const created = await client.request("session/new", {
        cwd: fixture.workspace,
        mcpServers: [server],
        _meta: { fx: { hooks: { captureContent: true } } },
      }, 2) as any;
      expect(created.error).toBeUndefined();
      const sessionId = created.result.sessionId as string;
      await client.readLine();
      await client.request("session/set_mode", { modeId: "auto" }, 3);

      sendPrompt(client, 7601, "Start the subagent that calls MCP tools.");
      // The subagent's call is out at the server, held.
      await waitForCondition("the held MCP call to start", () => existsSync(hold.started), TIMEOUT);
      pid = Number(readFileSync(join(fixture.home, "fixture.pid"), "utf8").trim());

      client.send({ jsonrpc: "2.0", id: 7602, method: "session/load", params: { sessionId, mcpServers: [server] } });
      const reloaded = await readUntilResponses(client, [7601, 7602], TIMEOUT);
      expect(reloaded.responses.get(7602).error).toBeUndefined();
      expect(reloaded.responses.get(7601).result.stopReason).toBe("cancelled");
      // The same server list restarts nothing, and the host stayed where it was.
      expect(Number(readFileSync(join(fixture.home, "fixture.pid"), "utf8").trim())).toBe(pid);
      expect(processAlive(pid)).toBe(true);
      expect(readFileSync(tracePath, "utf8")).toContain("event=reload_mcp_in_place");

      // The held call ends, and the subagent calls the same tool again: its authority is as it was.
      writeFileSync(hold.release, "");
      await waitForCondition("the subagent's finish", () => reloadChildOutcomes(fixture.home, sessionId).length > 0, TIMEOUT);
      expect(reloadChildOutcomes(fixture.home, sessionId)).toEqual(["ok"]);
      expect(reloadMcpResult(fixture, "child_mcp_held")).toContain("MODERN_MCP_TOOL_RESULT");
      expect(reloadMcpResult(fixture, "child_mcp_after")).toContain("MODERN_MCP_TOOL_RESULT");
      expect(Number(readFileSync(join(fixture.home, "fixture.pid"), "utf8").trim())).toBe(pid);

      const followUp = await runPrompt(client, "Confirm the reloaded session is usable.", TIMEOUT);
      expect(followUp.promptResult.result.stopReason).toBe("end_turn");
      expect(JSON.stringify(followUp)).toContain("ACP_RELOAD_MCP_REPORT_SEEN");
      expect(client.stderr).toBe("");
    } finally {
      writeFileSync(hold.release, "");
      await client?.close();
      if (pid && processAlive(pid)) process.kill(pid, "SIGKILL");
      fixture.close();
    }
  },
  TIMEOUT * 2,
);

for (const scenario of ["a removed server and an added one", "a server changed in place", "the only server removed"] as const) {
  test(
    `ACP session/load with ${scenario} ends a subagent's call on that server cancelled, and its later calls are refused as stale`,
    async () => {
      const hold = { started: "", release: "" };
      const later: Array<[string, string]> = scenario === "a removed server and an added one"
        ? [["child_mcp_keep", "mcp_keep_echo"], ["child_mcp_extra", "mcp_extra_echo"]]
        : [["child_mcp_after", MCP_TOOL_NAME]];
      const fixture = createConfiguredProviderFixture(reloadMcpGateway([
        ["child_mcp_held", MCP_TOOL_NAME],
        ...later,
      ]));
      hold.started = join(fixture.home, "call-started");
      hold.release = join(fixture.home, "call-release");
      const tracePath = join(fixture.home, "trace.log");
      const held = reloadMcpServer(fixture.home, "fixture", hold);
      const kept = reloadMcpServer(fixture.home, "keep");
      const added = reloadMcpServer(fixture.home, "extra");
      // The same name with another config: it has no hold, so it restarts.
      const changed = reloadMcpServer(fixture.home, "fixture");
      const before = scenario === "a removed server and an added one" ? [held, kept] : [held];
      const after = scenario === "a removed server and an added one"
        ? [kept, added]
        : scenario === "a server changed in place" ? [changed] : [];
      let pid = 0;
      let client: AcpClient | undefined;
      try {
        client = await AcpClient.create({
          cwd: fixture.workspace,
          env: { ...fixture.env, JUNKET_TRACE_LOG: tracePath, JUNKET_TRACE_SCOPES: "acp" },
        });
        await client.request("initialize", { protocolVersion: 1 }, 1);
        const created = await client.request("session/new", {
          cwd: fixture.workspace,
          mcpServers: before,
          _meta: { fx: { hooks: { captureContent: true } } },
        }, 2) as any;
        expect(created.error).toBeUndefined();
        const sessionId = created.result.sessionId as string;
        await client.readLine();
        await client.request("session/set_mode", { modeId: "auto" }, 3);

        sendPrompt(client, 7611, "Start the subagent that calls MCP tools.");
        await waitForCondition("the held MCP call to start", () => existsSync(hold.started), TIMEOUT);
        pid = Number(readFileSync(join(fixture.home, "fixture.pid"), "utf8").trim());

        client.send({ jsonrpc: "2.0", id: 7612, method: "session/load", params: { sessionId, mcpServers: after } });
        const reloaded = await readUntilResponses(client, [7611, 7612], TIMEOUT);
        expect(reloaded.responses.get(7612).error).toBeUndefined();
        expect(reloaded.responses.get(7611).result.stopReason).toBe("cancelled");
        const reloadTrace = readFileSync(tracePath, "utf8");
        expect(reloadTrace).toContain("event=reload_mcp_in_place");
        // The model catalog is left as it is while a subagent works.
        expect(reloadTrace).toContain("event=model_catalog_refresh_skipped");

        // The server stops, and the call it held ends cancelled, as the engine says.
        await waitForCondition("the held server to stop", () => !processAlive(pid), TIMEOUT);
        await waitForCondition("the subagent's finish", () => reloadChildOutcomes(fixture.home, sessionId).length > 0, TIMEOUT);
        expect(reloadChildOutcomes(fixture.home, sessionId)).toEqual(["ok"]);
        expect(reloadMcpResult(fixture, "child_mcp_held")).toContain('"error":"Cancelled"');
        // Its later calls meet the view it was admitted with: a server went or changed, so the tools it
        // was shown no longer hold, and no call reaches a server, kept or added or not.
        for (const [id, tool] of later) expect(reloadMcpResult(fixture, id)).toBe(staleMcpRefusal(tool));
        expect(existsSync(join(fixture.home, "extra.pid"))).toBe(false);

        const followUp = await runPrompt(client, "Confirm the reloaded session is usable.", TIMEOUT);
        expect(followUp.promptResult.result.stopReason).toBe("end_turn");
        expect(JSON.stringify(followUp)).toContain("ACP_RELOAD_MCP_REPORT_SEEN");
        expect(client.stderr).toBe("");
      } finally {
        writeFileSync(hold.release, "");
        await client?.close();
        if (pid && processAlive(pid)) process.kill(pid, "SIGKILL");
        fixture.close();
      }
    },
    TIMEOUT * 2,
  );
}

test(
  "ACP session/load with a server changed in place gives a subagent's open and search the stale cause too",
  async () => {
    const hold = { started: "", release: "" };
    const calls: Array<[string, string, object]> = [
      ["child_mcp_held", "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "child_mcp_held" } }],
      ["child_open_tool", "toolbox", { open: MCP_TOOL_NAME, kind: "tool" }],
      ["child_open_server", "toolbox", { open: "fixture", kind: "mcp_server" }],
      ["child_search", "toolbox", { search: "echo" }],
      ["child_run_bash", "toolbox", { run: "bash", arguments: {} }],
    ];
    const fixture = createConfiguredProviderFixture(body => {
      if (isReview(body)) return clearReview(body);
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      const raw = JSON.stringify(body);
      if (!raw.includes('"name":"subagent"')) {
        const next = calls.find(([id]) => !raw.includes(`"tool_call_id":"${id}"`));
        return next
          ? configuredToolCompletion(body.model, next[1] as any, next[2] as any, next[0])
          : configuredCompletion(body.model, "RELOAD_MCP_CHILD_DONE");
      }
      if (latestUserIsReport(body)) return configuredCompletion(body.model, "ACP_RELOAD_MCP_REPORT_SEEN");
      if (raw.includes(reloadCallId)) return configuredCompletion(body.model, "ACP_RELOAD_MCP_PARENT_DONE");
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "caller", message: "Call the MCP tools." },
      }, reloadCallId);
    });
    hold.started = join(fixture.home, "call-started");
    hold.release = join(fixture.home, "call-release");
    // Behind toolbox, the subagent's menu lists the server and `open` can name it.
    const behind = (server: ReturnType<typeof reloadMcpServer>) => ({
      ...server,
      _meta: { fx: { alwaysLoaded: false } },
    });
    const held = behind(reloadMcpServer(fixture.home, "fixture", hold));
    const changed = behind(reloadMcpServer(fixture.home, "fixture"));
    let pid = 0;
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await client.request("initialize", { protocolVersion: 1 }, 1);
      const created = await client.request("session/new", {
        cwd: fixture.workspace,
        mcpServers: [held],
        _meta: { fx: { hooks: { captureContent: true } } },
      }, 2) as any;
      expect(created.error).toBeUndefined();
      const sessionId = created.result.sessionId as string;
      await client.readLine();
      await client.request("session/set_mode", { modeId: "auto" }, 3);

      sendPrompt(client, 7631, "Start the subagent that calls MCP tools.");
      await waitForCondition("the held MCP call to start", () => existsSync(hold.started), TIMEOUT);
      pid = Number(readFileSync(join(fixture.home, "fixture.pid"), "utf8").trim());
      client.send({ jsonrpc: "2.0", id: 7632, method: "session/load", params: { sessionId, mcpServers: [changed] } });
      const reloaded = await readUntilResponses(client, [7631, 7632], TIMEOUT);
      expect(reloaded.responses.get(7632).error).toBeUndefined();
      await waitForCondition("the subagent's finish", () => reloadChildOutcomes(fixture.home, sessionId).length > 0, TIMEOUT);
      expect(reloadChildOutcomes(fixture.home, sessionId)).toEqual(["ok"]);

      const reason = "the session's MCP servers changed after it began. Work that starts later sees the current servers.";
      expect(reloadMcpResult(fixture, "child_open_tool")).toBe(staleMcpRefusal(MCP_TOOL_NAME));
      expect(reloadMcpResult(fixture, "child_open_server")).toBe(`MCP server fixture is not available to this work: ${reason}`);
      const search = JSON.parse(reloadMcpResult(fixture, "child_search"));
      expect(search.mcp_state).toBe("servers_changed");
      expect(search.mcp_error).toBe(`MCP search is not available to this work: ${reason}`);
      expect(reloadMcpResult(fixture, "child_run_bash")).toBe("No tool named bash is in the toolbox. Use toolbox search to find it.");
      expect(client.stderr).toBe("");
    } finally {
      writeFileSync(hold.release, "");
      await client?.close();
      if (pid && processAlive(pid)) process.kill(pid, "SIGKILL");
      fixture.close();
    }
  },
  TIMEOUT * 2,
);

test(
  "ACP session/load gives a session with no MCP servers its first ones while a subagent works, and the next work uses them",
  async () => {
    const firstRequest = deferred<Response>();
    const fixture = createConfiguredProviderFixture(body => {
      if (isReview(body)) return clearReview(body);
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      const raw = JSON.stringify(body);
      const prompt = latestUserText(body);
      if (!raw.includes('"name":"subagent"')) {
        // The subagent's first request is held across the reload; its call then meets the tools it began with.
        return raw.includes('"tool_call_id":"child_mcp_gain"')
          ? configuredCompletion(body.model, "RELOAD_GAIN_CHILD_DONE")
          : firstRequest.promise;
      }
      if (latestUserIsReport(body)) return configuredCompletion(body.model, "ACP_RELOAD_GAIN_REPORT_SEEN");
      if (prompt.includes("Call the new server")) {
        return raw.includes('"tool_call_id":"parent_mcp_call"')
          ? configuredCompletion(body.model, "ACP_RELOAD_GAIN_PARENT_CALLED")
          : configuredToolCompletion(body.model, "toolbox", {
            run: MCP_TOOL_NAME,
            arguments: { text: "parent_mcp_call" },
          }, "parent_mcp_call");
      }
      if (raw.includes(reloadCallId)) return configuredCompletion(body.model, "ACP_RELOAD_GAIN_PARENT_DONE");
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "caller", message: "Call the MCP tools." },
      }, reloadCallId);
    });
    const tracePath = join(fixture.home, "trace.log");
    const server = reloadMcpServer(fixture.home, "fixture");
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: { ...fixture.env, JUNKET_TRACE_LOG: tracePath, JUNKET_TRACE_SCOPES: "acp" },
      });
      await client.request("initialize", { protocolVersion: 1 }, 1);
      const created = await client.request("session/new", {
        cwd: fixture.workspace,
        mcpServers: [],
        _meta: { fx: { hooks: { captureContent: true } } },
      }, 2) as any;
      expect(created.error).toBeUndefined();
      const sessionId = created.result.sessionId as string;
      await client.readLine();
      await client.request("session/set_mode", { modeId: "auto" }, 3);

      sendPrompt(client, 7621, "Start the subagent.");
      await waitForCondition(
        "the parent's finished turn and the subagent's request",
        () => turnRequests(fixture).length === 3,
        TIMEOUT,
      );
      await waitForAgentText(client, "ACP_RELOAD_GAIN_PARENT_DONE");

      // The session has no MCP host, so there is none to reload in place: the new one is set for the session.
      client.send({ jsonrpc: "2.0", id: 7622, method: "session/load", params: { sessionId, mcpServers: [server] } });
      const reloaded = await readUntilResponses(client, [7621, 7622], TIMEOUT);
      expect(reloaded.responses.get(7622).error).toBeUndefined();
      const gainTrace = readFileSync(tracePath, "utf8");
      expect(gainTrace).not.toContain("event=reload_mcp_in_place");
      expect(gainTrace).toContain("event=model_catalog_refresh_skipped");

      // The subagent goes on with the tools it began with: its call finds no such tool, and no server starts for it.
      firstRequest.resolve(configuredToolCompletion("local-model", "toolbox", {
        run: MCP_TOOL_NAME,
        arguments: { text: "child_mcp_gain" },
      }, "child_mcp_gain"));
      await waitForCondition("the subagent's finish", () => reloadChildOutcomes(fixture.home, sessionId).length > 0, TIMEOUT);
      expect(reloadChildOutcomes(fixture.home, sessionId)).toEqual(["ok"]);
      expect(reloadMcpResult(fixture, "child_mcp_gain")).toBe(`No tool named ${MCP_TOOL_NAME} is in the toolbox. Use toolbox search to find it.`);
      expect(existsSync(join(fixture.home, "fixture.pid"))).toBe(false);

      const followUp = await runPrompt(client, "Confirm the reloaded session is usable.", TIMEOUT);
      expect(followUp.promptResult.result.stopReason).toBe("end_turn");
      expect(JSON.stringify(followUp)).toContain("ACP_RELOAD_GAIN_REPORT_SEEN");

      // The next work uses the new server.
      const next = await runPrompt(client, "Call the new server.", TIMEOUT);
      expect(next.promptResult.result.stopReason).toBe("end_turn");
      const last = turnRequests(fixture).at(-1)!.body;
      expect(toolResultText(last, "parent_mcp_call")).toContain("MODERN_MCP_TOOL_RESULT");
      expect(existsSync(join(fixture.home, "fixture.pid"))).toBe(true);
      expect(client.stderr).toBe("");
    } finally {
      firstRequest.resolve(configuredCompletion("local-model", "held subagent cleanup"));
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT * 2,
);
