// e2e-matrix
// What a tool call's result looks like in the request the model sees next, on
// the connection a user configures. The gateway suites read it out of a
// `prompt` array; a chat-completions connection carries the same output as a
// `tool` message, so `toolResultText` (`fixtures/chat-completions.ts`) reads
// from there. The first case is the FIFO `read_file` refusal: junket must say
// why it did not block, and it must say it to the model.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
import { completion, createConfiguredProviderFixture, toolCompletion, toolResultText } from "./fixtures/chat-completions";
import { terminalFixtureShell } from "./tmux-helpers";

const TIMEOUT = 30_000;
const TERMINAL_FIXTURE_SHELL = terminalFixtureShell();

test("read_file rejects a FIFO without waiting for a writer", async () => {
  const fixture = createConfiguredProviderFixture(body =>
    (body.messages as any[]).some((message) => message.role === "tool")
      ? completion(body.model, "FIFO rejection handled.")
      : toolCompletion(body.model, "read_file", { path: "search-pipe" }, "fifo_read_1"));
  let client: AcpClient | undefined;
  try {
    const fifo = Bun.spawnSync(["mkfifo", join(fixture.workspace, "search-pipe")]);
    expect(fifo.exitCode).toBe(0);
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2);
    await client.readLine(); // the session/update that follows the new session

    const result = await runPrompt(client, "Try to read the FIFO fixture.", 3_000);
    expect(result.promptResult.result.stopReason).toBe("end_turn");

    // The call, then the turn that reports what it did.
    expect(fixture.requests).toHaveLength(2);
    const reported = toolResultText(fixture.requests[1]!.body, "fifo_read_1");
    expect(reported).toContain("NotRegularFile");
    expect(reported).toContain("regular file");
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("ACP shell TTY results leave out charset designations", async () => {
  const toolCallId = "acp_shell_tty_charset";
  // The fixture decides its workspace when it is created, so the call reads it
  // from here at request time.
  const target: { workspace?: string } = {};
  const fixture = createConfiguredProviderFixture(body =>
    (body.messages as any[]).some((message) => message.role === "tool")
      ? completion(body.model, "ACP charset shell complete")
      : toolCompletion(body.model, "shell", {
        request: {
          action: "run",
          cwd: target.workspace,
          // What `tput sgr0` and ncurses line drawing send on xterm terminfo.
          command: "printf 'TTY_A\033(B\033[mC TTY_\033(0lqqk\033(B_END\n'",
          shell: { kind: "executable", path: TERMINAL_FIXTURE_SHELL, clean_start: true },
          tty: true,
          yield_time_ms: 30_000,
        },
      }, toolCallId));
  target.workspace = fixture.workspace;
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    client.setPermissionOption("allow_once");
    await client.request("initialize", { protocolVersion: 1 }, 1);
    await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2);
    await client.readLine(); // the session/update that follows the new session
    await client.request("session/set_mode", { modeId: "ask" }, 4);
    const result = await runPrompt(client, "Run the charset fixture.", TIMEOUT);

    expect(result.promptResult.result.stopReason).toBe("end_turn");
    expect(fixture.requests).toHaveLength(2);
    const reported = toolResultText(fixture.requests[1]!.body, toolCallId);
    expect(reported).toContain('"backend":"tty"');
    expect(reported).toContain("TTY_AC TTY_lqqk_END");
    expect(reported).not.toContain("TTY_ABC");
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("ACP reports a shell snapshot fallback once on the triggering shell call", async () => {
  // A 9 MB alias exceeds the 8 MiB capture limit, while full startup still
  // works. Both login shells read these files.
  const startup =
    "alias fxbig=\"$(head -c 9000000 /dev/zero | tr '\\0' x)\"\n" +
    "alias fxsmall='printf ACP_FULL_STARTUP_ALIAS'\n";
  const target: { workspace?: string } = {};
  const run = (id: string) => toolCompletion("local-model", "shell", {
    request: { action: "run", cwd: target.workspace, command: "fxsmall", yield_time_ms: 30_000 },
  }, id);
  const fixture = createConfiguredProviderFixture(body => {
    const results = (body.messages as any[]).filter((message) => message.role === "tool").length;
    return results === 0 ? run("acp_snapshot_1")
      : results === 1 ? run("acp_snapshot_2")
      : completion(body.model, "ACP snapshot fallback complete");
  });
  target.workspace = fixture.workspace;
  writeFileSync(join(fixture.home, ".zshrc"), startup);
  writeFileSync(join(fixture.home, ".bash_profile"), startup);
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    client.setPermissionOption("allow_once");
    await client.request("initialize", { protocolVersion: 1 }, 1);
    await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2);
    await client.readLine(); // the session/update that follows the new session
    const result = await runPrompt(client, "Run the alias twice.", TIMEOUT);

    expect(result.promptResult.result.stopReason).toBe("end_turn");
    const notice = "shell snapshot unavailable (the captured state exceeded 8 MiB)";
    const updates = result.messages
      .filter((message: any) => message.method === "session/update")
      .map((message: any) => message.params.update);
    const noticeUpdates = updates.filter((update: any) => JSON.stringify(update).includes(notice));
    expect(noticeUpdates).toHaveLength(1);
    expect(noticeUpdates[0].sessionUpdate).toBe("tool_call_update");
    expect(noticeUpdates[0].toolCallId).toBe("acp_snapshot_1");
    // A notice about the shell belongs to the tool call, not the answer text.
    expect(updates.some((update: any) => update.sessionUpdate === "agent_message_chunk" && JSON.stringify(update).includes(notice))).toBe(false);
    expect(toolResultText(fixture.requests[1]!.body, "acp_snapshot_1")).toContain(notice);
    const second = toolResultText(fixture.requests[2]!.body, "acp_snapshot_2");
    expect(second).toContain("ACP_FULL_STARTUP_ALIAS");
    expect(second).not.toContain(notice);
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("ACP added-root reads skip external deferral and added project instructions", async () => {
  const sentinel = "ACP_ADDED_ROOT_AGENTS_SENTINEL";
  // A root the session was told about, outside the workspace it starts in.
  const external = mkdtempSync(join("/tmp", "junket-added-root-"));
  const target = join(external, "fixture.txt");
  writeFileSync(join(external, "AGENTS.md"), sentinel + "\n");
  writeFileSync(target, "ACP_ADDED_ROOT_CONTENT\n");
  const fixture = createConfiguredProviderFixture(body =>
    (body.messages as any[]).some((message) => message.role === "tool")
      ? completion(body.model, "ACP added root complete")
      : toolCompletion(body.model, "read_file", { path: target, line_count: 10 }, "acp_added_read_1"));
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, args: ["--add-dir", external, "acp"], env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2);
    await client.readLine(); // the session/update that follows the new session
    const result = await runPrompt(client, "Read the requested fixture.", TIMEOUT);

    expect(result.promptResult.result.stopReason).toBe("end_turn");
    expect(fixture.requests).toHaveLength(2);
    // An added root is allowed, so no request defers the read or explains a
    // refusal, and the instructions beside the file never enter the prompt.
    for (const request of fixture.requests) {
      const body = JSON.stringify(request.body);
      expect(body).not.toContain(sentinel);
      expect(body).not.toContain("target outside workspace");
      expect(body).not.toContain("context_deferred");
    }
    expect(toolResultText(fixture.requests[1]!.body, "acp_added_read_1")).toContain("ACP_ADDED_ROOT_CONTENT");
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); rmSync(external, { recursive: true, force: true }); }
}, TIMEOUT);
