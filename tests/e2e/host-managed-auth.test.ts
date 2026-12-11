// e2e-matrix
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFx } from "../evals/eval-helpers";
import { TmuxSession } from "./tmux-helpers";

const TIMEOUT = 30_000;

type CapturedRequest = {
  path: string;
  method: string;
  headers: Headers;
};

describe("host-managed authentication", () => {
  let root = "";
  let home = "";
  let workspace = "";
  let requests: CapturedRequest[] = [];
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl = "";
  let codexUnauthorizedResponses = 0;
  // Replies the Codex and Grok fakes cut short before any text.
  let emptyLengthReplies = 0;
  const responseBodies: Array<{ path: string; body: string }> = [];

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "fx-host-managed-auth-"));
    home = join(root, "home");
    workspace = join(root, "workspace");
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        requests.push({
          path,
          method: request.method,
          headers: new Headers(request.headers),
        });
        if (path === "/codex/models") {
          return Response.json({ models: [{
            slug: "gpt-5.4-mini",
            visibility: "list",
            supported_in_api: true,
            priority: 1,
            supported_reasoning_levels: [{ effort: "low" }],
            additional_speed_tiers: [],
            input_modalities: ["text"],
            context_window: 272000,
          }, {
            slug: "gpt-5.6-luna",
            visibility: "list",
            supported_in_api: true,
            priority: 2,
            supported_reasoning_levels: [{ effort: "medium" }],
            additional_speed_tiers: [],
            input_modalities: ["text"],
            context_window: 272000,
          }] });
        }
        if (path === "/codex/responses" || path === "/grok/responses") {
          responseBodies.push({ path, body: await request.text() });
          if (emptyLengthReplies > 0) {
            emptyLengthReplies -= 1;
            return new Response(
              'data: {"type":"response.incomplete","response":{"id":"resp_empty_length","status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output":[],"usage":{"input_tokens":4,"output_tokens":4096}}}\n\n',
              { headers: { "content-type": "text/event-stream" } },
            );
          }
        }
        if (path === "/codex/responses") {
          if (codexUnauthorizedResponses > 0) {
            codexUnauthorizedResponses -= 1;
            return Response.json({ error: { message: "host rejected request" } }, { status: 401 });
          }
          return new Response(
            'data: {"type":"response.output_text.delta","delta":"CODEX_HOST_MANAGED_OK"}\n\n' +
              'data: {"type":"response.completed","response":{"id":"resp_codex_host","status":"completed","usage":{"input_tokens":4,"output_tokens":2}}}\n\n',
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        if (path === "/grok/models") {
          return Response.json({ data: [{
            id: "grok-subscription-only",
            model: "grok-subscription-only",
            api_backend: "responses",
            context_window: 1000000,
            supports_reasoning_effort: false,
            reasoning_efforts: [],
          }, {
            id: "grok-4.20",
            model: "grok-4.20",
            api_backend: "responses",
            context_window: 1000000,
            supports_reasoning_effort: false,
            reasoning_efforts: [],
          }] });
        }
        if (path === "/grok/modalities") {
          return Response.json({ models: [{
            id: "grok-4.20",
            input_modalities: ["text"],
            output_modalities: ["text"],
          }] });
        }
        if (path === "/grok/responses") {
          return new Response(
            'data: {"type":"response.output_text.delta","delta":"GROK_HOST_MANAGED_OK"}\n\n' +
              'data: {"type":"response.completed","response":{"id":"resp_grok_host","status":"completed","usage":{"input_tokens":4,"output_tokens":2}}}\n\n',
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  });

  function env(): Record<string, string | undefined> {
    return {
      HOME: home,
      AI_GATEWAY_API_KEY: undefined,
      VERCEL_OIDC_TOKEN: undefined,
      JUNKET_AUTH_MODE: "host-managed",
      JUNKET_DISABLE_KEYCHAIN: "1",
      JUNKET_TEST_SKIP_ONBOARDING: "1",
      JUNKET_SOUND: "0",
      JUNKET_TEST_OPENAI_CODEX_MODELS_URL: `${baseUrl}/codex/models`,
      JUNKET_TEST_OPENAI_CODEX_RESPONSES_URL: `${baseUrl}/codex/responses`,
      JUNKET_TEST_XAI_GROK_MODELS_URL: `${baseUrl}/grok/models`,
      JUNKET_TEST_XAI_GROK_MODALITIES_URL: `${baseUrl}/grok/modalities`,
      JUNKET_TEST_XAI_GROK_RESPONSES_URL: `${baseUrl}/grok/responses`,
    };
  }

  test("runs Codex and Grok without local authentication headers", async () => {
    const childEnv = env();
    const status = await runFx(["status", "--json"], { cwd: workspace, env: childEnv });
    expect(status.code).toBe(0);
    expect(status.stderr).toBe("");
    expect(JSON.parse(status.stdout).auth).toBe("host managed");

    // A well-formed auth command answers from the host. Arguments are checked
    // before the host-managed gate, so a malformed one stays a usage error,
    // and `junket logout` needs a provider (D-25).
    for (const command of [["login"], ["login", "codex"], ["logout", "codex"]]) {
      const result = await runFx(command, { cwd: workspace, env: childEnv });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe("Authentication is managed by the host.\n");
    }
    const apiKey = await runFx(["login", "--api-key"], { cwd: workspace, env: childEnv });
    expect(apiKey.code).toBe(2);
    expect(apiKey.stdout).toBe("");
    expect(apiKey.stderr).toBe("junket login: --api-key works only with google\n");
    const bareLogout = await runFx(["logout"], { cwd: workspace, env: childEnv });
    expect(bareLogout.code).toBe(2);
    expect(bareLogout.stdout).toBe("");
    expect(bareLogout.stderr).toBe("usage: junket logout google|codex|grok [--disconnect]\n");
    // `junket setup` is removed: the host does not answer for it, and junket names its replacement.
    const setup = await runFx(["setup"], { cwd: workspace, env: childEnv });
    expect(setup.code).toBe(2);
    expect(setup.stdout).toBe("");
    expect(setup.stderr).toBe("junket: junket setup was removed; use junket login google --api-key\n");
    expect(existsSync(join(home, ".junket", "auth.json"))).toBe(false);

    // `.gateway` is a host route with no bundle in the native set
    // (`src/builtins/providers.zig:19-21`), and no CLI surface parses the name
    // (D-20), so Codex and Grok are the providers a person can reach here.
    for (const [provider, marker] of [
      ["codex", "CODEX_HOST_MANAGED_OK"],
      ["grok", "GROK_HOST_MANAGED_OK"],
    ] as const) {
      const selected = await runFx(["provider", provider], {
        cwd: workspace,
        env: childEnv,
        timeoutMs: TIMEOUT,
      });
      expect(selected.code).toBe(0);
      expect(selected.stderr).toBe("");

      const models = await runFx(["models", "--json"], {
        cwd: workspace,
        env: childEnv,
        timeoutMs: TIMEOUT,
      });
      expect(models.code).toBe(0);
      expect(models.stderr).toBe("");
      if (provider === "grok") {
        expect(JSON.parse(models.stdout).ids).toEqual(["grok-subscription-only", "grok-4.20"]);
        const settings = JSON.parse(readFileSync(join(home, ".junket", "settings.json"), "utf8"));
        expect(settings.provider).toBe("grok");
        expect(settings.models.grok).toBe("grok-subscription-only");
      }

      const asked = await runFx(["ask", "--json", "--no-save", "Reply once."], {
        cwd: workspace,
        env: childEnv,
        timeoutMs: TIMEOUT,
      });
      expect(asked.code).toBe(0);
      expect(asked.stderr).toBe("");
      expect(asked.stdout).toContain(marker);
    }

    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request.headers.get("authorization"), request.path).toBeNull();
      expect(request.headers.get("x-vercel-ai-gateway-team"), request.path).toBeNull();
      expect(request.headers.get("chatgpt-account-id"), request.path).toBeNull();
      expect(request.headers.get("x-xai-token-auth"), request.path).toBeNull();
      expect(request.headers.get("x-authenticateresponse"), request.path).toBeNull();
      expect(request.headers.get("x-grok-user-id"), request.path).toBeNull();
      expect(request.headers.get("x-userid"), request.path).toBeNull();
    }
    expect(existsSync(join(home, ".junket", "auth.json"))).toBe(false);
  }, TIMEOUT);

  test("rejects malformed auth mode before provider I/O", async () => {
    const before = requests.length;
    const result = await runFx(["ask", "--json", "--no-save", "Do nothing."], {
      cwd: workspace,
      env: { ...env(), JUNKET_AUTH_MODE: "host_managed" },
      timeoutMs: TIMEOUT,
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("JUNKET_AUTH_MODE must be local or host-managed");
    expect(requests.length).toBe(before);
  }, TIMEOUT);

  test("final provider 401 does not enter local refresh or replay", async () => {
    const childEnv = env();
    const selected = await runFx(["provider", "codex"], {
      cwd: workspace,
      env: childEnv,
      timeoutMs: TIMEOUT,
    });
    expect(selected.code).toBe(0);

    const before = requests.filter((request) => request.path === "/codex/responses").length;
    codexUnauthorizedResponses = 1;
    const asked = await runFx(["ask", "--json", "--no-save", "Reply once."], {
      cwd: workspace,
      env: childEnv,
      timeoutMs: TIMEOUT,
    });
    expect(asked.code).toBe(1);
    const after = requests.filter((request) => request.path === "/codex/responses").length;
    expect(after - before).toBe(1);
    expect(existsSync(join(home, ".junket", "auth.json"))).toBe(false);
  }, TIMEOUT);

  test("an empty reply cut short gets a note with junket's limit through Grok and at low effort through Codex", async () => {
    const childEnv = env();
    const turnBodies = (path: string) => responseBodies
      .filter((entry) => entry.path === path && !entry.body.includes("Generate a short title"))
      .map((entry) => JSON.parse(entry.body) as { max_output_tokens?: number; reasoning?: { effort?: string } });
    for (const provider of ["codex", "grok"] as const) {
      const selected = await runFx(["provider", provider], {
        cwd: workspace,
        env: childEnv,
        timeoutMs: TIMEOUT,
      });
      expect(selected.code).toBe(0);
      const path = `/${provider}/responses`;
      const before = turnBodies(path).length;
      emptyLengthReplies = 1;
      const asked = await runFx(["ask", "--json", "--no-save", "Reply once."], {
        cwd: workspace,
        env: childEnv,
        timeoutMs: TIMEOUT,
      });
      emptyLengthReplies = 0;
      const sent = turnBodies(path).slice(before);
      expect(asked.code).toBe(0);
      expect(sent[0]!.max_output_tokens).toBeUndefined();
      if (provider === "codex") {
        // The Codex endpoint ignores junket's limit, so the request after the
        // note asks for less reasoning instead, which the selected model
        // offers.
        expect(sent).toHaveLength(2);
        expect(sent[1]!.max_output_tokens).toBeUndefined();
        expect(sent[0]!.reasoning?.effort).toBeUndefined();
        expect(sent[1]!.reasoning?.effort).toBe("low");
        expect(JSON.stringify(sent[1])).toContain("before any text or tool call, likely while thinking.");
        expect(asked.stderr).toContain("Asking the model to take a smaller step, at low effort.");
        expect(asked.stderr).not.toContain("The next requests allow");
        expect(asked.stdout).toContain("CODEX_HOST_MANAGED_OK");
      } else {
        expect(sent).toHaveLength(2);
        expect(sent[1]!.max_output_tokens).toBe(32_768);
        expect(JSON.stringify(sent[1])).toContain("before any text or tool call, likely while thinking.");
        expect(asked.stderr).toContain("Asking the model to take a smaller step. The next requests allow 32768 output tokens.");
        expect(asked.stdout).toContain("GROK_HOST_MANAGED_OK");
      }
    }
  }, TIMEOUT * 2);

  test("interactive host-managed session streams through the same authority", async () => {
    const childEnv = env();
    const selected = await runFx(["provider", "codex"], {
      cwd: workspace,
      env: childEnv,
      timeoutMs: TIMEOUT,
    });
    expect(selected.code).toBe(0);

    const stderrPath = join(root, "tui.stderr");
    const tracePath = join(root, "tui.trace");
    const before = requests.length;
    const session = await TmuxSession.create({
      cwd: workspace,
      env: {
        ...childEnv,
        JUNKET_TRACE_LOG: tracePath,
        JUNKET_TRACE_SCOPES: "auth,session,worker,gateway",
      },
      stderrPath,
      isolated: true,
    });
    try {
      await session.waitForComposer(TIMEOUT);
      await session.sendText("Reply once.");
      const pane = await session.waitForText("CODEX_HOST_MANAGED_OK", TIMEOUT);
      expect(pane).toContain("CODEX_HOST_MANAGED_OK");
    } catch (error) {
      const trace = existsSync(tracePath) ? readFileSync(tracePath, "utf8") : "<no trace>";
      throw new Error(`${String(error)}\ntrace:\n${trace}`);
    } finally {
      await session.kill();
    }

    expect(readFileSync(stderrPath, "utf8")).toBe("");
    expect(requests.length).toBeGreaterThan(before);
    for (const request of requests.slice(before)) {
      expect(request.headers.get("authorization"), request.path).toBeNull();
      expect(request.headers.get("x-vercel-ai-gateway-team"), request.path).toBeNull();
    }
  }, TIMEOUT * 2);
});
