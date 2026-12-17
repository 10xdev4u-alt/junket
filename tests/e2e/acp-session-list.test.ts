// e2e-matrix
// `session/list` on the connection a user configures: the pages, the cursor,
// the cwd filter, and which sessions a listing leaves out. Six cases sat in
// `acp: model-independent` and reached a fake gateway, which under D-20 is a
// host route no E2E may use; that describe is out of the matrix, so CI never
// ran them. Five of the six move here unchanged in intent, reading their
// sessions from the fixture's own home. The sixth (`session/list leaves an
// empty home unchanged`) stays in `acp.test.ts`: it asserts that `~/.junket`
// was never created, and D-20 gives a connection only through
// `~/.junket/settings.json`, so its premise cannot hold here.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
import { completion, createConfiguredProviderFixture } from "./fixtures/chat-completions";

const TIMEOUT = 30_000;

/// A session store entry the listing reads, written straight to the profile so
/// a case controls `updated_at_ms` without starting a session.
function writeAcpSession(home: string, workspaceRoot: string, sessionId: string, updatedAtMs: number): void {
  const sessionDir = join(home, ".junket", "sessions", sessionId);
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  chmodSync(join(home, ".junket"), 0o700);
  chmodSync(join(home, ".junket", "sessions"), 0o700);
  chmodSync(sessionDir, 0o700);
  writeFileSync(join(sessionDir, "session.json"), JSON.stringify({
    schema_version: 2,
    id: sessionId,
    created_at_ms: 1,
    updated_at_ms: updatedAtMs,
    workspace_root: workspaceRoot,
    conversation_language: "en",
    history_len: 0,
    history: [],
    total_input_tokens: 0,
    total_output_tokens: 0,
  }) + "\n", { mode: 0o600 });
}

/// Schema 1 carried no workspace root, so a listing cannot place the session.
function writeLegacyAcpSessionWithoutWorkspace(home: string, sessionId: string, updatedAtMs: number): void {
  const sessionDir = join(home, ".junket", "sessions", sessionId);
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  chmodSync(join(home, ".junket"), 0o700);
  chmodSync(join(home, ".junket", "sessions"), 0o700);
  chmodSync(sessionDir, 0o700);
  writeFileSync(join(sessionDir, "session.json"), JSON.stringify({
    schema_version: 1,
    id: sessionId,
    created_at_ms: 1,
    updated_at_ms: updatedAtMs,
    conversation_language: "en",
    history_len: 0,
    history: [],
  }) + "\n", { mode: 0o600 });
}

test("session/list without cwd returns all sessions and filters by absolute cwd", async () => {
  const fixture = createConfiguredProviderFixture();
  const external = join(fixture.home, "external");
  mkdirSync(external);
  let client: AcpClient | undefined;
  try {
    writeAcpSession(fixture.home, fixture.workspace, "workspace-a-session", 20);
    writeAcpSession(fixture.home, external, "workspace-b-session", 40);
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);

    // No cwd lists every workspace, most recently updated first.
    const listed = await client.request("session/list", {}, 2) as any;
    expect(listed.result?.sessions).toEqual([
      expect.objectContaining({ sessionId: "workspace-b-session", cwd: external }),
      expect.objectContaining({ sessionId: "workspace-a-session", cwd: fixture.workspace }),
    ]);

    const filtered = await client.request("session/list", { cwd: fixture.workspace }, 3) as any;
    expect(filtered.result?.sessions).toEqual([
      expect.objectContaining({ sessionId: "workspace-a-session", cwd: fixture.workspace }),
    ]);

    // A listed session is a loadable one, on this connection.
    const loaded = await client.request("session/load", { sessionId: "workspace-b-session", mcpServers: [] }, 4) as any;
    expect(loaded.error).toBeUndefined();
    expect(Array.isArray(loaded.result?.configOptions)).toBe(true);
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("session/list exposes bounded titled pages", async () => {
  const fixture = createConfiguredProviderFixture(body => completion(body.model, "ACP titled session created"));
  const title = "Paginated ACP session title";
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    const titledSessionId = created.result.sessionId as string;
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const prompted = await runPrompt(client, title, TIMEOUT);
    expect(prompted.promptResult.error).toBeUndefined();
    await client.close();
    client = undefined;

    // One hundred older sessions, so the titled one falls inside the first page.
    for (let index = 0; index < 100; index += 1) {
      writeAcpSession(fixture.home, fixture.workspace, `paged-session-${String(index).padStart(3, "0")}`, index + 1);
    }

    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 10);

    const first = await client.request("session/list", {}, 11) as any;
    expect(first.result?.sessions).toHaveLength(100);
    expect(first.result?.nextCursor).toEqual(expect.any(String));
    const titledSession = first.result.sessions.find((session: { sessionId: string }) => session.sessionId === titledSessionId);
    expect(titledSession?.title).toBe(title);

    const second = await client.request("session/list", { cursor: first.result.nextCursor }, 12) as any;
    expect(second.result?.sessions).toHaveLength(1);
    expect(second.result?.nextCursor).toBeUndefined();
    const firstIds = new Set(first.result.sessions.map((session: { sessionId: string }) => session.sessionId));
    expect(firstIds.has(second.result.sessions[0].sessionId)).toBe(false);

    const listed = await client.request("session/list", { cursor: "not-a-session-cursor" }, 13) as any;
    expect(listed.error).toEqual({ code: -32602, message: "Invalid params" });
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("session/list treats null cwd as omitted", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const listed = await client.request("session/list", {}, 2) as any;
    const listedWithNull = await client.request("session/list", { cwd: null }, 3) as any;
    expect(listedWithNull).toEqual({ jsonrpc: "2.0", id: 3, result: listed.result });
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("session/list rejects relative cwd", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const relative = await client.request("session/list", { cwd: "workspace-a" }, 2) as any;
    expect(relative.error).toEqual({ code: -32602, message: "Invalid params" });
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("session/list omits legacy sessions without a workspace", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    writeAcpSession(fixture.home, fixture.workspace, "workspace-session", 20);
    writeLegacyAcpSessionWithoutWorkspace(fixture.home, "legacy-unknown-workspace", 40);
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);

    const listed = await client.request("session/list", {}, 2) as any;
    expect(listed.result?.sessions).toEqual([
      expect.objectContaining({ sessionId: "workspace-session", cwd: fixture.workspace }),
    ]);
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("session load addresses a special-token ID literally", async () => {
  const fixture = createConfiguredProviderFixture();
  const workspaceRoot = realpathSync(fixture.workspace);
  // The id is the literal string "last", not the shortcut it stands for.
  writeAcpSession(fixture.home, workspaceRoot, "last", 2);
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: workspaceRoot, env: fixture.env });
    const initialized = await client.request("initialize", { protocolVersion: 1 }, 1) as any;
    expect(initialized.result).toBeDefined();
    const loaded = await client.request("session/load", { sessionId: "last", mcpServers: [] }, 2) as any;
    expect(loaded.error).toBeUndefined();
    expect(Array.isArray(loaded.result?.configOptions)).toBe(true);
    const listed = await client.request("session/list", {}, 3) as any;
    expect(listed.result?.sessions).toEqual(expect.arrayContaining([expect.objectContaining({ sessionId: "last" })]));
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("session load omits synthetic execution for summary-only turns", async () => {
  const answer = "ACP summary-only load complete.";
  const promptText = "Return the prepared summary-only answer.";
  const fixture = createConfiguredProviderFixture(body => completion(body.model, answer));
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    await client.readLine(); // the session/update that follows the new session
    const sessionId = created.result.sessionId;
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const prompt = await runPrompt(client, promptText, TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    await client.close();

    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 4);
    client.send({ jsonrpc: "2.0", id: 5, method: "session/load", params: { sessionId, mcpServers: [] } });

    const loadMessages: any[] = [];
    let loadResponse: any = null;
    while (loadResponse === null) {
      const message = await client.readLine() as any;
      if (message.id === 5) loadResponse = message;
      else loadMessages.push(message);
    }

    expect(loadResponse.error).toBeUndefined();
    const updates = (kind: string) => loadMessages
      .filter((message) => message.method === "session/update" && message.params?.update?.sessionUpdate === kind)
      .map((message) => message.params.update);
    // Exactly the two messages that were there: no synthetic execution step.
    expect(updates("user_message_chunk").map((update: any) => update.content.text)).toEqual([promptText]);
    expect(updates("agent_message_chunk").map((update: any) => update.content.text)).toEqual([answer]);
    const replayMessageIds = [...updates("user_message_chunk"), ...updates("agent_message_chunk")].map((update: any) => update.messageId);
    expect(replayMessageIds).toHaveLength(2);
    expect(replayMessageIds.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
    expect(new Set(replayMessageIds).size).toBe(2);
    expect(JSON.stringify(loadMessages)).not.toContain("Previous tool execution:");
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);
