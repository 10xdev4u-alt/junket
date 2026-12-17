// e2e-matrix
// The session store's boundaries over ACP: an initialize with no credential at
// all names how to sign in, and a `session/load` of a session another junket
// holds answers at once with the holder's pid instead of waiting out the lock.
// Both cases sat in `acp: model-independent`; the first needs a bare home on
// purpose (no `~/.junket` at all), which a configured connection cannot give
// because its settings live there (D-20), and the second reaches the store
// through the connection a user configures.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpClient } from "./fixtures/acp-client";
import { createConfiguredProviderFixture } from "./fixtures/chat-completions";

const TIMEOUT = 30_000;

/// A session store entry the load reads, written straight to the profile so a
/// case controls it without starting a turn.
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

test("missing API key returns JSON-RPC error on initialize", async () => {
  const root = mkdtempSync(join(tmpdir(), "fx-acp-missing-auth-"));
  let client: AcpClient | undefined;
  try {
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    mkdirSync(home);
    mkdirSync(workspace);
    client = await AcpClient.create({
      cwd: realpathSync(workspace),
      env: {
        HOME: realpathSync(home),
        AI_GATEWAY_API_KEY: "",
        VERCEL_OIDC_TOKEN: "",
        JUNKET_DISABLE_KEYCHAIN: "1",
      },
    });
    const resp = await client.request("initialize", { protocolVersion: 1 }, 1) as any;
    expect(resp.error).toBeDefined();
    // The fix it names is the one the binary supports: a host credential, or a
    // sign-in for a provider junket offers. No Vercel login, no `junket setup`.
    expect(resp.error.message).toContain("junket login");
    expect(resp.error.message).not.toContain("junket login vercel");
    expect(resp.error.message).not.toContain("junket setup");
    expect(resp.error.message).toContain("AI_GATEWAY_API_KEY");
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    rmSync(root, { recursive: true, force: true });
  }
}, TIMEOUT);

test("session load says at once that another junket holds the session, names its pid, and succeeds after it exits", async () => {
  const fixture = createConfiguredProviderFixture();
  const sessionId = "contended-session";
  writeAcpSession(fixture.home, fixture.workspace, sessionId, 20);
  let owner: AcpClient | undefined;
  let client: AcpClient | undefined;
  try {
    owner = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await owner.request("initialize", { protocolVersion: 1 }, 1);
    const ownerLoad = await owner.request("session/load", { sessionId, mcpServers: [] }, 2) as any;
    expect(ownerLoad.error).toBeUndefined();

    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 3);
    // junket tries the owner's lock once, so the answer does not wait out the 2 s
    // that other opens wait for it.
    const contendedStarted = performance.now();
    const contendedLoad = await client.request("session/load", { sessionId, mcpServers: [] }, 4, 20_000) as any;
    const contendedMs = performance.now() - contendedStarted;
    // The namespace is `fx`, the one the server writes (D-19); the pid is the
    // process that holds the store lock.
    expect(contendedLoad.error).toEqual({
      code: -32603,
      message: "Session is busy",
      data: { _meta: { fx: { holderPid: owner.processId } } },
    });
    expect(contendedMs).toBeLessThan(200);

    const missingLoad = await client.request("session/load", { sessionId: "missing-session", mcpServers: [] }, 5) as any;
    expect(missingLoad.error).toEqual({ code: -32602, message: "Session not found" });

    owner.endStdin();
    expect(await owner.waitForExit()).toBe(0);

    const releasedLoad = await client.request("session/load", { sessionId, mcpServers: [] }, 6) as any;
    expect(releasedLoad.error).toBeUndefined();
    expect(Array.isArray(releasedLoad.result?.configOptions)).toBe(true);
    expect(owner.stderr).toBe("");
    expect(client.stderr).toBe("");
  } finally { await owner?.close(); await client?.close(); fixture.close(); }
}, TIMEOUT);
