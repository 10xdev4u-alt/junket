// e2e-matrix
// Where notices go on a configured connection: context notices (an editor that
// advertises ACP v1 session notices reads them as `notice` updates, and one
// that does not reads them as agent text, as before), and startup warnings
// (a refused JUNKET_GATEWAY_BASE_URL and an ignored socks5 HTTPS_PROXY are
// named once on the first session when the client takes notices, and never to
// a client that does not). `acp.test.ts` drove these on the retired gateway
// route; every claim is about junket's own notices, so none depends on the
// model's route (D-20).
import { expect, test } from "bun:test";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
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
