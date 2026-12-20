// e2e-matrix
// A ConfigChange hook's answer to an effort change over ACP on a configured
// connection: a refusal keeps the session's effort and names the hook's reason,
// an allowance applies the change, and both carry the fields the TUI's /effort
// sends. `acp.test.ts` drove these on the retired gateway route; the effort
// option comes from the configured model's metadata, not a gateway catalog, so
// the cases move to the connection a user configures (D-20).
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runFx } from "../evals/eval-helpers";
import { AcpClient } from "./fixtures/acp-client";
import { createConfiguredProviderFixture } from "./fixtures/chat-completions";

const TIMEOUT = 30_000;

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;

/// A configured connection with hooks on and two effort levels declared for
/// its model, so the effort option exists. A trusted ConfigChange hook copies
/// the fields it receives to `inputFile`, then runs `answer`.
async function writeConfigChangeHooks(fixture: Fixture, inputFile: string, answer: string) {
  Object.assign(fixture.settings, { experimental: { hooks: true } });
  // The configured provider reads each level as the request fields it adds
  // (`src/core/config/configured_provider.zig:750`).
  (fixture.settings as any).providers.local.model_metadata["local-model"].reasoning_efforts = {
    low: { reasoning_effort: "low" },
    high: { reasoning_effort: "high" },
  };
  fixture.save();
  mkdirSync(join(fixture.workspace, ".junket"), { recursive: true });
  writeFileSync(
    join(fixture.workspace, ".junket", "hooks.json"),
    JSON.stringify({
      hooks: { ConfigChange: [{ hooks: [{ type: "command", command: `cat > '${inputFile}'; ${answer}` }] }] },
    }),
  );
  // Trusts the folder, as a person does with `junket hook trust`.
  const trusted = await runFx(["hook", "trust"], {
    cwd: fixture.workspace,
    env: { HOME: fixture.home, AI_AGENT: undefined, JUNKET_SOUND: "0" },
    timeoutMs: TIMEOUT,
  });
  expect(trusted.code).toBe(0);
}

/// The effort option's current label, from a `configOptions` list.
function effortValue(options: any[]): string {
  return options.find((option) => option.id === "effort").currentValue;
}

async function openSession(fixture: Fixture): Promise<{ client: AcpClient; created: any }> {
  const client = await AcpClient.create({
    cwd: fixture.workspace,
    env: { ...fixture.env, JUNKET_SOUND: "0" },
    args: ["acp"],
  });
  try {
    await client.request(
      "initialize",
      { protocolVersion: 1, clientCapabilities: { session: { notices: {} } } },
      1,
    );
    const created = (await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2)) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    return { client, created };
  } catch (err) {
    // The caller has no handle yet, so close the child before it rethrows.
    await client.close();
    throw err;
  }
}

test("a ConfigChange hook refuses an effort change over ACP, and the session keeps its effort", async () => {
  const fixture = createConfiguredProviderFixture();
  const hookInput = join(fixture.workspace, "effort-config-change.json");
  let client: AcpClient | undefined;
  try {
    await writeConfigChangeHooks(fixture, hookInput, "echo 'effort stays' >&2; exit 2");
    const session = await openSession(fixture);
    client = session.client;
    // A model request returns the options, so it shows the effort the session has now.
    const initial = (await client.request("session/set_config_option", { configId: "model", value: "local-model" }, 3)) as any;
    expect(initial.error).toBeUndefined();
    const before = effortValue(initial.result.configOptions);
    expect(before).not.toBe("high");
    // The hook refuses: an invalid-params error with its reason, and the effort does not change.
    const refused = (await client.request("session/set_config_option", { configId: "effort", value: "high" }, 4)) as any;
    expect(refused.result).toBeUndefined();
    expect(refused.error).toMatchObject({ code: -32602, message: "A hook refused this setting change: effort stays" });
    // The hook received the fields the TUI sends for /effort.
    expect(JSON.parse(readFileSync(hookInput, "utf8"))).toMatchObject({
      source: "effort",
      key: "effort",
      old_value: before,
      new_value: "high",
    });
    const read = (await client.request("session/set_config_option", { configId: "model", value: "local-model" }, 5)) as any;
    expect(read.error).toBeUndefined();
    expect(effortValue(read.result.configOptions)).toBe(before);
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test("an allowing ConfigChange hook lets ACP change the effort, with the TUI's fields", async () => {
  const fixture = createConfiguredProviderFixture();
  const hookInput = join(fixture.workspace, "effort-config-change.json");
  let client: AcpClient | undefined;
  try {
    await writeConfigChangeHooks(fixture, hookInput, "exit 0");
    const session = await openSession(fixture);
    client = session.client;
    const initial = (await client.request("session/set_config_option", { configId: "model", value: "local-model" }, 3)) as any;
    expect(initial.error).toBeUndefined();
    const before = effortValue(initial.result.configOptions);
    const changed = (await client.request("session/set_config_option", { configId: "effort", value: "high" }, 4)) as any;
    expect(changed.error).toBeUndefined();
    expect(effortValue(changed.result.configOptions)).toBe("high");
    expect(JSON.parse(readFileSync(hookInput, "utf8"))).toMatchObject({
      source: "effort",
      key: "effort",
      old_value: before,
      new_value: "high",
    });
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);
