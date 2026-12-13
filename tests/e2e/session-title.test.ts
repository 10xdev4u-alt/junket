// e2e-matrix
import { expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { traceReportNames, waitForNewTraceReport, type TraceReport } from "./trace-report";
import { JUNKET_BIN, runFx } from "../evals/eval-helpers";
import { endedLogLines, logLines, rootSessionIds, storeRoot } from "./saved-sessions";
import {
  bearer,
  rotateFxLogin,
  signInFxLoginToTeam,
  startFakeIssuer,
  storedFxLoginToken,
  unauthorized,
  writeFxLogin,
} from "./fx-login-fakes";
import {
  fakeGatewayFinalText,
  fakeShellRun,
  startDynamicFakeGateway,
  TmuxSession,
  tmuxAvailable,
} from "./tmux-helpers";
import { configureFakeGatewayConnection, startFxDynamicGateway } from "./fixtures/configured-connection";

const MAIN_MODEL = "openai/gpt-5.5";
const TITLE_MODEL = "openai/gpt-5.6-luna";
const GENERATED_TITLE = "Renderer Loop Refactor";

type FixtureRoot = {
  root: string;
  home: string;
  workspace: string;
};

function createFixtureRoot(label: string, settings: string = "{}"): FixtureRoot {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `fx-session-title-${label}-`)));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  mkdirSync(join(home, ".junket"), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(home, ".junket", "settings.json"), settings);
  return { root, home, workspace: realpathSync(workspace) };
}

/// A fake gateway the run reaches through a configured connection, written
/// into its home. The built-in gateway route is host-only (D-20), so a fake
/// that only served the gateway wire would answer nothing.
async function startGateway(
  root: FixtureRoot,
  response: (body: string) => Response | Promise<Response>,
  options: NonNullable<Parameters<typeof startFxDynamicGateway>[1]> = {},
) {
  const gateway = startFxDynamicGateway(response, options);
  await configureFakeGatewayConnection(join(root.home, ".junket"), gateway.baseUrl, MAIN_MODEL, {
    replace: true,
    titleModel: TITLE_MODEL,
  });
  return gateway;
}

async function startTitleAwareGateway(root: FixtureRoot, waitForTracePath?: string) {
  let titleSent = false;
  return startGateway(root, async () => {
    if (waitForTracePath) {
      await waitUntil(
        () => titleSent && traceHas(waitForTracePath, "event=title_generation_done"),
        "the title task to finish before the main answer",
      );
    }
    return fakeGatewayFinalText("MAIN_ANSWER_OK");
  }, {
    models: [{ id: MAIN_MODEL, type: "language", tags: ["tool-use"] }],
    titleResponses: [() => {
      titleSent = true;
      return fakeGatewayFinalText(GENERATED_TITLE);
    }],
  });
}

function baseEnv(root: FixtureRoot) {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: root.home,
    AI_GATEWAY_API_KEY: undefined,
    VERCEL_OIDC_TOKEN: undefined,
    JUNKET_GATEWAY_BASE_URL: undefined,
    JUNKET_GATEWAY_CHAT_URL: undefined,
    JUNKET_TEST_GATEWAY_CHAT_URL: undefined,
    JUNKET_TEST_GATEWAY_MODELS_URL: undefined,
    JUNKET_DISABLE_KEYCHAIN: "1",
    JUNKET_E2E_DISABLE_DOTENV: "1",
    JUNKET_SOUND: "0",
    JUNKET_TEST_SKIP_ONBOARDING: "1",
    JUNKET_MODEL: MAIN_MODEL,
    JUNKET_PERMISSION_MODE: "full-access",
    JUNKET_MAX_AGENT_STEPS: "2",
  };
}

/// Each saved session's title: its log's newest title setting. `read` is `endedLogLines` once junket has exited.
function sessionTitles(root: FixtureRoot, read: typeof logLines = logLines): string[] {
  if (!existsSync(storeRoot(root.home))) return [];
  return rootSessionIds(root.home).flatMap((id) => {
    const title = (read(root.home, id) as any[]).filter((line) => line.kind === "set" && line.key === "title").at(-1)?.value;
    return typeof title === "string" ? [title] : [];
  });
}

function titleRequests(gateway: Awaited<ReturnType<typeof startTitleAwareGateway>>) {
  return gateway.titleRequests;
}

test("junket ask generates a model title for a fresh session", async () => {
  const root = createFixtureRoot("ask");
  const tracePath = join(root.root, "trace.log");
  const gateway = await startTitleAwareGateway(root, tracePath);
  try {
    const result = await runFx(["ask", "refactor the renderer loop to fix the crash"], {
      cwd: root.workspace,
      env: { ...baseEnv(root), JUNKET_TRACE_LOG: tracePath, JUNKET_TRACE_SCOPES: "session" },
      timeoutMs: 30_000,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("MAIN_ANSWER_OK");

    const titleCalls = titleRequests(gateway);
    expect(titleCalls.length).toBe(1);
    // The gateway names the title model in a header; a configured connection
    // names it in the request body, as Chat Completions does.
    expect(JSON.parse(titleCalls[0].body).model).toBe(TITLE_MODEL);
    expect(titleCalls[0].body).toContain("refactor the renderer loop");

    expect(sessionTitles(root, endedLogLines)).toContain(GENERATED_TITLE);

    const list = await runFx(["sessions", "--json"], {
      cwd: root.workspace,
      env: baseEnv(root),
      timeoutMs: 15_000,
    });
    expect(list.code).toBe(0);
    expect(list.stdout).toContain(GENERATED_TITLE);
  } finally {
    gateway.stop();
    rmSync(root.root, { recursive: true, force: true });
  }
}, 60_000);

/// Each request's AI Gateway routing.
function gatewayRouting(body: string): { order?: string[]; only?: string[] } {
  const options = JSON.parse(body).providerOptions?.gateway ?? {};
  return { order: options.order, only: options.only };
}

// provider_strict keeps every AI Gateway request with the listed providers,
// the session title and the safety review too; the order alone stays a
// preference for the agent's own requests.
// A configured Chat Completions connection refuses a provider_order outright
// (src/gateway/chat_completions_protocol.zig:93), so the gateway routing
// envelope these two drive has no request to travel on here.
for (const strict of [false, true]) {
  test.skip(`junket ask sends provider_order ${strict ? "with provider_strict as only on its title and its safety review too" : "on its own requests only"}`, async () => {
    const order = ["azure", "anthropic"];
    const root = createFixtureRoot(`routing-${strict}`, JSON.stringify({ provider_order: order, provider_strict: strict }));
    const marker = join(root.workspace, "reviewed.txt");
    let titleSent!: () => void;
    const titled = new Promise<void>((resolve) => (titleSent = resolve));
    let calls = 0;
    const gateway = await startGateway(root, async () => {
      calls += 1;
      if (calls > 1) return fakeGatewayFinalText("MAIN_ANSWER_OK");
      // The title goes out before the first reply, so junket ask cannot end before it.
      await titled;
      return fakeShellRun("strict_review_1", `printf reviewed > ${JSON.stringify(marker)}`);
    }, {
      models: [{ id: MAIN_MODEL, type: "language", tags: ["tool-use"] }],
      titleResponses: [() => {
        titleSent();
        return fakeGatewayFinalText(GENERATED_TITLE);
      }],
    });
    try {
      const result = await runFx(["ask", "write the review marker file"], {
        cwd: root.workspace,
        env: { ...baseEnv(root), JUNKET_PERMISSION_MODE: "auto", JUNKET_MAX_AGENT_STEPS: "4" },
        timeoutMs: 30_000,
      });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("MAIN_ANSWER_OK");
      expect(readFileSync(marker, "utf8")).toBe("reviewed");

      const agent = strict ? { order: undefined, only: order } : { order, only: undefined };
      const side = strict ? { order: undefined, only: order } : { order: undefined, only: undefined };
      expect(gateway.requests.map((request) => gatewayRouting(request.body))).toEqual([agent, agent]);
      expect(gateway.titleRequests.map((request) => gatewayRouting(request.body))).toEqual([side]);
      expect(gateway.classifierRequests.map((request) => gatewayRouting(request.body))).toEqual([side]);
    } finally {
      gateway.stop();
      rmSync(root.root, { recursive: true, force: true });
    }
  }, 60_000);
}

// A routing value junket cannot use stops the run before any request, as the
// same value in a settings file or a flag does: under provider_strict a
// dropped list would send data past the providers the person allowed.
for (const [name, value, rule] of [
  ["JUNKET_PROVIDER_ORDER", "a,b,c,d,e,f,g,h,i", "JUNKET_PROVIDER_ORDER accepts comma-separated provider slugs"],
  ["JUNKET_PROVIDER_STRICT", "maybe", "JUNKET_PROVIDER_STRICT accepts 1, true, on, yes, 0, false, off, or no"],
  ["JUNKET_REVIEW_MODEL", "bad\x07model", "JUNKET_REVIEW_MODEL accepts a model id: UTF-8 text of at most 1024 bytes with no control characters"],
] as const) {
  test(`junket ask refuses a ${name} value it cannot use before any request`, async () => {
    const root = createFixtureRoot(`refused-${name}`, JSON.stringify({ provider_order: ["azure"], provider_strict: true }));
    const gateway = await startGateway(root, () => fakeGatewayFinalText("MAIN_ANSWER_OK"), {
      models: [{ id: MAIN_MODEL, type: "language", tags: ["tool-use"] }],
    });
    try {
      const result = await runFx(["ask", "write the review marker file"], {
        cwd: root.workspace,
        env: { ...baseEnv(root), [name]: value },
        timeoutMs: 30_000,
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(rule);
      expect(result.stdout).not.toContain("MAIN_ANSWER_OK");
      expect(gateway.requests).toEqual([]);
      expect(gateway.titleRequests).toEqual([]);
    } finally {
      gateway.stop();
      rmSync(root.root, { recursive: true, force: true });
    }
  }, 60_000);
}

// A review request the provider refuses gives no decision, and junket ask
// holds the action. The gateway refuses it for a provider list it cannot
// serve; on a configured connection the server's own error stands in, and
// the held-action path is the same.
test("junket ask holds an action whose safety review the provider refuses", async () => {
  const root = createFixtureRoot("routing-refused");
  const marker = join(root.workspace, "refused.txt");
  const message = "No provider in the allowed list serves this model.";
  let calls = 0;
  const gateway = await startGateway(root, async () => {
    calls += 1;
    if (calls === 1) return fakeShellRun("strict_refused_1", `printf refused > ${JSON.stringify(marker)}`);
    return fakeGatewayFinalText("HELD_ANSWER_OK");
  }, {
    models: [{ id: MAIN_MODEL, type: "language", tags: ["tool-use"] }],
    classifierResponses: [new Response(
      JSON.stringify({ error: { message, type: "no_providers_available", param: { name: "RestrictedProvidersError", message } } }),
      { status: 403, headers: { "content-type": "application/json" } },
    )],
  });
  try {
    const result = await runFx(["ask", "write the refused marker file"], {
      cwd: root.workspace,
      env: { ...baseEnv(root), JUNKET_PERMISSION_MODE: "auto", JUNKET_MAX_AGENT_STEPS: "4" },
      timeoutMs: 30_000,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("HELD_ANSWER_OK");
    expect(existsSync(marker)).toBe(false);
    expect(gateway.classifierRequests).toHaveLength(1);
    // The agent reads that the review gave no decision and the action is
    // held, not a pass.
    expect(gateway.requests).toHaveLength(2);
    expect(gateway.requests[1]!.body).toContain("Safety reviewer unavailable; action held");
  } finally {
    gateway.stop();
    rmSync(root.root, { recursive: true, force: true });
  }
}, 60_000);

test("junket ask keeps the derived title when session_titles is off", async () => {
  const root = createFixtureRoot("disabled", JSON.stringify({ session_titles: false }));
  const gateway = await startTitleAwareGateway(root);
  try {
    const result = await runFx(["ask", "refactor the renderer loop to fix the crash"], {
      cwd: root.workspace,
      env: baseEnv(root),
      timeoutMs: 30_000,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("MAIN_ANSWER_OK");
    expect(titleRequests(gateway).length).toBe(0);
    // A torn first line would hide the session from rootSessionIds, so the derived title must be there.
    const titles = sessionTitles(root, endedLogLines);
    expect(titles).toHaveLength(1);
    expect(titles[0]).toContain("refactor the renderer loop");
    expect(titles).not.toContain(GENERATED_TITLE);
  } finally {
    gateway.stop();
    rmSync(root.root, { recursive: true, force: true });
  }
}, 45_000);

test("junket ask keeps the derived title when the title model output is unusable", async () => {
  const root = createFixtureRoot("unusable");
  const tracePath = join(root.root, "trace.log");
  let titleSent = false;
  const gateway = await startGateway(root, async () => {
    await waitUntil(
      () => titleSent && traceHas(tracePath, "event=title_generation_done status=unavailable"),
      "the unusable title task to finish before the main answer",
    );
    return fakeGatewayFinalText("MAIN_ANSWER_OK");
  }, {
    models: [{ id: MAIN_MODEL, type: "language", tags: ["tool-use"] }],
    titleResponses: [() => {
      titleSent = true;
      return fakeGatewayFinalText("\n  \n");
    }],
  });
  try {
    const result = await runFx(["ask", "refactor the renderer loop to fix the crash"], {
      cwd: root.workspace,
      env: { ...baseEnv(root), JUNKET_TRACE_LOG: tracePath, JUNKET_TRACE_SCOPES: "session" },
      timeoutMs: 30_000,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("MAIN_ANSWER_OK");
    expect(traceHas(tracePath, "event=title_generation_done status=unavailable")).toBe(true);
    expect(traceHas(tracePath, "reason=exit_no_wait")).toBe(false);
    const titles = sessionTitles(root, endedLogLines);
    expect(titles.length).toBe(1);
    expect(titles[0]).toContain("refactor the renderer loop");
    expect(titles[0]).not.toBe(GENERATED_TITLE);
    expect(titles[0].length).toBeGreaterThan(0);
  } finally {
    gateway.stop();
    rmSync(root.root, { recursive: true, force: true });
  }
}, 60_000);

test("junket ask exits soon after its answer while the title request never answers", async () => {
  const root = createFixtureRoot("title-hang");
  const tracePath = join(root.root, "trace.log");
  let titleArrived = false;
  let markTitleArrived!: () => void;
  const titleArrivedPromise = new Promise<void>((resolve) => {
    markTitleArrived = () => {
      titleArrived = true;
      resolve();
    };
  });
  let answerReleasedAt = 0;
  const gateway = await startGateway(root, async () => {
    await titleArrivedPromise;
    answerReleasedAt = Date.now();
    return fakeGatewayFinalText("MAIN_ANSWER_OK");
  }, {
    models: [{ id: MAIN_MODEL, type: "language", tags: ["tool-use"] }],
    titleResponses: [() => {
      markTitleArrived();
      return new Promise<Response>(() => {});
    }],
  });
  try {
    const result = await runFx(["ask", "refactor the renderer loop to fix the crash"], {
      cwd: root.workspace,
      env: { ...baseEnv(root), JUNKET_TRACE_LOG: tracePath, JUNKET_TRACE_SCOPES: "session" },
      timeoutMs: 30_000,
    });
    const elapsedMs = Date.now() - answerReleasedAt;
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("MAIN_ANSWER_OK");
    expect(titleArrived).toBe(true);
    // junket ask cancels a pending title at exit with zero wait instead of holding
    // exit for the 2 s grace or 15 s deadline.
    expect(elapsedMs).toBeLessThan(1_000);
    expect(readFileSync(tracePath, "utf8")).toContain("event=title_generation_dropped reason=exit_no_wait");

    // The session keeps the title derived from its first prompt.
    const titles = sessionTitles(root, endedLogLines);
    expect(titles).toHaveLength(1);
    expect(titles[0]).toContain("refactor the renderer loop");
    const list = await runFx(["sessions", "--json"], {
      cwd: root.workspace,
      env: baseEnv(root),
      timeoutMs: 15_000,
    });
    expect(list.code).toBe(0);
    expect(list.stdout).toContain(titles[0]);
  } finally {
    gateway.stop();
    rmSync(root.root, { recursive: true, force: true });
  }
}, 45_000);

test("junket ask exits right after its answer when a title takes 3 s and junket sessions --json keeps the fallback title", async () => {
  const root = createFixtureRoot("title-slow-3s");
  const tracePath = join(root.root, "trace.log");
  let titleArrived = false;
  let markTitleArrived!: () => void;
  const titleArrivedPromise = new Promise<void>((resolve) => {
    markTitleArrived = () => {
      titleArrived = true;
      resolve();
    };
  });
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  let answerReleasedAt = 0;
  const gateway = await startGateway(root, async () => {
    await titleArrivedPromise;
    answerReleasedAt = Date.now();
    return fakeGatewayFinalText("MAIN_ANSWER_OK");
  }, {
    models: [{ id: MAIN_MODEL, type: "language", tags: ["tool-use"] }],
    titleResponses: [() => {
      markTitleArrived();
      return new Promise<Response>((resolve) => {
        slowTimer = setTimeout(() => resolve(fakeGatewayFinalText(GENERATED_TITLE)), 3_000);
      });
    }],
  });
  try {
    const result = await runFx(["ask", "refactor the renderer loop to fix the crash"], {
      cwd: root.workspace,
      env: { ...baseEnv(root), JUNKET_TRACE_LOG: tracePath, JUNKET_TRACE_SCOPES: "session" },
      timeoutMs: 30_000,
    });
    const elapsedMs = Date.now() - answerReleasedAt;
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("MAIN_ANSWER_OK");
    expect(titleArrived).toBe(true);
    expect(elapsedMs).toBeLessThan(1_000);
    expect(readFileSync(tracePath, "utf8")).toContain("event=title_generation_dropped reason=exit_no_wait");

    const list = await runFx(["sessions", "--json"], {
      cwd: root.workspace,
      env: baseEnv(root),
      timeoutMs: 15_000,
    });
    expect(list.code).toBe(0);
    const parsed = JSON.parse(list.stdout) as { sessions: Array<{ title: string }> };
    expect(parsed.sessions).toHaveLength(1);
    expect(parsed.sessions[0]!.title).toBe("refactor the renderer loop to fix the crash");
    expect(parsed.sessions[0]!.title).not.toBe(GENERATED_TITLE);
  } finally {
    if (slowTimer) clearTimeout(slowTimer);
    gateway.stop();
    rmSync(root.root, { recursive: true, force: true });
  }
}, 45_000);

test("junket ask keeps a generated title that finishes before the answer without waiting at exit", async () => {
  const root = createFixtureRoot("title-fast-ready");
  const tracePath = join(root.root, "trace.log");
  const gateway = await startGateway(root, async () => {
    await waitUntil(() => traceHas(tracePath, "event=title_generation_done status=generated"), "the title task to finish before the main answer");
    return fakeGatewayFinalText("MAIN_ANSWER_OK");
  }, {
    models: [{ id: MAIN_MODEL, type: "language", tags: ["tool-use"] }],
    titleResponses: [() => fakeGatewayFinalText(GENERATED_TITLE)],
  });
  try {
    const result = await runFx(["ask", "refactor the renderer loop to fix the crash"], {
      cwd: root.workspace,
      env: { ...baseEnv(root), JUNKET_TRACE_LOG: tracePath, JUNKET_TRACE_SCOPES: "session" },
      timeoutMs: 30_000,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("MAIN_ANSWER_OK");
    expect(sessionTitles(root, endedLogLines)).toContain(GENERATED_TITLE);
    expect(readFileSync(tracePath, "utf8")).not.toContain("event=title_generation_dropped");

    const list = await runFx(["sessions", "--json"], {
      cwd: root.workspace,
      env: baseEnv(root),
      timeoutMs: 15_000,
    });
    expect(list.code).toBe(0);
    const parsed = JSON.parse(list.stdout) as { sessions: Array<{ title: string }> };
    expect(parsed.sessions).toHaveLength(1);
    expect(parsed.sessions[0]!.title).toBe(GENERATED_TITLE);
  } finally {
    gateway.stop();
    rmSync(root.root, { recursive: true, force: true });
  }
}, 45_000);

test("junket ask exits promptly on SIGINT while its title request never answers", async () => {
  const root = createFixtureRoot("interrupt");
  let chatArrived!: () => void;
  let titleArrived!: () => void;
  const chatRequest = new Promise<void>((resolve) => { chatArrived = resolve; });
  const titleRequest = new Promise<void>((resolve) => { titleArrived = resolve; });
  // Neither request ever gets response headers.
  const gateway = await startGateway(root, () => {
    chatArrived();
    return new Promise<Response>(() => {});
  }, {
    models: [{ id: MAIN_MODEL, type: "language", tags: ["tool-use"] }],
    titleResponses: [() => {
      titleArrived();
      return new Promise<Response>(() => {});
    }],
  });
  const child = Bun.spawn([JUNKET_BIN, "ask", "refactor the renderer loop to fix the crash"], {
    cwd: root.workspace,
    env: baseEnv(root),
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    await Promise.all([chatRequest, titleRequest]);
    const signalledAt = Date.now();
    child.kill("SIGINT");
    // The title call's own deadline is 15 s, so an exit that waits for it
    // lands far past this bound.
    const code = await Promise.race([child.exited, Bun.sleep(8_000).then(() => null)]);
    expect(Date.now() - signalledAt).toBeLessThan(2_000);
    expect(code).toBe(130);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    gateway.stop();
    rmSync(root.root, { recursive: true, force: true });
  }
}, 30_000);

const SKIP_TMUX = !tmuxAvailable();

function traceTmpDir(root: FixtureRoot): string {
  const dir = join(root.root, "tmp");
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function captureTraceReport(tui: TmuxSession, root: FixtureRoot): Promise<TraceReport> {
  const before = new Set(traceReportNames(traceTmpDir(root)));
  await tui.sendText("/trace");
  // The file name shows before its content is written, so this waits for
  // the report's end record.
  return waitForNewTraceReport(traceTmpDir(root), before);
}

test.skipIf(SKIP_TMUX)("tui trace report shows an installed session title", async () => {
  const root = createFixtureRoot("tui-trace", JSON.stringify({ status_line: { session: true } }));
  const gateway = await startTitleAwareGateway(root);
  let tui: TmuxSession | undefined;
  try {
    tui = await TmuxSession.create({
      cmd: JSON.stringify(JUNKET_BIN),
      cwd: root.workspace,
      isolated: true,
      remainOnExit: true,
      env: { ...baseEnv(root), TMPDIR: traceTmpDir(root) },
    });
    await tui.waitForStableComposer(15000);
    await tui.sendText("refactor the renderer loop to fix the crash");
    await tui.waitForText("MAIN_ANSWER_OK", 20000);
    await tui.waitForText(GENERATED_TITLE, 15000);

    const report = await captureTraceReport(tui, root);
    const title = report.one("session_title");
    expect(title.setting).toBe(true);
    expect(title.title).toBe(GENERATED_TITLE);
    expect(title.generation).toMatchObject({ status: "installed", model: TITLE_MODEL });
  } finally {
    await tui?.kill();
    gateway.stop();
    rmSync(root.root, { recursive: true, force: true });
  }
}, 60_000);

test.skipIf(SKIP_TMUX)("tui trace report explains why no session title was generated", async () => {
  const root = createFixtureRoot("tui-trace-failed");
  const gateway = await startGateway(root, _raw => fakeGatewayFinalText("MAIN_ANSWER_OK"), {
    models: [{ id: MAIN_MODEL, type: "language", tags: ["tool-use"] }],
    titleResponses: [fakeGatewayFinalText("\n  \n")],
  });
  let tui: TmuxSession | undefined;
  try {
    tui = await TmuxSession.create({
      cmd: JSON.stringify(JUNKET_BIN),
      cwd: root.workspace,
      isolated: true,
      remainOnExit: true,
      env: { ...baseEnv(root), TMPDIR: traceTmpDir(root) },
    });
    await tui.waitForStableComposer(15000);
    await tui.sendText("refactor the renderer loop to fix the crash");
    await tui.waitForText("MAIN_ANSWER_OK", 20000);

    // The title task finishes right after the fake gateway responds, but there
    // is no visible signal for a failed title, so retry while it is running.
    const deadline = Date.now() + 20_000;
    let generation: unknown;
    while (Date.now() < deadline) {
      const report = await captureTraceReport(tui, root);
      generation = report.one("session_title").generation;
      if ((generation as { status?: string }).status !== "running") break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    expect(generation).toMatchObject({ status: "failed", model: "openai/gpt-5.6-luna", reason: "unsanitizable" });
  } finally {
    await tui?.kill();
    gateway.stop();
    rmSync(root.root, { recursive: true, force: true });
  }
}, 60_000);

test.skipIf(SKIP_TMUX)("tui shows the generated session title", async () => {
  const root = createFixtureRoot("tui", JSON.stringify({ status_line: { session: true } }));
  const gateway = await startTitleAwareGateway(root);
  let tui: TmuxSession | undefined;
  try {
    tui = await TmuxSession.create({
      cmd: JSON.stringify(JUNKET_BIN),
      cwd: root.workspace,
      isolated: true,
      remainOnExit: true,
      env: baseEnv(root),
    });
    await tui.waitForStableComposer(15000);
    await tui.sendText("refactor the renderer loop to fix the crash");
    await tui.waitForText("MAIN_ANSWER_OK", 20000);
    await tui.waitForText(GENERATED_TITLE, 15000);
    expect(sessionTitles(root)).toContain(GENERATED_TITLE);
  } finally {
    await tui?.kill();
    gateway.stop();
    rmSync(root.root, { recursive: true, force: true });
  }
}, 60_000);

// Title requests made with a refreshable sign-in. Another junket process can
// refresh the shared junket login after this one has read it, so the token it holds
// in memory is rejected while the store already holds a newer one. The title
// request sends the stored token, and after a 401 sends once more only with a
// stored token that replaced the rejected one. It never refreshes the login
// itself (tests/tla/session_title/SessionTitle.tla BackgroundNeverRefreshes).

const FIRST_PROMPT = "refactor the renderer loop to fix the crash";

function loginEnv(root: FixtureRoot, gateway: { baseUrl: string; chatUrl: string }, issuer: { issuerUrl: string }) {
  return {
    ...baseEnv(root),
    AI_GATEWAY_API_KEY: undefined,
    VERCEL_OIDC_TOKEN: undefined,
    JUNKET_TEST_OAUTH_ISSUER_URL: issuer.issuerUrl,
    JUNKET_OAUTH_CLIENT_ID: "test-client",
    JUNKET_NO_OPEN_BROWSER: "1",
  };
}

/// A title channel that answers with the generated title only for `accepts`.
function titleFor(accepts: (token: string) => boolean) {
  return (_body: string, headers: Headers) =>
    accepts(bearer(headers)) ? fakeGatewayFinalText(GENERATED_TITLE) : unauthorized();
}

function titleTokens(gateway: ReturnType<typeof startDynamicFakeGateway>): string[] {
  return gateway.titleRequests.map((request) => bearer(request.headers));
}

function lastTitle(root: FixtureRoot, read: typeof logLines = logLines): string | undefined {
  return sessionTitles(root, read).at(-1);
}

function startLoginGateway(titles: Array<(body: string, headers: Headers) => Response>, waitForTracePath?: string) {
  return startDynamicFakeGateway(async () => {
    if (waitForTracePath) {
      await waitUntil(() => traceHas(waitForTracePath, "event=title_generation_done"), "the title task to finish before the main answer");
    }
    return fakeGatewayFinalText("MAIN_ANSWER_OK");
  }, {
    models: [{ id: MAIN_MODEL, type: "language", tags: ["tool-use"] }],
    titleResponses: titles,
  });
}

async function askWithLogin(label: string, titles: (home: string) => Array<(body: string, headers: Headers) => Response>) {
  const root = createFixtureRoot(label);
  const tracePath = join(root.root, "trace.log");
  const issuer = startFakeIssuer({ refresh: () => "unexpected-refresh" });
  writeFxLogin(root.home, issuer.issuerUrl, "launch-token");
  const gateway = startLoginGateway(titles(root.home), tracePath);
  try {
    const result = await runFx(["ask", FIRST_PROMPT], {
      cwd: root.workspace,
      env: { ...loginEnv(root, gateway, issuer), JUNKET_TRACE_LOG: tracePath, JUNKET_TRACE_SCOPES: "session" },
      timeoutMs: 30_000,
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("MAIN_ANSWER_OK");
    // A title request never refreshes the login all junket processes share.
    expect(issuer.refreshes).toHaveLength(0);
    return { tokens: titleTokens(gateway), title: lastTitle(root, endedLogLines), stored: storedFxLoginToken(root.home) };
  } finally {
    gateway.stop();
    issuer.stop();
    rmSync(root.root, { recursive: true, force: true });
  }
}

test.skip("junket ask keeps the derived title without refreshing the login when the gateway rejects the stored one", async () => {
  const rejected = titleFor(() => false);
  const run = await askWithLogin("login-401-stored", () => [rejected, rejected]);
  expect(run.tokens).toEqual(["launch-token"]);
  expect(run.stored).toBe("launch-token");
  expect(run.title).toContain("refactor the renderer loop");
}, 45_000);

test.skip("junket ask sends a rejected title with the login another junket already renewed, without refreshing", async () => {
  const accept = titleFor((token) => token === "other-fx-token");
  // The first title request arrives after another junket renewed the login.
  const run = await askWithLogin("login-401-renewed-elsewhere", (home) => [(body, headers) => {
    rotateFxLogin(home, "other-fx-token");
    return accept(body, headers);
  }, accept, accept]);
  expect(run.tokens).toEqual(["launch-token", "other-fx-token"]);
  expect(run.title).toBe(GENERATED_TITLE);
}, 45_000);

test.skip("junket ask sends the title at most twice while another junket keeps renewing the login", async () => {
  let renewals = 0;
  const run = await askWithLogin("login-401-always", (home) => Array.from({ length: 3 }, () => () => {
    renewals += 1;
    rotateFxLogin(home, `other-fx-token-${renewals}`);
    return unauthorized();
  }));
  expect(run.tokens).toEqual(["launch-token", "other-fx-token-1"]);
  expect(run.title).toContain("refactor the renderer loop");
}, 45_000);

test.skip("junket ask never sends the title with the login another junket signed in to another team", async () => {
  const any = titleFor(() => true);
  const run = await askWithLogin("login-other-team", (home) => [() => {
    signInFxLoginToTeam(home, "other-team-token", "team_other");
    return unauthorized();
  }, any, any]);
  expect(run.tokens).toEqual(["launch-token"]);
  expect(run.stored).toBe("other-team-token");
  expect(run.title).toContain("refactor the renderer loop");
}, 45_000);

test.skip("junket ask does not send the title again when the gateway refuses it with 403", async () => {
  const forbidden = () => Response.json({ error: { message: "Model not allowed", type: "permission_error" } }, { status: 403 });
  const run = await askWithLogin("login-403", (home) => [() => {
    rotateFxLogin(home, "other-fx-token");
    return forbidden();
  }, forbidden]);
  expect(run.tokens).toEqual(["launch-token"]);
  expect(run.title).toContain("refactor the renderer loop");
}, 45_000);

// A connection with no refreshable sign-in has no newer token to replay a
// rejected title with: `shared_sign_in` is what enables the one replay
// (src/core/session/session_title_generation.zig:121-126), and a configured
// connection authenticates from its own settings. The reject is sent once,
// and the derived title stays.
test("junket ask sends a title the server rejects once, and keeps the derived title", async () => {
  const root = createFixtureRoot("static-key-401");
  const rejected = titleFor(() => false);
  const gateway = await startGateway(root, async () => fakeGatewayFinalText("MAIN_ANSWER_OK"), {
    models: [{ id: MAIN_MODEL, type: "language", tags: ["tool-use"] }],
    titleResponses: [rejected, rejected],
  });
  try {
    const result = await runFx(["ask", FIRST_PROMPT], {
      cwd: root.workspace,
      env: baseEnv(root),
      timeoutMs: 30_000,
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("MAIN_ANSWER_OK");
    expect(gateway.titleRequests).toHaveLength(1);
    expect(lastTitle(root, endedLogLines)).toContain("refactor the renderer loop");
  } finally {
    gateway.stop();
    rmSync(root.root, { recursive: true, force: true });
  }
}, 45_000);

test.skip("tui sends the title with the login another junket refreshed after launch", async () => {
  const root = createFixtureRoot("tui-stale-login", JSON.stringify({ status_line: { session: true } }));
  const issuer = startFakeIssuer({ refresh: () => "unexpected-refresh" });
  writeFxLogin(root.home, issuer.issuerUrl, "launch-token");
  let accepted = "launch-token";
  const title = titleFor((token) => token === accepted);
  const gateway = startLoginGateway([title, title]);
  let tui: TmuxSession | undefined;
  try {
    tui = await TmuxSession.create({
      cmd: JSON.stringify(JUNKET_BIN),
      cwd: root.workspace,
      isolated: true,
      remainOnExit: true,
      env: loginEnv(root, gateway, issuer),
    });
    await tui.waitForStableComposer(15000);
    // Another junket refreshes the shared login, and the old token stops working.
    rotateFxLogin(root.home, "other-fx-token");
    accepted = "other-fx-token";
    await tui.sendText(FIRST_PROMPT);
    await tui.waitForText("MAIN_ANSWER_OK", 20000);
    await tui.waitForText(GENERATED_TITLE, 15000);
    expect(titleTokens(gateway)).toEqual(["other-fx-token"]);
    expect(issuer.refreshes).toHaveLength(0);
    expect(lastTitle(root)).toBe(GENERATED_TITLE);
  } finally {
    await tui?.kill();
    gateway.stop();
    issuer.stop();
    rmSync(root.root, { recursive: true, force: true });
  }
}, 60_000);

test.skip("tui gets a title when the login is due for refresh at the first prompt", async () => {
  const root = createFixtureRoot("tui-due-login", JSON.stringify({ status_line: { session: true } }));
  const issuer = startFakeIssuer({ refresh: () => "renewed-token" });
  // Not expired, but past its refresh deadline: the prompt renews it first.
  writeFxLogin(root.home, issuer.issuerUrl, "launch-token", { expiresAtMs: Date.now() + 60_000 });
  const title = titleFor((token) => token === "renewed-token");
  const gateway = startLoginGateway([title, title]);
  let tui: TmuxSession | undefined;
  try {
    tui = await TmuxSession.create({
      cmd: JSON.stringify(JUNKET_BIN),
      cwd: root.workspace,
      isolated: true,
      remainOnExit: true,
      env: loginEnv(root, gateway, issuer),
    });
    await tui.waitForStableComposer(15000);
    await tui.sendText(FIRST_PROMPT);
    await tui.waitForText("MAIN_ANSWER_OK", 20000);
    await tui.waitForText(GENERATED_TITLE, 15000);
    expect(titleTokens(gateway)).toEqual(["renewed-token"]);
    expect(issuer.refreshes).toHaveLength(1);
    expect(lastTitle(root)).toBe(GENERATED_TITLE);
  } finally {
    await tui?.kill();
    gateway.stop();
    issuer.stop();
    rmSync(root.root, { recursive: true, force: true });
  }
}, 60_000);

type Held = { started: boolean; cancelled: boolean };

/// A tool-free reply that keeps streaming until junket cancels it.
function heldReply(held: Held): Response {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | undefined;
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      held.started = true;
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "text-delta", id: "held", delta: "Working on it.\n" })}\n\n`));
      timer = setInterval(() => controller.enqueue(encoder.encode(": held\n\n")), 50);
    },
    cancel() {
      held.cancelled = true;
      if (timer) clearInterval(timer);
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

async function waitUntil(condition: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await Bun.sleep(25);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function traceHas(tracePath: string, line: string): boolean {
  return existsSync(tracePath) && readFileSync(tracePath, "utf8").includes(line);
}

test.skipIf(SKIP_TMUX)("tui titles a session once, from its first prompt, when the next prompt interrupts the first turn", async () => {
  const root = createFixtureRoot("tui-interrupted-first-turn");
  const tracePath = join(root.root, "trace.log");
  const held: Held = { started: false, cancelled: false };
  let mainRequests = 0;
  const gateway = await startGateway(root, () => {
    mainRequests += 1;
    return mainRequests === 1 ? heldReply(held) : fakeGatewayFinalText("SECOND_ANSWER_OK");
  }, {
    models: [{ id: MAIN_MODEL, type: "language", tags: ["tool-use"] }],
    // The first title request fails, so only the first-prompt record keeps a
    // second one from starting.
    titleResponses: [unauthorized(), fakeGatewayFinalText(GENERATED_TITLE)],
  });
  let tui: TmuxSession | undefined;
  try {
    tui = await TmuxSession.create({
      cmd: JSON.stringify(JUNKET_BIN),
      cwd: root.workspace,
      isolated: true,
      remainOnExit: true,
      env: { ...baseEnv(root), JUNKET_TRACE_LOG: tracePath, JUNKET_TRACE_SCOPES: "session" },
    });
    await tui.waitForStableComposer(15000);
    await tui.sendText(FIRST_PROMPT);
    await waitUntil(() => held.started, "the first turn's reply");
    // The main loop has collected the failed title task, so only the record
    // can stop the next prompt from starting another.
    await waitUntil(() => traceHas(tracePath, "event=title_generation_apply result=unavailable"), "the failed title task");
    await tui.sendText("now write the regression test for it");
    await waitUntil(() => held.cancelled, "the interrupted first turn");
    await waitUntil(() => traceHas(tracePath, "event=title_generation_skipped reason=already_started"), "the gate to refuse a second title");
    await tui.waitForReplyAndTurnEnd("SECOND_ANSWER_OK", 20000);
    expect(gateway.titleRequests).toHaveLength(1);
    expect(gateway.titleRequests[0]!.body).toContain("refactor the renderer loop");
    expect(sessionTitles(root)).not.toContain(GENERATED_TITLE);
    expect(lastTitle(root)).toContain("refactor the renderer loop");
  } finally {
    await tui?.kill();
    gateway.stop();
    rmSync(root.root, { recursive: true, force: true });
  }
}, 60_000);

test.skipIf(SKIP_TMUX)("tui titles the next session after /new when the first session's title failed", async () => {
  const root = createFixtureRoot("tui-new-after-failed-title", JSON.stringify({ status_line: { session: true } }));
  const gateway = await startGateway(root, _raw => fakeGatewayFinalText("MAIN_ANSWER_OK"), {
    models: [{ id: MAIN_MODEL, type: "language", tags: ["tool-use"] }],
    titleResponses: [unauthorized(), fakeGatewayFinalText(GENERATED_TITLE)],
  });
  let tui: TmuxSession | undefined;
  try {
    tui = await TmuxSession.create({
      cmd: JSON.stringify(JUNKET_BIN),
      cwd: root.workspace,
      isolated: true,
      remainOnExit: true,
      env: baseEnv(root),
    });
    await tui.waitForStableComposer(15000);
    await tui.sendText(FIRST_PROMPT);
    await tui.waitForReplyAndTurnEnd("MAIN_ANSWER_OK", 20000);
    await waitUntil(() => gateway.titleRequests.length === 1, "the first title request");
    await tui.sendText("/new");
    await tui.waitForStableComposer(15000);
    await tui.sendText("explain the session store layout");
    await waitUntil(() => gateway.titleRequests.length === 2, "the second session's title request", 20_000);
    await tui.waitForText(GENERATED_TITLE, 15000);
    expect(gateway.titleRequests[1]!.body).toContain("explain the session store layout");
    expect(sessionTitles(root)).toContain(GENERATED_TITLE);
  } finally {
    await tui?.kill();
    gateway.stop();
    rmSync(root.root, { recursive: true, force: true });
  }
}, 60_000);
