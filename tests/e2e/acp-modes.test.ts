// e2e-matrix
// The permission-mode surface of a session on a configured connection: which
// mode a new session starts in, the `--permission-mode` flag, what
// `junket status --json` reports, and how a mode change is saved. The four
// cases sat in `acp: model-independent` and asked a gateway-only profile for a
// session, which under D-20 has no configured connection, so `session/new`
// carried no `configOptions`; that describe is out of the matrix and never ran.
// Here each starts on the connection a user configures.
//
// The `_meta` field on a mode option is the `fx` namespace the server writes
// (`src/acp/sessions.zig:2429`), not the `junket` one the old cases expected.
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { runFx } from "../evals/eval-helpers";
import { AcpClient } from "./fixtures/acp-client";
import { createConfiguredProviderFixture } from "./fixtures/chat-completions";

const TIMEOUT = 30_000;

function modeOption(result: any) {
  return result.configOptions.find((option: any) => option.id === "mode");
}

test("session modes are the CLI permission modes and start in the saved mode", async () => {
  for (const [saved, expected] of [[undefined, "auto"], ["ask", "ask"], ["auto", "auto"], ["yolo", "full-access"], ["full-access", "full-access"]] as const) {
    const fixture = createConfiguredProviderFixture();
    if (saved === undefined) {
      delete (fixture.settings as any).permission_mode;
    } else {
      (fixture.settings as any).permission_mode = saved;
    }
    fixture.save();
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await client.request("initialize", { protocolVersion: 1 }, 1);
      const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
      const mode = modeOption(created.result);
      expect(mode.currentValue).toBe(expected);
      expect(created.result.modes.currentModeId).toBe(expected);
      expect(mode.options).toEqual([
        { value: "auto", name: "Auto", description: expect.any(String), _meta: { fx: { permissionMode: "auto" } } },
        { value: "ask", name: "Ask", description: expect.any(String), _meta: { fx: { permissionMode: "ask" } } },
        { value: "full-access", name: "Full access", description: expect.any(String), _meta: { fx: { permissionMode: "yolo" } } },
      ]);
      expect(created.result.modes.availableModes.map((entry: any) => entry.id)).toEqual(["auto", "ask", "full-access"]);
      expect(client.stderr).toBe("");
    } finally { await client?.close(); fixture.close(); }
  }
}, TIMEOUT);

test("junket acp --permission-mode sets the starting mode without saving it", async () => {
  const fixture = createConfiguredProviderFixture();
  (fixture.settings as any).permission_mode = "auto";
  fixture.save();
  try {
    for (const [args, expected] of [
      [["acp", "--permission-mode", "ask"], "ask"],
      [["acp", "--full-access"], "full-access"],
    ] as const) {
      const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env, args: [...args] });
      try {
        await client.request("initialize", { protocolVersion: 1 }, 1);
        const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
        expect(created.result.modes.currentModeId).toBe(expected);
      } finally { await client.close(); }
    }
    expect(JSON.parse(readFileSync(fixture.settingsPath, "utf8")).permission_mode).toBe("auto");
  } finally { fixture.close(); }
}, TIMEOUT);

test("junket status --json lists the modes and the one a new ACP session starts in", async () => {
  for (const [saved, expected] of [[undefined, "auto"], ["ask", "ask"], ["yolo", "full-access"]] as const) {
    const fixture = createConfiguredProviderFixture();
    if (saved === undefined) {
      delete (fixture.settings as any).permission_mode;
    } else {
      (fixture.settings as any).permission_mode = saved;
    }
    fixture.save();
    let client: AcpClient | undefined;
    try {
      const status = await runFx(["status", "--json"], { cwd: fixture.workspace, env: fixture.env });
      expect(status.code).toBe(0);
      const reported = JSON.parse(status.stdout.trim());
      expect(reported.mode).toBe(expected);

      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await client.request("initialize", { protocolVersion: 1 }, 1);
      const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
      const mode = modeOption(created.result);
      // The CLI and a new session must agree about the mode and offer the same list.
      expect(mode.currentValue).toBe(reported.mode);
      expect(reported.modes).toEqual(mode.options.map((option: any) => ({
        id: option.value,
        name: option.name,
        description: option.description,
      })));
    } finally { await client?.close(); fixture.close(); }
  }
}, TIMEOUT);

test("a mode change is saved like /permissions and unknown modes are rejected", async () => {
  const fixture = createConfiguredProviderFixture();
  const savedMode = () => JSON.parse(readFileSync(fixture.settingsPath, "utf8")).permission_mode;
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    await client.request("session/new", { mcpServers: [] }, 2);
    await client.readLine(); // the session/update that follows the new session

    const asked = await client.request("session/set_config_option", { configId: "mode", value: "ask" }, 3) as any;
    expect(modeOption(asked.result).currentValue).toBe("ask");
    expect(savedMode()).toBe("ask");

    for (const [id, method, params] of [
      [4, "session/set_config_option", { configId: "mode", value: "code" }],
      [5, "session/set_mode", { modeId: "code" }],
      [6, "session/set_mode", { modeId: "yolo" }],
    ] as const) {
      const response = await client.request(method, params, id) as any;
      expect(response.error).toMatchObject({ code: -32602, message: "Unknown mode" });
    }
    // A refused mode leaves the saved one alone.
    expect(savedMode()).toBe("ask");

    const legacy = await client.request("session/set_mode", { modeId: "full-access" }, 7) as any;
    expect(legacy.error).toBeUndefined();
    expect(savedMode()).toBe("full-access");
    const next = await client.request("session/new", { mcpServers: [] }, 8) as any;
    await client.readLine();
    expect(next.result.modes.currentModeId).toBe("full-access");

    // Another junket process, such as the CLI's /permissions, saves a mode.
    writeFileSync(fixture.settingsPath, JSON.stringify({ ...JSON.parse(readFileSync(fixture.settingsPath, "utf8")), permission_mode: "ask" }));
    const afterOther = await client.request("session/new", { mcpServers: [] }, 9) as any;
    await client.readLine();
    expect(modeOption(afterOther.result).currentValue).toBe("ask");
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);
