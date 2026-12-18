// e2e-matrix
// What a folder's hooks do inside an ACP session on a configured connection:
// a PreToolUse denial, a failing hook's warning notice, an untrusted folder's
// wait notice, a blocked prompt, SessionStart context once, a cancel and a
// SIGTERM that end a running hook and its process group, and output junket
// cannot read failing open. `acp.test.ts` drove these on the retired gateway
// route; every claim is about hooks and the protocol, not the model route
// (D-20).
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runFx } from "../evals/eval-helpers";
import { AcpClient, AcpReadTimeoutError, runPrompt, waitForCondition } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
} from "./fixtures/chat-completions";
import { processAlive, processGroupAlive } from "./process-alive";

const TIMEOUT = 30_000;

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;

/// A configured connection whose folder carries `hooks`, trusted first unless a
/// test wants the wait notice an untrusted folder gets.
async function hookFixture(
  respond: (body: any) => Response | Promise<Response>,
  buildHooks: (fixture: Fixture) => unknown,
  opts: { trust?: boolean } = {},
): Promise<Fixture> {
  const fixture = createConfiguredProviderFixture(respond);
  Object.assign(fixture.settings, { experimental: { hooks: true } });
  fixture.save();
  mkdirSync(join(fixture.workspace, ".junket"), { recursive: true });
  writeFileSync(
    join(fixture.workspace, ".junket", "hooks.json"),
    JSON.stringify({ hooks: buildHooks(fixture) }),
  );
  if (opts.trust !== false) {
    // Trusts the folder, as a person does with `junket hook trust`.
    const trusted = await runFx(["hook", "trust"], {
      cwd: fixture.workspace,
      env: { HOME: fixture.home, AI_AGENT: undefined, JUNKET_SOUND: "0" },
      timeoutMs: TIMEOUT,
    });
    expect(trusted.code).toBe(0);
  }
  return fixture;
}

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

/// One scripted reply per turn; the title request carries the prompt alone and
/// is answered without taking a step, and an auto-mode review may be answered
/// instead of a step.
function scripted(replies: Array<(model: string) => Response>, opts: { review?: boolean } = {}) {
  let turn = 0;
  return (body: any) => {
    if (isReview(body)) {
      if (!opts.review) throw new Error("unexpected review on a route that sends none");
      return configuredToolCompletion(body.model, "permission_decision", { decision: "clear", rationale: "fixture review" });
    }
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    const reply = replies[turn];
    turn += 1;
    return reply ? reply(body.model) : configuredCompletion(body.model, "done");
  };
}

/// The conversation's requests: the prompt's and one after each tool call. A
/// title carries one message, and a review rides as a `permission_decision`
/// call, so neither is here.
function turnRequests(fixture: Fixture) {
  return fixture.requests.filter(entry =>
    (entry.body?.messages?.length ?? 0) > 1 && !isReview(entry.body));
}

async function openSession(
  fixture: Fixture,
  opts: { notices?: boolean } = {},
): Promise<{ client: AcpClient; created: any }> {
  const client = await AcpClient.create({
    cwd: fixture.workspace,
    env: { ...fixture.env, JUNKET_SOUND: "0" },
    args: ["acp"],
  });
  await client.request(
    "initialize",
    {
      protocolVersion: 1,
      clientCapabilities: opts.notices === false ? {} : { session: { notices: {} } },
    },
    1,
  );
  const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
  expect(created.error).toBeUndefined();
  await client.readLine();
  return { client, created };
}

test("a PreToolUse hook denies a shell call in an ACP session", async () => {
  let marker = "";
  let hookRan = "";
  const fixture = await hookFixture(
    scripted([
      (model) => configuredToolCompletion(model, "shell", { command: `touch '${marker}'` }, "call_acp_deny"),
      (model) => configuredCompletion(model, "the shell call was refused"),
    ]),
    (fixture) => {
      marker = join(fixture.workspace, "acp-marker");
      hookRan = join(fixture.workspace, "acp-hook-ran");
      return {
        PreToolUse: [{
          matcher: "shell",
          hooks: [{ type: "command", command: `touch '${hookRan}'; echo 'no shell over acp' >&2; exit 2` }],
        }],
      };
    },
  );
  const { client } = await openSession(fixture);
  try {
    await client.request("session/set_mode", { modeId: "full-access" }, 3);
    // full-access: no permission prompt or review, so only the hook can stop the call.
    const prompt = await runPrompt(client, "Create the marker with the shell tool.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    expect(existsSync(hookRan)).toBe(true);
    expect(existsSync(marker)).toBe(false);
    const updates = prompt.messages.map((message: any) => message.params?.update).filter(Boolean);
    const toolUpdates = updates.filter((update: any) =>
      update.sessionUpdate === "tool_call_update" && update.toolCallId === "call_acp_deny");
    expect(toolUpdates.at(-1)?.status).toBe("failed");
    const notice = updates.find((update: any) =>
      update.sessionUpdate === "notice" && String(update.title).includes("blocked shell: no shell over acp"));
    expect(notice?.severity).toBe("warning");
    const turns = turnRequests(fixture);
    expect(turns).toHaveLength(2);
    expect(JSON.stringify(turns[1]!.body)).toContain("no shell over acp");
    expect(client.stderr).toBe("");
  } finally { await client.close(); fixture.close(); }
}, TIMEOUT);

test("a failing hook reaches an editor that shows notices as an ACP v1 warning notice naming the hook", async () => {
  const fixture = await hookFixture(
    scripted([
      (model) => configuredToolCompletion(model, "shell", { command: "echo hi" }, "call_hook_shell"),
      (model) => configuredCompletion(model, "hook notice complete"),
    ], { review: true }),
    () => ({
      PostToolUse: [{
        matcher: "shell",
        hooks: [{ type: "command", command: "echo 'hook broke' >&2; exit 1", id: "fail-open" }],
      }],
    }),
  );
  const { client } = await openSession(fixture);
  try {
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const prompt = await runPrompt(client, "Run a shell command.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    const updates = prompt.messages.map((message: any) => message.params?.update).filter(Boolean);
    const failure = updates
      .filter((update: any) => update.sessionUpdate === "notice")
      .find((notice: any) => String(notice.title).includes("fail-open"));
    expect(failure?.severity).toBe("warning");
    expect(failure?.title).toContain("exited with code 1");
    // The notice is a Session Notice, not agent text.
    const texts = updates
      .filter((update: any) => update.sessionUpdate === "agent_message_chunk")
      .map((update: any) => update.content?.text ?? "");
    expect(texts.join("")).not.toContain("fail-open");
    expect(client.stderr).toBe("");
  } finally { await client.close(); fixture.close(); }
}, TIMEOUT);

test("an ACP session tells the client once that the folder's hooks wait for its trust, as a notice", async () => {
  const fixture = await hookFixture(
    scripted([
      (model) => configuredCompletion(model, "first answer"),
      (model) => configuredCompletion(model, "second answer"),
    ]),
    () => ({
      PreToolUse: [{ matcher: "shell", hooks: [{ type: "command", command: "exit 2", id: "guard" }] }],
    }),
    { trust: false },
  );
  const { client } = await openSession(fixture);
  try {
    const noticeTitles = (prompt: any) =>
      prompt.messages
        .map((message: any) => message.params?.update)
        .filter((update: any) => update?.sessionUpdate === "notice")
        .map((update: any) => update.title);

    const first = await runPrompt(client, "Say hello.", TIMEOUT);
    expect(first.promptResult.result.stopReason).toBe("end_turn");
    expect(noticeTitles(first)).toEqual([
      `This folder has 1 hook (.junket/hooks.json). It doesn't run until you trust this folder: run junket hook trust in ${realpathSync(fixture.workspace)}.`,
    ]);

    const second = await runPrompt(client, "Say hello again.", TIMEOUT);
    expect(second.promptResult.result.stopReason).toBe("end_turn");
    expect(noticeTitles(second)).toEqual([]);
    expect(client.stderr).toBe("");
  } finally { await client.close(); fixture.close(); }
}, TIMEOUT);

test("an untrusted project PreToolUse hook does not run in an ACP session", async () => {
  let marker = "";
  let hookRan = "";
  const fixture = await hookFixture(
    scripted([
      (model) => configuredToolCompletion(model, "shell", { command: `touch '${marker}'` }, "call_acp_untrusted"),
      (model) => configuredCompletion(model, "the shell call ran"),
    ]),
    (fixture) => {
      marker = join(fixture.workspace, "acp-untrusted-marker");
      hookRan = join(fixture.workspace, "acp-untrusted-hook-ran");
      return {
        PreToolUse: [{
          matcher: "shell",
          hooks: [{ type: "command", command: `touch '${hookRan}'; echo 'no shell over acp' >&2; exit 2` }],
        }],
      };
    },
    { trust: false },
  );
  const { client } = await openSession(fixture);
  try {
    await client.request("session/set_mode", { modeId: "full-access" }, 3);
    const prompt = await runPrompt(client, "Create the marker with the shell tool.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    expect(existsSync(hookRan)).toBe(false);
    expect(existsSync(marker)).toBe(true);
    const updates = prompt.messages.map((message: any) => message.params?.update).filter(Boolean);
    const toolUpdates = updates.filter((update: any) =>
      update.sessionUpdate === "tool_call_update" && update.toolCallId === "call_acp_untrusted");
    expect(toolUpdates.at(-1)?.status).toBe("completed");
    const turns = turnRequests(fixture);
    expect(turns).toHaveLength(2);
    expect(JSON.stringify(turns[1]!.body)).not.toContain("no shell over acp");
    expect(client.stderr).toBe("");
  } finally { await client.close(); fixture.close(); }
}, TIMEOUT);

test("a UserPromptSubmit hook can block a prompt in an ACP session", async () => {
  const fixture = await hookFixture(
    scripted([(model) => configuredCompletion(model, "never sent")]),
    () => ({
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo 'blocked over acp' >&2; exit 2" }] }],
    }),
  );
  const { client } = await openSession(fixture);
  try {
    const prompt = await runPrompt(client, "Say hello.", TIMEOUT);
    // The hook blocks before any turn request: only the title went out.
    expect(turnRequests(fixture)).toHaveLength(0);
    const updates = prompt.messages.map((message: any) => message.params?.update).filter(Boolean);
    const notice = updates.find((update: any) =>
      update.sessionUpdate === "notice" && update.title === "A hook blocked this prompt: blocked over acp");
    expect(notice?.severity).toBe("warning");
    // The blocked turn answers as a refused prompt, not as a JSON-RPC error.
    expect(prompt.promptResult.error).toBeUndefined();
    expect(prompt.promptResult.result).toEqual({ stopReason: "refusal", usage: {} });
    expect(client.stderr).toBe("");
  } finally { await client.close(); fixture.close(); }
}, TIMEOUT);

test("a SessionStart hook adds context once in an ACP session", async () => {
  let countFile = "";
  const fixture = await hookFixture(
    scripted([
      (model) => configuredCompletion(model, "first reply"),
      (model) => configuredCompletion(model, "second reply"),
    ]),
    (fixture) => {
      countFile = join(fixture.workspace, "acp-start-count");
      const output = JSON.stringify({
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "ACP-START-5" },
      });
      return {
        SessionStart: [{ hooks: [{ type: "command", command: `echo start >> '${countFile}'; printf '%s' '${output}'` }] }],
      };
    },
  );
  const { client } = await openSession(fixture);
  try {
    const first = await runPrompt(client, "First prompt.", TIMEOUT);
    expect(first.promptResult.result.stopReason).toBe("end_turn");
    const second = await runPrompt(client, "Second prompt.", TIMEOUT);
    expect(second.promptResult.result.stopReason).toBe("end_turn");
    const turns = turnRequests(fixture);
    expect(turns).toHaveLength(2);
    for (const request of turns) expect(JSON.stringify(request.body)).toContain("ACP-START-5");
    expect(readFileSync(countFile, "utf8").split("\n").filter((line) => line.length > 0)).toHaveLength(1);
    expect(client.stderr).toBe("");
  } finally { await client.close(); fixture.close(); }
}, TIMEOUT);

test("a cancel stops a running PreToolUse hook over ACP", async () => {
  let pidFile = "";
  let childPidFile = "";
  let marker = "";
  const fixture = await hookFixture(
    scripted([
      (model) => configuredToolCompletion(model, "shell", { command: `touch '${marker}'` }, "call_acp_cancel"),
      (model) => configuredCompletion(model, "never reached"),
    ]),
    (fixture) => {
      pidFile = join(fixture.workspace, "hook.pid");
      childPidFile = join(fixture.workspace, "child.pid");
      marker = join(fixture.workspace, "acp-cancel-marker");
      // The hook starts a background child and waits for it. The cancel must end
      // the hook and the child: the child is in the hook's process group, which
      // junket kills (process.zig, the kill of -pid). Each pid file is written
      // whole: a temp file named for this shell, then mv into place.
      return {
        PreToolUse: [{
          matcher: "shell",
          hooks: [{
            type: "command",
            command: `sleep 30 & echo $! > '${childPidFile}'.$$.tmp && mv '${childPidFile}'.$$.tmp '${childPidFile}'; echo $$ > '${pidFile}'.$$.tmp && mv '${pidFile}'.$$.tmp '${pidFile}'; wait`,
            timeout: 60,
          }],
        }],
      };
    },
  );
  const { client, created } = await openSession(fixture);
  try {
    const sessionId = created.result.sessionId as string;
    await client.request("session/set_mode", { modeId: "full-access" }, 3);

    sendPrompt(client, 40, "Create the marker with the shell tool.");
    // The hook writes its pid before it sleeps: wait for that file, not for a
    // fixed time.
    await waitForPath(pidFile, TIMEOUT);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    const childPid = Number(readFileSync(childPidFile, "utf8").trim());
    expect(processAlive(pid)).toBe(true);
    expect(processAlive(childPid)).toBe(true);

    const cancelledAt = Date.now();
    client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
    const response = await readResponse(client, 40, TIMEOUT);
    expect(Date.now() - cancelledAt).toBeLessThan(10_000);
    expect(response.error).toBeUndefined();
    expect(response.result.stopReason).toBe("cancelled");
    // The hook process ends with the turn: poll for it, with a deadline.
    await waitForCondition("the cancelled hook process to end", () => !processAlive(pid), 5_000);
    await waitForCondition("the hook's background child to end", () => !processAlive(childPid), 5_000);
    expect(existsSync(marker)).toBe(false);
    expect(client.stderr).toBe("");
  } finally { await client.close(); fixture.close(); }
}, TIMEOUT);

test("a cancel stops a block-on-failure PreToolUse hook over ACP: no block notice, and the call does not run", async () => {
  let pidFile = "";
  let marker = "";
  const fixture = await hookFixture(
    scripted([
      (model) => configuredToolCompletion(model, "shell", { command: `touch '${marker}'` }, "call_acp_cancel_block"),
      (model) => configuredCompletion(model, "never reached"),
    ]),
    (fixture) => {
      pidFile = join(fixture.workspace, "hook.pid");
      marker = join(fixture.workspace, "acp-cancel-block-marker");
      // A cancelled hook under `on_failure: "block"` merges into a deny. junket
      // must not show that deny as a block, and the guarded call must not run.
      return {
        PreToolUse: [{
          matcher: "shell",
          hooks: [{
            type: "command",
            id: "acp-pre-block",
            command: `echo $$ > '${pidFile}'.$$.tmp && mv '${pidFile}'.$$.tmp '${pidFile}'; sleep 30`,
            timeout: 60,
            on_failure: "block",
          }],
        }],
      };
    },
  );
  const { client, created } = await openSession(fixture);
  try {
    const sessionId = created.result.sessionId as string;
    await client.request("session/set_mode", { modeId: "full-access" }, 3);

    sendPrompt(client, 40, "Create the marker with the shell tool.");
    await waitForPath(pidFile, TIMEOUT);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(processAlive(pid)).toBe(true);

    client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
    const response = await readResponse(client, 40, TIMEOUT);
    expect(response.error).toBeUndefined();
    expect(response.result.stopReason).toBe("cancelled");
    await waitForCondition("the cancelled hook process to end", () => !processAlive(pid), 5_000);

    const updates = client.rawLines
      .map(line => JSON.parse(line))
      .map((message: any) => message.params?.update)
      .filter(Boolean);
    const blockNotices = updates.filter((update: any) =>
      update.sessionUpdate === "notice" && String(update.title).includes("failed and is set to block"));
    expect(blockNotices).toEqual([]);
    const toolUpdates = updates.filter((update: any) =>
      update.sessionUpdate === "tool_call_update" && update.toolCallId === "call_acp_cancel_block");
    expect(JSON.stringify(toolUpdates)).not.toContain("failed and is set to block on failure");
    expect(existsSync(marker)).toBe(false);
    expect(client.stderr).toBe("");
  } finally { await client.close(); fixture.close(); }
}, TIMEOUT);

test("a SIGTERM to junket acp ends a running PreToolUse hook and its process group", async () => {
  let pidFile = "";
  let marker = "";
  const fixture = await hookFixture(
    scripted([
      (model) => configuredToolCompletion(model, "shell", { command: `touch '${marker}'` }, "call_acp_signal"),
      (model) => configuredCompletion(model, "never reached"),
    ]),
    (fixture) => {
      pidFile = join(fixture.workspace, "hook.pid");
      marker = join(fixture.workspace, "acp-signal-marker");
      return {
        PreToolUse: [{
          matcher: "shell",
          hooks: [{
            type: "command",
            command: `echo $$ > '${pidFile}'.$$.tmp && mv '${pidFile}'.$$.tmp '${pidFile}'; exec sleep 30`,
            timeout: 60,
          }],
        }],
      };
    },
  );
  const { client } = await openSession(fixture);
  try {
    await client.request("session/set_mode", { modeId: "full-access" }, 3);

    sendPrompt(client, 40, "Create the marker with the shell tool.");
    await waitForPath(pidFile, TIMEOUT);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(processGroupAlive(pid)).toBe(true);

    const fxPid = client.processId;
    process.kill(fxPid, "SIGTERM");
    await waitForCondition("junket acp to end", () => !processAlive(fxPid), 10_000);
    await waitForCondition("the hook's process group to end", () => !processGroupAlive(pid), 5_000);
    expect(existsSync(marker)).toBe(false);
  } finally { await client.close(); fixture.close(); }
}, TIMEOUT);

test("a hook with unreadable output fails open over ACP", async () => {
  let marker = "";
  const fixture = await hookFixture(
    scripted([
      (model) => configuredToolCompletion(model, "shell", { command: `touch '${marker}'` }, "call_acp_open"),
      (model) => configuredCompletion(model, "the call went on"),
    ]),
    (fixture) => {
      marker = join(fixture.workspace, "acp-open-marker");
      // junket reads output that starts with `{` and ends with `}` as JSON
      // (protocol.zig readOutput); this is JSON-shaped and not parseable, so it
      // is unreadable output.
      return {
        PreToolUse: [{ matcher: "shell", hooks: [{ type: "command", command: "printf '%s' '{not json}'" }] }],
      };
    },
  );
  const { client } = await openSession(fixture);
  try {
    await client.request("session/set_mode", { modeId: "full-access" }, 3);
    const prompt = await runPrompt(client, "Create the marker with the shell tool.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    // The unreadable answer does not stop the call: the marker exists and the
    // call completed.
    expect(existsSync(marker)).toBe(true);
    const updates = prompt.messages.map((message: any) => message.params?.update).filter(Boolean);
    const toolUpdates = updates.filter((update: any) =>
      update.sessionUpdate === "tool_call_update" && update.toolCallId === "call_acp_open");
    expect(toolUpdates.at(-1)?.status).toBe("completed");
    const notice = updates.find((update: any) =>
      update.sessionUpdate === "notice" &&
      update.severity === "warning" &&
      String(update.title).includes("returned output junket could not read"));
    expect(notice).toBeDefined();
    expect(turnRequests(fixture)).toHaveLength(2);
    expect(client.stderr).toBe("");
  } finally { await client.close(); fixture.close(); }
}, TIMEOUT);

async function waitForPath(path: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${path}`);
}

function sendPrompt(client: AcpClient, id: number, text: string): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { prompt: [{ type: "text", text }] },
  });
}

async function readResponse(
  client: Pick<AcpClient, "readLine">,
  id: number,
  timeoutMs = TIMEOUT,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const message = await client.readLine(
        Math.min(3_000, Math.max(100, deadline - Date.now())),
      ) as any;
      if (message.id === id) return message;
    } catch (err) {
      if (err instanceof AcpReadTimeoutError) continue;
      throw err;
    }
  }
  throw new Error(`timed out waiting for ACP response id=${id}`);
}
