// e2e-matrix
// The JSON-RPC frame boundary the ACP server keeps: a frame nested past the
// depth limit is refused while the connection stays open, a frame at the limit
// is answered, a notification gets no answer, exact and oversized request
// frames keep their boundary, and the trace goes to `--log-file` even when an
// environment variable names another path. None of these cases needs a model;
// each launches the server on the fixture's connection and talks to its stdin.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError } from "./fixtures/acp-client";
import { createConfiguredProviderFixture } from "./fixtures/chat-completions";

const TIMEOUT = 30_000;

/// Reads until the frame carrying `id`. The cases here write their own frame, so
/// they cannot go through `request`, which sends one.
async function readResponse(client: AcpClient, id: number, timeoutMs = TIMEOUT): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const message = await client.readLine(Math.min(3_000, Math.max(100, deadline - Date.now()))) as any;
      if (message.id === id) return message;
    } catch (err) {
      if (err instanceof AcpReadTimeoutError) continue;
      throw err;
    }
  }
  throw new Error(`timed out waiting for ACP response id=${id}`);
}

test("a frame whose params nest 600 levels deep is refused, and the next request is still answered", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const deep = `${"[".repeat(600)}${"]".repeat(600)}`;
    (client as any).proc.stdin!.write(`{"jsonrpc":"2.0","id":101,"method":"initialize","params":${deep}}\n`);
    const refused = await readResponse(client, 101) as any;
    expect(refused.error.code).toBe(-32600);
    const next = await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, 9999) as any;
    expect(next.id).toBe(9999);
    expect(next.error).toBeUndefined();
    expect(client.closed).toBe(false);
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("a frame whose params nest 256 levels deep is answered", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const deep = `${"[".repeat(256)}${"]".repeat(256)}`;
    (client as any).proc.stdin!.write(`{"jsonrpc":"2.0","id":101,"method":"initialize","params":${deep}}\n`);
    const answered = await readResponse(client, 101) as any;
    expect(answered.id).toBe(101);
    // A refused depth answer is -32600; params that pass the depth check reach
    // `parseInitializeRequest`, which refuses an array with -32602
    // (`src/acp/server.zig:3585-3593`). Asserting the code is what tells a
    // depth regression apart from method validation.
    expect(answered.error.code).toBe(-32602);
    expect(answered.error.message).toBe("Invalid initialize params");
    // The refused initialize left the connection uninitialized, so this one works.
    const next = await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, 9999) as any;
    expect(next.id).toBe(9999);
    expect(next.error).toBeUndefined();
    expect(next.result.protocolVersion).toBe(1);
    expect(client.closed).toBe(false);
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("a notification whose params nest 600 levels deep gets no answer, and the next request gets its own", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  const tracePath = join(fixture.home, "trace.log");
  try {
    client = await AcpClient.create({
      cwd: fixture.workspace,
      env: { ...fixture.env, JUNKET_TRACE_LOG: tracePath, JUNKET_TRACE_SCOPES: "acp" },
    });
    const deep = `${"[".repeat(600)}${"]".repeat(600)}`;
    (client as any).proc.stdin!.write(`{"jsonrpc":"2.0","method":"session/cancel","params":${deep}}\n`);
    client.send({ jsonrpc: "2.0", id: 9999, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
    // The first line junket writes must answer the request: a notification gets no reply.
    const first = await client.readLine() as any;
    expect(first.id).toBe(9999);
    expect(client.closed).toBe(false);
    expect(client.stderr).toBe("");
    const trace = readFileSync(tracePath, "utf8");
    expect(trace).toContain("too-deep notification dropped method=session/cancel");
    // The trace names the frame, not its payload.
    expect(trace).not.toContain("[[[[");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

for (const [name, traceEnv] of [
  ["JUNKET_TRACE_LOG", (home: string) => ({ JUNKET_TRACE_LOG: join(home, "env-trace.log") })],
  ["JUNKET_TRACE_STDERR", (_home: string) => ({ JUNKET_TRACE_STDERR: "1" })],
] as const) {
  test(`--log-file gets the trace when ${name} is set too`, async () => {
    const fixture = createConfiguredProviderFixture();
    let client: AcpClient | undefined;
    const flagPath = join(fixture.home, "flag-trace.log");
    const envPath = join(fixture.home, "env-trace.log");
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        args: ["acp", "--log-file", flagPath],
        env: { ...fixture.env, JUNKET_TRACE_SCOPES: "acp", ...traceEnv(fixture.home) },
      });
      const deep = `${"[".repeat(600)}${"]".repeat(600)}`;
      (client as any).proc.stdin!.write(`{"jsonrpc":"2.0","method":"session/cancel","params":${deep}}\n`);
      client.send({ jsonrpc: "2.0", id: 9999, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
      const first = await client.readLine() as any;
      expect(first.id).toBe(9999);
      // The command-line flag wins over the environment, so the trace goes only to --log-file.
      expect(existsSync(flagPath)).toBe(true);
      expect(readFileSync(flagPath, "utf8")).toContain("too-deep notification dropped method=session/cancel");
      expect(existsSync(envPath)).toBe(false);
      expect(client.stderr).toBe("");
    } finally { await client?.close(); fixture.close(); }
  }, TIMEOUT);
}

test("a mixed frame with a method and a too-deep result is refused with a null id, before the next answer", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const deep = `${"[".repeat(300)}${"]".repeat(300)}`;
    (client as any).proc.stdin!.write(`{"jsonrpc":"2.0","method":"foo","result":${deep}}\n`);
    client.send({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
    // A frame that also carries a result is not a notification, so it is answered even with no id.
    const refused = await client.readLine() as any;
    expect(refused.id).toBeNull();
    expect(refused.error.code).toBe(-32600);
    expect(refused.error.message).toBe("Frame nests too deeply");
    const answered = await client.readLine() as any;
    expect(answered.id).toBe(2);
    expect(client.closed).toBe(false);
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("invalid JSON answers the parse error and the server still exits cleanly", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    (client as any).proc.stdin!.write("this is not json\n");
    const resp = await client.readLine() as any;
    expect(resp.error).toBeDefined();
    expect(resp.error.code).toBe(-32700);
    client.endStdin();
    expect(await client.waitForExit()).toBe(0);
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("exact and oversized request frames preserve the ACP connection boundary", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const stdin = (client as any).proc.stdin!;
    const frameLimit = 8 * 1024 * 1024;
    const exactPrefix = '{"jsonrpc":"2.0","id":6,"method":"session/new","padding":"';
    const exactSuffix = '"}';
    stdin.write(exactPrefix);
    stdin.write(Buffer.alloc(frameLimit - Buffer.byteLength(exactPrefix) - Buffer.byteLength(exactSuffix), 0x78));
    stdin.write(`${exactSuffix}\n`);

    const exact = await client.readLine(90_000) as any;
    expect(exact).toMatchObject({
      jsonrpc: "2.0",
      id: 6,
      error: { code: -32600, message: "Not initialized. Call initialize first." },
    });

    stdin.write(Buffer.alloc(frameLimit + 1, 0x78));
    stdin.write("\n");

    const overflow = await client.readLine(90_000) as any;
    expect(overflow).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message: "Request frame too large" },
    });
    expect(client.rawLines[1]).toBe('{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"Request frame too large"}}');

    const next = await client.request("session/new", {}, 7) as any;
    expect(next).toMatchObject({
      jsonrpc: "2.0",
      id: 7,
      error: { code: -32600, message: "Not initialized. Call initialize first." },
    });
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, 90_000);

test("an unknown method answers -32601 after a working initialize", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const init = await client.request("initialize", { protocolVersion: 1 }, 1) as any;
    expect(init.error).toBeUndefined();
    expect(init.result.protocolVersion).toBe(1);
    const resp = await client.request("nonexistent/method", {}, 2) as any;
    expect(resp.error).toBeDefined();
    expect(resp.error.code).toBe(-32601);
    expect(resp.error.message).toContain("Method not found");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);
