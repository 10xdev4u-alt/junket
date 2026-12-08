import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createConfiguredProviderFixture } from "../e2e/fixtures/chat-completions";
import { endPending, untilStopped } from "../e2e/fixtures/held-replies";
import { runPaths } from "../e2e/mcp-rules-paths";
import { startRemoteSetupFixture } from "../e2e/remote-setup-fixture";
import { Profile } from "../e2e/shell-sessions";
import {
  buildEvalArgs,
  buildEvalProcessEnv,
  cleanupEvalHome,
  cleanupIsolatedTestHome,
  createEvalHome,
  createIsolatedTestHome,
  CREDENTIAL_ENV_KEYS,
  DEFAULT_UNSET_ENV_KEYS,
  JUNKET_BIN,
  fxChildEnv,
  fxEnvChanges,
  fxPaneEnvArgs,
  PANE_OWN_ENV_KEYS,
  runEval,
  runTeardown,
  runTeardownSync,
  shouldLoadDotEnv,
} from "./eval-helpers";

const MAX_MACOS_OWNER_SOCKET_PATH = 103;

function evalHomes(): Set<string> {
  return new Set(
    readdirSync("/tmp").filter((name) => name.startsWith("fx-eval-home-")),
  );
}

describe("eval helpers", () => {
  test("fxChildEnv mutes sound unless the caller sets JUNKET_SOUND", () => {
    const loud = { JUNKET_SOUND: "max", PATH: "/bin" };
    expect(fxChildEnv({}, { inherited: loud }).JUNKET_SOUND).toBe("0");
    expect(fxChildEnv({ JUNKET_SOUND: "1" }, { inherited: loud }).JUNKET_SOUND).toBe("1");
    expect(fxChildEnv({ JUNKET_SOUND: undefined }, { inherited: loud }).JUNKET_SOUND).toBeUndefined();
    expect(fxChildEnv({}, { inherited: {} }).JUNKET_SOUND).toBe("0");
  });

  test("fxEnvChanges removes the listed names, mutes sound, and lets the caller set or remove any name", () => {
    const plain = fxEnvChanges();
    expect(plain.set).toEqual({ JUNKET_SOUND: "0" });
    expect(new Set(plain.unset)).toEqual(new Set(DEFAULT_UNSET_ENV_KEYS));

    const own = fxEnvChanges({ JUNKET_SOUND: "1", AI_GATEWAY_API_KEY: "test-key", EXTRA: "x", JUNKET_HOME: undefined });
    expect(own.set).toEqual({ JUNKET_SOUND: "1", AI_GATEWAY_API_KEY: "test-key", EXTRA: "x" });
    expect(own.unset).not.toContain("AI_GATEWAY_API_KEY");
    expect(own.unset).toContain("JUNKET_HOME");

    const silent = fxEnvChanges({ JUNKET_SOUND: undefined });
    expect(silent.set).toEqual({});
    expect(silent.unset).toContain("JUNKET_SOUND");

    const kept = fxEnvChanges({}, { keepCredentials: true });
    for (const key of CREDENTIAL_ENV_KEYS) expect(kept.unset).not.toContain(key);
    expect(kept.unset).toContain("JUNKET_TEST_GATEWAY_CHAT_URL");
  });

  test("fxPaneEnvArgs gives a pane's command the same changes, each quoted for the shell", () => {
    const note = `it's "quoted" $HOME; echo gone`;
    const args = fxPaneEnvArgs({ NOTE: note, JUNKET_SOUND: undefined });
    expect(args).toContain(`'NOTE=it'\\''s "quoted" $HOME; echo gone'`);
    // A pane keeps the TMUX and TMUX_PANE that its own server sets.
    expect(args.filter((arg) => arg === "-u")).toHaveLength(DEFAULT_UNSET_ENV_KEYS.length - PANE_OWN_ENV_KEYS.length + 1);
    for (const key of PANE_OWN_ENV_KEYS) expect(args).not.toContain(`'${key}'`);
    expect(fxPaneEnvArgs()).toContain("'JUNKET_SOUND=0'");

    // The words, read by a shell, give the pane exactly those changes.
    const show = 'printf "%s|%s|%s|%s" "${JUNKET_SOUND-unset}" "${JUNKET_HOME-unset}" "$NOTE" "$KEEP"';
    const result = Bun.spawnSync(["/bin/sh", "-c", `exec env ${args.join(" ")} /bin/sh -c '${show}'`], {
      env: { JUNKET_SOUND: "max", JUNKET_HOME: "/tmp/stale-home", KEEP: "kept", PATH: process.env.PATH ?? "" },
    });
    expect(result.stdout.toString()).toBe(`unset|unset|${note}|kept`);
  });

  test("passes the selected eval model to junket through JUNKET_MODEL", () => {
    const previous = process.env.JUNKET_MODEL;
    process.env.JUNKET_MODEL = "ambient/model";

    try {
      const env = buildEvalProcessEnv("/tmp/fx-eval-home-test", "selected/model");

      expect(env.JUNKET_MODEL).toBe("selected/model");
      expect(env.HOME).toBe("/tmp/fx-eval-home-test");
      expect(env.NO_COLOR).toBe("1");
    } finally {
      if (previous === undefined) {
        delete process.env.JUNKET_MODEL;
      } else {
        process.env.JUNKET_MODEL = previous;
      }
    }
  });

  test("strips inherited JUNKET_TEST_* switches while keeping credentials and explicit overrides", () => {
    const previous = {
      JUNKET_HOME: process.env.JUNKET_HOME,
      JUNKET_TEST_RECOVERY_RETRY_BUDGET_MS: process.env.JUNKET_TEST_RECOVERY_RETRY_BUDGET_MS,
      JUNKET_TEST_MCP_IDLE_MS: process.env.JUNKET_TEST_MCP_IDLE_MS,
      AI_GATEWAY_API_KEY: process.env.AI_GATEWAY_API_KEY,
    };
    process.env.JUNKET_HOME = "/Users/example/profile";
    process.env.JUNKET_TEST_RECOVERY_RETRY_BUDGET_MS = "100";
    process.env.JUNKET_TEST_MCP_IDLE_MS = "50";
    process.env.AI_GATEWAY_API_KEY = "eval-key-sentinel";

    try {
      const env = buildEvalProcessEnv("/tmp/fx-eval-home-test", "selected/model");
      expect(env).not.toHaveProperty("JUNKET_HOME");
      expect(env).not.toHaveProperty("JUNKET_TEST_RECOVERY_RETRY_BUDGET_MS");
      expect(env).not.toHaveProperty("JUNKET_TEST_MCP_IDLE_MS");
      expect(env.AI_GATEWAY_API_KEY).toBe("eval-key-sentinel");

      const explicit = buildEvalProcessEnv("/tmp/fx-eval-home-test", "selected/model", {
        JUNKET_TEST_RECOVERY_RETRY_BUDGET_MS: "1500",
      });
      expect(explicit.JUNKET_TEST_RECOVERY_RETRY_BUDGET_MS).toBe("1500");
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("fxChildEnv strips an inherited JUNKET_DEBUG_REVIEW_RECORD and JUNKET_DEBUG_RECORD", () => {
    const env = fxChildEnv(
      {},
      { inherited: { JUNKET_DEBUG_REVIEW_RECORD: "1", JUNKET_DEBUG_RECORD: "1" } },
    );

    expect(env).not.toHaveProperty("JUNKET_DEBUG_REVIEW_RECORD");
    expect(env).not.toHaveProperty("JUNKET_DEBUG_RECORD");
  });

  test("passes the eval budget to junket --timeout in seconds", () => {
    const args = buildEvalArgs("hello", 150);
    const flag = args.indexOf("--timeout");

    expect(flag).toBeGreaterThan(-1);
    expect(args[flag + 1]).toBe("150");
    expect(args.at(-1)).toBe("hello");
  });

  test.skipIf(!existsSync(JUNKET_BIN))(
    "stops junket when the eval budget runs out and removes its home",
    async () => {
      let modelRequests = 0;
      // Model requests are never answered; the stop below also ends the
      // replies the gateway still holds.
      const pending = new Set<() => void>();
      const gateway = Bun.serve({
        port: 0,
        idleTimeout: 0,
        fetch(req) {
          const { pathname } = new URL(req.url);
          if (pathname === "/coding-agent/v1/models") {
            return Response.json({
              data: [{ id: "fake/model", type: "language", tags: ["tool-use"] }],
            });
          }
          if (pathname === "/coding-agent/v1/credits") {
            return Response.json({ balance: "5.00" });
          }
          if (req.method === "POST") {
            modelRequests += 1;
            return untilStopped(pending, new Promise<Response>(() => {}), "test ended");
          }
          return new Response("not found", { status: 404 });
        },
      });
      const overrides: Record<string, string> = {
        AI_GATEWAY_API_KEY: "fake-key",
        JUNKET_SOUND: "0",
        JUNKET_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}`,
        JUNKET_GATEWAY_CHAT_URL: `http://127.0.0.1:${gateway.port}/v4/ai/language-model`,
      };
      const previous = Object.fromEntries(
        Object.keys(overrides).map((key) => [key, process.env[key]]),
      );
      Object.assign(process.env, overrides);
      const homesBefore = evalHomes();
      // Bun's 15s test timeout did not end this test when runEval never
      // stopped junket, so the test keeps its own deadline.
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        deadlineTimer = setTimeout(
          () => reject(new Error("runEval did not stop junket within 10s")),
          10_000,
        );
      });

      try {
        await expect(
          Promise.race([
            runEval("hello", { model: "fake/model", timeoutSec: 1 }),
            deadline,
          ]),
        ).rejects.toThrow("junket ask did not finish within 1s");
        expect(modelRequests).toBeGreaterThan(0);
        expect([...evalHomes()].filter((name) => !homesBefore.has(name))).toEqual([]);
      } finally {
        clearTimeout(deadlineTimer);
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = value;
          }
        }
        gateway.stop(true);
        endPending(pending);
      }
    },
    15_000,
  );

  test("does not load repository dotenv files in a hermetic run", () => {
    expect(shouldLoadDotEnv({ JUNKET_E2E_DISABLE_DOTENV: "1" })).toBe(false);
    expect(shouldLoadDotEnv({})).toBe(true);
  });

  test("createIsolatedTestHome and createEvalHome stay under /tmp within macOS's 103-byte owner socket limit", () => {
    const previousTmpdir = process.env.TMPDIR;
    const longTmp = mkdtempSync("/tmp/fx-eval-helpers-long-tmpdir-0123456789abcdef-");
    process.env.TMPDIR = longTmp;
    let isolatedHome: string | undefined;
    let evalHome: string | undefined;
    try {
      const homesBefore = evalHomes();
      isolatedHome = createIsolatedTestHome();
      evalHome = createEvalHome();

      expect(isolatedHome.startsWith("/tmp/fx-test-home-")).toBe(true);
      expect(evalHome.startsWith("/tmp/fx-eval-home-")).toBe(true);
      expect(evalHomes().has(basename(evalHome))).toBe(true);
      expect(homesBefore.has(basename(evalHome))).toBe(false);

      for (const home of [isolatedHome, evalHome]) {
        const macSocketPath = join("/private/tmp", basename(home), ".junket", "run", "mcp-owner-v2.sock");
        expect(macSocketPath.length).toBeLessThanOrEqual(MAX_MACOS_OWNER_SOCKET_PATH);
      }
    } finally {
      if (isolatedHome) cleanupIsolatedTestHome(isolatedHome);
      if (evalHome) cleanupEvalHome(evalHome);
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
      rmSync(longTmp, { recursive: true, force: true });
    }
  });

  test("runPaths removes its /tmp root and stops started servers on a setup throw", async () => {
    const prefix = "fx-mcp-rules-setup-throw-check-";
    const before = new Set(readdirSync("/tmp").filter((name) => name.startsWith(prefix)));
    const origServe = Bun.serve;
    const ports: number[] = [];
    (Bun as unknown as { serve: typeof Bun.serve }).serve = ((...args: Parameters<typeof Bun.serve>) => {
      const server = origServe(...args);
      if (typeof server.port === "number") ports.push(server.port);
      return server;
    }) as typeof Bun.serve;

    try {
      await expect(
        runPaths({
          mode: "full-access",
          rules: {},
          label: "setup-throw-check",
          extraServers: ["locked"],
          parentFirst: ["bogus:step"],
        }),
      ).rejects.toThrow("no built-in step bogus:step");
    } finally {
      (Bun as unknown as { serve: typeof Bun.serve }).serve = origServe;
    }

    expect(ports.length).toBeGreaterThanOrEqual(2);
    for (const port of ports) {
      let open = false;
      try {
        const socket = await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } });
        open = true;
        socket.end();
      } catch {}
      expect(open).toBe(false);
    }
    const leaked = readdirSync("/tmp").filter((name) => name.startsWith(prefix) && !before.has(name));
    expect(leaked).toEqual([]);
  });

  test("runTeardown and runTeardownSync run every step and never hide an earlier error", async () => {
    const order: string[] = [];
    await expect(
      runTeardown([
        ["first", () => { order.push("first"); throw new Error("teardown-1"); }],
        ["second", () => { order.push("second"); throw new Error("teardown-2"); }],
        ["third", () => { order.push("third"); }],
      ]),
    ).rejects.toThrow("teardown-1");
    expect(order).toEqual(["first", "second", "third"]);

    const syncOrder: string[] = [];
    runTeardownSync(
      [
        ["first", () => { syncOrder.push("first"); throw new Error("suppressed-sync-err"); }],
        ["second", () => { syncOrder.push("second"); }],
      ],
      true,
    );
    expect(syncOrder).toEqual(["first", "second"]);
  });

  test("fixture helpers remove temp roots and stop servers on a setup throw", async () => {
    const origServe = Bun.serve;

    // 1. createConfiguredProviderFixture: throw in Bun.serve cleans /tmp/fx-test-home-*
    {
      const before = new Set(readdirSync("/tmp").filter((n) => n.startsWith("fx-test-home-")));
      (Bun as unknown as { serve: typeof Bun.serve }).serve = (() => {
        throw new Error("forced-chat-completions-serve-fail");
      }) as unknown as typeof Bun.serve;
      try {
        expect(() => createConfiguredProviderFixture()).toThrow("forced-chat-completions-serve-fail");
      } finally {
        (Bun as unknown as { serve: typeof Bun.serve }).serve = origServe;
      }
      expect(readdirSync("/tmp").filter((n) => n.startsWith("fx-test-home-") && !before.has(n))).toEqual([]);
    }

    // 2. Profile constructor (shell-sessions.ts): throw in mkdirSync cleans /tmp/fx-test-home-*
    {
      const before = new Set(readdirSync("/tmp").filter((n) => n.startsWith("fx-test-home-")));
      expect(() => new Profile("bad/nested/label")).toThrow("ENOENT");
      expect(readdirSync("/tmp").filter((n) => n.startsWith("fx-test-home-") && !before.has(n))).toEqual([]);
    }

    // 3. startRemoteSetupFixture: throw after startFakeVercelApi closes server port and removes dir
    {
      const before = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("fx-remote-setup-")));
      const ports: number[] = [];
      (Bun as unknown as { serve: typeof Bun.serve }).serve = ((...args: Parameters<typeof Bun.serve>) => {
        const server = origServe(...args);
        if (typeof server.port === "number") ports.push(server.port);
        return server;
      }) as typeof Bun.serve;
      try {
        expect(() => startRemoteSetupFixture({ teams: [] })).toThrow();
      } finally {
        (Bun as unknown as { serve: typeof Bun.serve }).serve = origServe;
      }
      expect(ports.length).toBeGreaterThanOrEqual(1);
      for (const port of ports) {
        let open = false;
        try {
          const socket = await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } });
          open = true;
          socket.end();
        } catch {}
        expect(open).toBe(false);
      }
      expect(readdirSync(tmpdir()).filter((n) => n.startsWith("fx-remote-setup-") && !before.has(n))).toEqual([]);
    }
  });
});
