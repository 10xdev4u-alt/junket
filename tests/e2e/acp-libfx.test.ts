// e2e-matrix
// The libfx boundary of an ordinary ACP session: a client that claims the
// private host capabilities still gets the ordinary tool surface, and the
// private `libfx/*` methods stay "Method not found" without replacing the
// session. Both cases sat in `acp: model-independent` behind a fake gateway,
// which under D-20 is a host route no E2E may use, so they never ran in CI.
// Here the session runs on the connection a user configures, and the outbound
// request is read from the fixture's own chat-completions body.
import { expect, test } from "bun:test";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
import { completion, createConfiguredProviderFixture } from "./fixtures/chat-completions";

const TIMEOUT = 30_000;

test("ordinary ACP ignores private libfx host capabilities", async () => {
  const fixture = createConfiguredProviderFixture(body => completion(body.model, "ACP_PRIVATE_CAPABILITIES_IGNORED"));
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const initialized = await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        libfx: {
          tools: [{
            name: "private_lookup",
            description: "Private libfx tool",
            inputSchema: { type: "object" },
          }],
          instructions: "PRIVATE_LIBFX_INSTRUCTIONS",
        },
      },
    }, 1) as any;
    expect(initialized.error).toBeUndefined();
    await client.request("session/new", { mcpServers: [] }, 2);
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);

    const result = await runPrompt(client, "Use the ordinary ACP tool surface.", TIMEOUT);
    expect(result.promptResult.result.stopReason).toBe("end_turn");
    expect(fixture.requests).toHaveLength(1);
    const body = fixture.requests[0]!.body;
    const toolNames = (body.tools ?? []).map((tool: any) => tool.function.name);
    expect(toolNames).not.toContain("private_lookup");
    expect(toolNames).toContain("shell");
    // The private instructions never reach the model either.
    expect(JSON.stringify(body)).not.toContain("PRIVATE_LIBFX_INSTRUCTIONS");
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("ordinary ACP rejects private libfx methods without replacing its session", async () => {
  const fixture = createConfiguredProviderFixture(body => completion(body.model, "ACP_PRIVATE_METHODS_REJECTED"));
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    const sessionId = created.result.sessionId as string;
    await client.readLine();

    for (const [id, method, params] of [
      [3, "libfx/checkpoint", { sessionId }],
      [4, "libfx/restore", { sessionId, checkpoint: "" }],
      [5, "libfx/new", {}],
    ] as const) {
      expect(await client.request(method, params, id)).toMatchObject({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Method not found" },
      });
    }

    // A refused private method leaves the original session usable: the prompt
    // reaches the same connection, once, and the client is still attached.
    const followUp = await runPrompt(client, "Keep using the original ACP session.", TIMEOUT);
    expect(followUp.promptResult.result.stopReason).toBe("end_turn");
    expect(fixture.requests).toHaveLength(1);
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);
