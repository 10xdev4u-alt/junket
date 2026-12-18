// e2e-matrix
// A modern HTTP MCP server inside an ACP session on a configured connection:
// a tool call's title and identity ride as `_meta.fx.toolCall`, a prompt sent
// while the turn runs is absorbed into it, and `session/load` replays the call
// with its server, title and identity plus the absorbed prompt after it —
// sending the server nothing. `acp.test.ts` drove this on the retired gateway
// route; every claim is about junket's MCP identity and replay, not the model's
// route (D-20).
import { expect, test } from "bun:test";
import { AcpClient, AcpReadTimeoutError, runPrompt } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
} from "./fixtures/chat-completions";
import { MODERN_MCP_VERSION } from "./fixtures/mcp-modern-http";

const TIMEOUT = 30_000;

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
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
    let message: any;
    try {
      message = await client.readLine(Math.min(3_000, Math.max(100, deadline - Date.now())));
    } catch (err) {
      if (err instanceof AcpReadTimeoutError) continue;
      throw err;
    }
    if (ids.includes(message.id) && (message.result !== undefined || message.error !== undefined)) {
      responses.set(message.id, message);
    } else {
      messages.push(message);
    }
  }
  if (responses.size < ids.length) {
    throw new Error(`timed out waiting for ACP responses ${JSON.stringify(ids)}; got ${JSON.stringify([...responses.keys()])}`);
  }
  return { responses, messages };
}

function sendPrompt(client: AcpClient, id: number, text: string): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { prompt: [{ type: "text", text }] },
  });
}

function sendSteeringPrompt(client: AcpClient, id: number, text: string): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { prompt: [{ type: "text", text }], _meta: { fx: { steer: true } } },
  });
}

test("ACP session/load replays MCP tool calls with their server and title, and absorbed steering", async () => {
  const firstRequest = deferred<void>();
  const releaseFirst = deferred<void>();
  const fixture = createConfiguredProviderFixture(async (body: any) => {
    if (isReview(body)) {
      return configuredToolCompletion(body.model, "permission_decision", {
        decision: "clear",
        rationale: "fixture review",
      });
    }
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    if (body.messages.some((message: any) => message.role === "tool" && message.tool_call_id === "load_read")) {
      return configuredCompletion(body.model, "Example Domain");
    }
    firstRequest.resolve();
    await releaseFirst.promise;
    return configuredToolCompletion(body.model, "mcp_mini_browser_read", {}, "load_read");
  });
  const serveMini = (params: any) => {
    if (params.method === "server/discover") {
      return {
        result: {
          resultType: "complete",
          supportedVersions: [MODERN_MCP_VERSION],
          capabilities: { tools: {} },
        },
      };
    }
    if (params.method === "tools/list") {
      return {
        result: {
          resultType: "complete",
          ttlMs: 60_000,
          tools: [{
            name: "browser_read",
            title: "Read page",
            description: "Read the page",
            inputSchema: { type: "object" },
          }],
        },
      };
    }
    if (params.method === "tools/call") {
      return { result: { resultType: "complete", content: [{ type: "text", text: "PAGE_TEXT" }] } };
    }
    return { error: { code: -32601, message: "Method not found" } };
  };
  // Every method the server answers, so replay can be shown to send none.
  const served: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const message = await request.json() as { id?: number; method: string };
      served.push(message.method);
      if (message.id === undefined) return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: "2.0", id: message.id, ...serveMini(message) });
    },
  });
  const mini = [{ type: "http", name: "mini", url: `http://127.0.0.1:${server.port}/mcp`, headers: [] }];
  const identity = { internal: false, mcp: { server: "mini", tool: "browser_read" } };
  let client: AcpClient | undefined;
  try {
    const env = fixture.env;
    client = await AcpClient.create({ cwd: fixture.workspace, env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: mini }, 2) as any;
    expect(created.error).toBeUndefined();
    const sessionId = created.result.sessionId;
    await client.readLine();
    client.setPermissionOption("allow_once");

    sendPrompt(client, 10, "Read the page.");
    await firstRequest.promise;
    sendSteeringPrompt(client, 11, "Just the title.");
    releaseFirst.resolve();
    const live = await readUntilResponses(client, [10, 11]);
    expect(live.responses.get(11)!.result._meta.fx.steering).toBe("absorbed");
    const liveCall = live.messages
      .map((message) => message.params?.update)
      .find((update) => update?.sessionUpdate === "tool_call" && update.name === "mcp_mini_browser_read");
    expect(liveCall.title).toBe("Read page");
    expect(liveCall._meta.fx.toolCall).toEqual(identity);
    expect(served).toContain("tools/call");
    await client.close();

    const servedBeforeLoad = served.length;
    client = await AcpClient.create({ cwd: fixture.workspace, env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    client.send({
      jsonrpc: "2.0",
      id: 2,
      method: "session/load",
      params: { sessionId, cwd: fixture.workspace, mcpServers: mini },
    });
    const loaded = await readUntilResponses(client, [2]);
    expect(loaded.responses.get(2)!.error).toBeUndefined();
    const updates = loaded.messages
      .filter((message) => message.method === "session/update")
      .map((message) => message.params.update);
    const readIndex = updates.findIndex((update) =>
      update.sessionUpdate === "tool_call" && update.name === "mcp_mini_browser_read"
    );
    expect(readIndex).toBeGreaterThanOrEqual(0);
    expect(updates[readIndex].title).toBe("Read page");
    expect(updates[readIndex]._meta.fx.toolCall).toEqual(identity);
    const steerIndex = updates.findIndex((update) =>
      update.sessionUpdate === "user_message_chunk" && update.content?.text === "Just the title."
    );
    expect(steerIndex).toBeGreaterThan(readIndex);
    expect(updates[steerIndex]._meta.fx.steering).toEqual({ requestId: null });
    // Replay sends the server nothing.
    expect(served).toHaveLength(servedBeforeLoad);
    expect(client.stderr).toBe("");
  } finally {
    releaseFirst.resolve();
    await client?.close();
    fixture.close();
    server.stop(true);
  }
}, TIMEOUT);
