// e2e-matrix
// Shell commands' risk notes, parsed like the shell: `su -c` scripts and
// redirections or prefixes keep or lose their removal and discard notes the way
// the shell splits their words, and a scoped write is deferred until its nested
// instructions are visible. `acp.test.ts` drove these on the retired gateway
// route; every claim is about junket's command parser and scoped-rule delivery,
// not the model's route (D-20).
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  promptText,
  toolCompletion as configuredToolCompletion,
  toolResultText,
} from "./fixtures/chat-completions";

const TIMEOUT = 30_000;

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;
type Reply = (model: string) => Response;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

/// One scripted reply per turn; the title carries the prompt alone and is
/// answered without taking a step, and an auto-mode review is answered clear.
function scripted(replies: Reply[]) {
  let turn = 0;
  return (body: any) => {
    if (isReview(body)) {
      return configuredToolCompletion(body.model, "permission_decision", {
        decision: "clear",
        rationale: "fixture review",
      });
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

function fakeShellRun(
  id: string,
  command: string,
  options: Record<string, unknown> = {},
): Reply {
  return (model) => configuredToolCompletion(model, "shell", {
    request: {
      yield_time_ms: 30_000,
      ...options,
      action: "run",
      command,
    },
  }, id);
}

function fileToolCall(id: string, path: string, content: string): Reply {
  return (model) => configuredToolCompletion(model, "write_file", { path, content }, id);
}

function finalText(text: string): Reply {
  return (model) => configuredCompletion(model, text);
}

function occurrenceCount(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

async function startAutoSession(client: AcpClient) {
  await client.request("initialize", { protocolVersion: 1 }, 1);
  const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
  await client.readLine(); // consume session/update notification
  await client.request("session/set_mode", { modeId: "auto" }, 3);
  const sessionId = created.result?.sessionId as string;
  expect(sessionId).toBeTruthy();
  return sessionId;
}

test(
  "session/prompt defers a scoped mutation until its instructions are visible",
  async () => {
    const fixture = createConfiguredProviderFixture(scripted([
      fileToolCall("acp_scoped_write_a", "nested/proof.txt", "ACP_SCOPED_WRITE_CONTENT\n"),
      fileToolCall("acp_scoped_write_b", "nested/proof.txt", "ACP_SCOPED_WRITE_CONTENT\n"),
      finalText("scoped ACP write complete"),
    ]));
    const nested = join(fixture.workspace, "nested");
    const sibling = join(fixture.workspace, "sibling");
    mkdirSync(nested, { recursive: true });
    mkdirSync(sibling, { recursive: true });
    const targetPath = join(nested, "proof.txt");
    const targetContent = "ACP_SCOPED_WRITE_CONTENT\n";
    const rootRule = "ACP_TOOL_CONTEXT_ROOT_SENTINEL";
    const nestedRule = "ACP_TOOL_CONTEXT_NESTED_SENTINEL";
    const nestedTail = "ACP_TOOL_CONTEXT_NESTED_TAIL_MUST_BE_ABSENT";
    const siblingRule = "ACP_TOOL_CONTEXT_SIBLING_MUST_BE_ABSENT";
    const firstCallId = "acp_scoped_write_a";
    const secondCallId = "acp_scoped_write_b";
    writeFileSync(join(fixture.workspace, "AGENTS.md"), `${rootRule}\n`);
    writeFileSync(join(nested, "AGENTS.md"), `${nestedRule}\n${nestedTail}\n`);
    writeFileSync(join(sibling, "AGENTS.md"), `${siblingRule}\n`);
    (fixture.settings as Record<string, unknown>).context_limits = {
      project_instruction_file_bytes: 48,
    };
    fixture.save();
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      client.setPermissionOption("allow_once");

      const result = await runPrompt(
        client,
        "Write the nested proof fixture.",
        TIMEOUT,
      );

      expect(result.promptResult.result.stopReason).toBe("end_turn");
      const turns = turnRequests(fixture);
      expect(turns).toHaveLength(3);

      const initialBody = turns[0]!.body;
      expect(promptText(initialBody)).toContain(rootRule);
      expect(promptText(initialBody)).not.toContain(nestedRule);
      expect(promptText(initialBody)).not.toContain(siblingRule);

      const deferredBody = turns[1]!.body;
      expect(promptText(deferredBody)).toContain(rootRule);
      expect(promptText(deferredBody)).toContain(nestedRule);
      expect(promptText(deferredBody)).not.toContain(nestedTail);
      expect(promptText(deferredBody)).toContain("project_instruction_file_bytes");
      expect(promptText(deferredBody)).not.toContain(siblingRule);
      expect(occurrenceCount(promptText(deferredBody), rootRule)).toBe(1);
      expect(occurrenceCount(promptText(deferredBody), nestedRule)).toBe(1);
      // The deferred call's result carries the rules it waited for (D93).
      const deferredResult = toolResultText(deferredBody, firstCallId);
      expect(deferredResult.startsWith(
        "Scoped project instructions were added before execution. Review them and reissue this tool call if it is still appropriate.\n\n<scoped-rules from=",
      )).toBe(true);
      expect(deferredResult).toContain(nestedRule);

      const executedBody = turns[2]!.body;
      expect(promptText(executedBody)).toContain(rootRule);
      expect(promptText(executedBody)).toContain(nestedRule);
      expect(promptText(executedBody)).not.toContain(nestedTail);
      expect(promptText(executedBody)).toContain("project_instruction_file_bytes");
      expect(promptText(executedBody)).not.toContain(siblingRule);
      expect(occurrenceCount(promptText(executedBody), rootRule)).toBe(1);
      expect(occurrenceCount(promptText(executedBody), nestedRule)).toBe(1);
      expect(toolResultText(executedBody, secondCallId)).not.toContain(
        "Not executed",
      );
      expect(readFileSync(targetPath, "utf8")).toBe(targetContent);

      const permissions = result.messages.filter(
        (message: any) => message.method === "session/request_permission",
      );
      expect(permissions).toHaveLength(1);
      expect(permissions[0]!.params.toolCall.toolCallId).toBe(secondCallId);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "an su -c script's note reads only its first line, and no here-document body",
  async () => {
    // A newline ends the script's first command, so the first script runs `sudo -u` and then `root`,
    // and the second gives `rm -rf` no target: its next lines are a here-document's body. The third
    // script's first line is a forced removal, and the line after it is a second command.
    const fixture = createConfiguredProviderFixture(scripted([
      fakeShellRun("su_first_line_1", "su -c 'sudo -u\nroot rm -rf /tmp/x'"),
      fakeShellRun("su_first_line_2", "su -c 'rm -rf<<EOF\nfoo\nEOF'"),
      fakeShellRun("su_first_line_3", "su -c 'sudo -u root rm -rf /tmp/x\necho done'"),
      finalText("all three commands refused"),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      client.setPermissionOption("reject_once");
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      const run = await runPrompt(client, "Run the three commands.", TIMEOUT);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const notes = run.messages
        .filter((message: any) => message.method === "session/request_permission")
        .map((message: any) =>
          String(message.params.toolCall.title).includes("risk: command may remove files forcefully"),
        );
      expect(notes).toEqual([false, false, true]);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "an su -c script's note reads its first command past blank lines, and stops at a comment, an operator, or an unclosed word",
  async () => {
    // The shell skips the newline before `rm`, so the first script runs it. The `#` starts a comment, so sudo
    // gets only `-u`; the `;` ends `rm -rf` with no target; and `>` before a newline is a syntax error.
    const commands = [
      "su -c '\nrm -rf /tmp/x'",
      "su -c 'sudo -u # rm -rf /tmp/x'",
      "su -c 'rm -rf; foo'",
      "su -c 'git reset >\n--hard'",
    ];
    const fixture = createConfiguredProviderFixture(scripted([
      ...commands.map((command, index) => fakeShellRun(`su_first_command_${index}`, command)),
      finalText("all four commands refused"),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      client.setPermissionOption("reject_once");
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      const run = await runPrompt(client, "Run the four commands.", TIMEOUT);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const notes = run.messages
        .filter((message: any) => message.method === "session/request_permission")
        .map((message: any) => String(message.params.toolCall.title).includes("(risk: "));
      expect(notes).toEqual([true, false, false, false]);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "an su -c script's note keeps an &> redirection, a process substitution in a word or as a target, and a trailing backslash",
  async () => {
    // bash and zsh run `git reset --hard` or `rm -rf /tmp/x` in each of the first four. In the last, the `&`
    // ends `rm -rf`, which then gets no target.
    const commands = [
      "su -c 'git reset &>/dev/null --hard'",
      "su -c 'sudo --prompt=<(pwd) rm -rf /tmp/x'",
      "su -c 'git reset > >(cat) --hard'",
      "su -c 'rm -rf /tmp/x \\'",
      "su -c 'rm -rf & foo'",
    ];
    const fixture = createConfiguredProviderFixture(scripted([
      ...commands.map((command, index) => fakeShellRun(`su_command_words_${index}`, command)),
      finalText("all five commands refused"),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      client.setPermissionOption("reject_once");
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      const run = await runPrompt(client, "Run the five commands.", TIMEOUT);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const notes = run.messages
        .filter((message: any) => message.method === "session/request_permission")
        .map((message: any) => String(message.params.toolCall.title).includes("(risk: "));
      expect(notes).toEqual([true, true, true, true, false]);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "an su -c script's note keeps a trailing backslash target, and a ( after &>, &>>, or <> runs nothing",
  async () => {
    // sh, dash, and bash take the last `\` as the target of `&>` or `>`, a file named `\`, and run the first
    // two. sh, bash, and zsh reject a `(` right after `&>`, `&>>`, or `<>`, so the last three run nothing.
    const commands = [
      "su -c 'rm -rf /tmp/x &> \\'",
      "su -c 'git reset --hard > \\'",
      "su -c 'git reset &>(cat) --hard'",
      "su -c 'git reset &>>(cat) --hard'",
      "su -c 'git reset <>(cat) --hard'",
    ];
    const fixture = createConfiguredProviderFixture(scripted([
      ...commands.map((command, index) => fakeShellRun(`su_redirect_target_${index}`, command)),
      finalText("all five commands refused"),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      client.setPermissionOption("reject_once");
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      const run = await runPrompt(client, "Run the five commands.", TIMEOUT);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const notes = run.messages
        .filter((message: any) => message.method === "session/request_permission")
        .map((message: any) => String(message.params.toolCall.title).includes("(risk: "));
      expect(notes).toEqual([true, true, false, false, false]);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "an su -c script's removal note reads the line continuation after a process substitution's word",
  async () => {
    // In the first command, sudo -p takes `<(pwd)#2` as its prompt, and bash removes the line continuation
    // after it, so the script runs `rm`. In the second, a blank before the `#` starts a comment, so the
    // continuation is in the comment, and the next line runs `m`.
    const fixture = createConfiguredProviderFixture(scripted([
      fakeShellRun("procsub_note_1", "su -c 'sudo -p <(pwd)#2 r\\\nm -rf /tmp/x'"),
      fakeShellRun("procsub_note_2", "su -c 'sudo -p <(pwd) #2 r\\\nm -rf /tmp/x'"),
      finalText("both commands refused"),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      client.setPermissionOption("reject_once");
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      const run = await runPrompt(client, "Run the two commands.", TIMEOUT);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const titles = run.messages
        .filter((message: any) => message.method === "session/request_permission")
        .map((message: any) => message.params.toolCall.title);
      // The title shows the newline as `\x0a`.
      expect(titles).toEqual([
        "shell.run su -c 'sudo -p <(pwd)#2 r\\\\x0am -rf /tmp/x' (risk: command may remove files forcefully; safer: inspect targets first)",
        "shell.run su -c 'sudo -p <(pwd) #2 r\\\\x0am -rf /tmp/x'",
      ]);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "an su -c script's note reads its words past redirections and with process substitutions",
  async () => {
    // bash and zsh run `rm -rf /tmp/x` or `git reset --hard` in each of the first four: a redirection is no
    // word of the command, and a `<( )` stays in its word. In the last, rm gets no operand.
    const commands = [
      "su -c 'sudo --prompt=<(echo hello) rm -rf /tmp/x'",
      "su -c 'CI=a<(echo 1) rm -rf /tmp/x'",
      "su -c 'git &>/dev/null reset --hard'",
      "su -c 'sudo &>/dev/null rm -rf /tmp/x'",
      "su -c 'rm -rf &>/dev/null'",
    ];
    const fixture = createConfiguredProviderFixture(scripted([
      ...commands.map((command, index) => fakeShellRun(`su_redirect_words_${index}`, command)),
      finalText("all five commands refused"),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      client.setPermissionOption("reject_once");
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      const run = await runPrompt(client, "Run the five commands.", TIMEOUT);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const notes = run.messages
        .filter((message: any) => message.method === "session/request_permission")
        .map((message: any) => String(message.params.toolCall.title).includes("(risk: "));
      expect(notes).toEqual([true, true, true, true, false]);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "a removal after nice -n 10>/dev/null gets its note, as dash runs it",
  async () => {
    // dash, /bin/sh on Linux, passes `10` to nice and runs `rm`; bash reads a file descriptor and fails. With
    // one digit, every shell passes `rm` as the value of `-n`, so nothing is removed.
    const fixture = createConfiguredProviderFixture(scripted([
      fakeShellRun("digits_note_1", "nice -n 10>/dev/null rm -rf /tmp/x"),
      fakeShellRun("digits_note_2", "nice -n 2>/dev/null rm -rf /tmp/x"),
      finalText("both commands refused"),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      client.setPermissionOption("reject_once");
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      const run = await runPrompt(client, "Run the two commands.", TIMEOUT);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const titles = run.messages
        .filter((message: any) => message.method === "session/request_permission")
        .map((message: any) => message.params.toolCall.title);
      expect(titles).toEqual([
        "shell.run nice -n 10>/dev/null rm -rf /tmp/x (risk: command may remove files forcefully; safer: inspect targets first)",
        "shell.run nice -n 2>/dev/null rm -rf /tmp/x",
      ]);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "a removal after two digits and a redirection gets its note where bash runs it, and after a joined duration",
  async () => {
    // bash reads `10>/dev/null` as a redirection only, so each of the first eight runs `rm`. dash reads
    // `1\<newline>0` as `10` and passes it to timeout, also after a `$`.
    const commands = [
      "nice -n 5 10>/dev/null rm -rf /tmp/x",
      "nice 10>/dev/null rm -rf /tmp/x",
      "nice 10>/dev/null -n 5 rm -rf /tmp/x",
      "nice -n 10>/dev/null 5 rm -rf /tmp/x",
      "stdbuf -oL 10>/dev/null rm -rf /tmp/x",
      "stdbuf -o 10>/dev/null L rm -rf /tmp/x",
      "timeout 10>/dev/null 5 rm -rf /tmp/x",
      "env 10>/dev/null CI=1 rm -rf /tmp/x",
      "CI=$(echo 1) timeout 1\\\n0>/dev/null rm -rf /tmp/x",
    ];
    const fixture = createConfiguredProviderFixture(scripted([
      ...commands.map((command, index) => fakeShellRun(`bash_digits_note_${index}`, command)),
      finalText("every command refused"),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      client.setPermissionOption("reject_once");
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      const run = await runPrompt(client, "Run the commands.", TIMEOUT);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const notes = run.messages
        .filter((message: any) => message.method === "session/request_permission")
        .map((message: any) =>
          String(message.params.toolCall.title).endsWith(
            "(risk: command may remove files forcefully; safer: inspect targets first)",
          ),
        );
      expect(notes).toEqual(commands.map(() => true));
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "a removal after env's assignment or timeout's duration and a redirection gets its note, also after a joined env name",
  async () => {
    // Every shell runs `rm` after the redirections that follow env's assignment or timeout's duration, and
    // reads `C\<newline>I=1` as `CI=1`, also after a `$`. bash reads `10>/dev/null` as a redirection only.
    const commands = [
      "env CI=1 >/dev/null rm -rf /tmp/x",
      "timeout 5 2>/dev/null rm -rf /tmp/x",
      "env CI=1 10>/dev/null rm -rf /tmp/x",
      "timeout 5 10>/dev/null rm -rf /tmp/x",
      "CI=$(echo 1) env C\\\nI=1 rm -rf /tmp/x",
    ];
    const fixture = createConfiguredProviderFixture(scripted([
      ...commands.map((command, index) => fakeShellRun(`env_timeout_note_${index}`, command)),
      finalText("every command refused"),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      client.setPermissionOption("reject_once");
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      const run = await runPrompt(client, "Run the commands.", TIMEOUT);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const notes = run.messages
        .filter((message: any) => message.method === "session/request_permission")
        .map((message: any) =>
          String(message.params.toolCall.title).endsWith(
            "(risk: command may remove files forcefully; safer: inspect targets first)",
          ),
        );
      expect(notes).toEqual(commands.map(() => true));
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "a removal after an assignment or nohup, time, or unbuffer and a redirection gets its note, also after a joined name",
  async () => {
    // Every shell runs `rm` after the redirections that follow an assignment or one of these prefixes, and
    // reads `NODE\<newline>_ENV=test` as `NODE_ENV=test`, also after a `$`. bash reads `10>/dev/null` as a
    // redirection only.
    const commands = [
      "nohup >/dev/null rm -rf /tmp/x",
      "time 2>/dev/null rm -rf /tmp/x",
      "unbuffer >/dev/null 2>&1 rm -rf /tmp/x",
      "CI=1 >/dev/null rm -rf /tmp/x",
      "env CI=1 NODE_ENV=test >/dev/null rm -rf /tmp/x",
      "CI=$(echo 1) NODE\\\n_ENV=test rm -rf /tmp/x",
      "nohup 10>/dev/null rm -rf /tmp/x",
      "CI=1 10>/dev/null rm -rf /tmp/x",
    ];
    const fixture = createConfiguredProviderFixture(scripted([
      ...commands.map((command, index) => fakeShellRun(`prefix_redirect_note_${index}`, command)),
      finalText("every command refused"),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      client.setPermissionOption("reject_once");
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      const run = await runPrompt(client, "Run the commands.", TIMEOUT);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const notes = run.messages
        .filter((message: any) => message.method === "session/request_permission")
        .map((message: any) =>
          String(message.params.toolCall.title).endsWith(
            "(risk: command may remove files forcefully; safer: inspect targets first)",
          ),
        );
      expect(notes).toEqual(commands.map(() => true));
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "a removal in an su -c script gets its note after bash's 10> and after su's quoted options and redirections",
  async () => {
    // bash reads `10>/dev/null` as a redirection, so it runs `rm` in the first two scripts. su gets `-c` and the
    // script past the quoted value of `-s` and past the redirections around `-c`.
    const commands = [
      "su -c '10>/dev/null rm -rf /tmp/x'",
      "su -c 'sudo -u 10>/dev/null root rm -rf /tmp/x'",
      `su -s "a -c b" -c 'rm -rf /tmp/x'`,
      `su -c 'su -c >/dev/null "rm -rf /tmp/x"'`,
    ];
    const fixture = createConfiguredProviderFixture(scripted([
      ...commands.map((command, index) => fakeShellRun(`su_digits_note_${index}`, command)),
      finalText("every command refused"),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      client.setPermissionOption("reject_once");
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      const run = await runPrompt(client, "Run the commands.", TIMEOUT);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const notes = run.messages
        .filter((message: any) => message.method === "session/request_permission")
        .map((message: any) =>
          String(message.params.toolCall.title).endsWith(
            "(risk: command may remove files forcefully; safer: inspect targets first)",
          ),
        );
      expect(notes).toEqual(commands.map(() => true));
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "a removal after a prefix with a redirection in or before its word, or a joined name, gets its note",
  async () => {
    // Every shell runs `rm` here: `nohup>/dev/null` is `nohup` and a redirection, a redirection before `nohup`
    // only redirects, and the shell reads `no\<newline>hup` and `NODE\<newline>_ENV=test` with their lines joined.
    const commands = [
      "nohup>/dev/null rm -rf /tmp/x",
      "time>/dev/null rm -rf /tmp/x",
      ">/dev/null nohup rm -rf /tmp/x",
      "CI=$(echo 1) no\\\nhup >/dev/null rm -rf /tmp/x",
      "su -c 'CI=$(echo 1) NODE\\\n_ENV=test rm -rf /tmp/x'",
      "su -c 'sudo NODE\\\n_ENV=test CI=$(echo 1) rm -rf /tmp/x'",
    ];
    const fixture = createConfiguredProviderFixture(scripted([
      ...commands.map((command, index) => fakeShellRun(`prefix_word_note_${index}`, command)),
      finalText("every command refused"),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      client.setPermissionOption("reject_once");
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      const run = await runPrompt(client, "Run the commands.", TIMEOUT);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const notes = run.messages
        .filter((message: any) => message.method === "session/request_permission")
        .map((message: any) =>
          String(message.params.toolCall.title).endsWith(
            "(risk: command may remove files forcefully; safer: inspect targets first)",
          ),
        );
      expect(notes).toEqual(commands.map(() => true));
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "a removal whose name or option a line continuation splits after a $, or after a line with no program, gets its note",
  async () => {
    // Every shell runs `rm` here: it removes each `\<newline>` pair before it splits words, also after the `$` of
    // an assignment, and a line of redirections alone or one that a comment ends runs no program.
    const notes: [string, string | null][] = [
      ["CI=$(echo 1) r\\\nm -rf /tmp/x", "remove"],
      ["su -c 'CI=$(echo 1) s\\\nudo rm -rf /tmp/x'", "remove"],
      ["su -c 'CI=$(echo 1) sudo -\\\nu root rm -rf /tmp/x'", "remove"],
      ["CI=$(echo 1) git reset -\\\n-hard", "discard"],
      [">/dev/null\nnohup rm -rf /tmp/x", "remove"],
      ["CI=1 # quiet\nnohup rm -rf /tmp/x", "remove"],
      // `-n` takes `3`, so shred gets no file.
      ["CI=$(echo 1) shred -\\\nn 3", null],
    ];
    const fixture = createConfiguredProviderFixture(scripted([
      ...notes.map(([command], index) => fakeShellRun(`joined_word_note_${index}`, command)),
      finalText("every command refused"),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      client.setPermissionOption("reject_once");
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      const run = await runPrompt(client, "Run the commands.", TIMEOUT);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const seen = run.messages
        .filter((message: any) => message.method === "session/request_permission")
        .map((message: any) => {
          const title = String(message.params.toolCall.title);
          if (title.endsWith("(risk: command may remove files forcefully; safer: inspect targets first)")) return "remove";
          if (title.endsWith("(risk: command may discard version-control state; safer: inspect git status first and revert only the intended files)")) return "discard";
          return title.includes("(risk:") ? title : null;
        });
      expect(seen).toEqual(notes.map(([, note]) => note));
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "a removal after an assignment whose $( ) holds a pattern gets its note",
  async () => {
    // bash with extglob reads `@(a|b)#2` and `@(#a|b)` as one word, and zsh reads `test(N)#2` so, so the `#`
    // starts no comment, the `)` after it closes the `$( )`, and every shell that reads the line runs `rm`.
    const commands = [
      "CI=$(printf %s @(a|b)#2 | wc -c) rm -rf /tmp/x",
      "CI=$(printf %s test(N)#2 | wc -c) rm -rf /tmp/x",
      "CI=$(echo @(#a|b)) rm -rf /tmp/x",
    ];
    const fixture = createConfiguredProviderFixture(scripted([
      ...commands.map((command, index) => fakeShellRun(`pattern_substitution_note_${index}`, command)),
      finalText("every command refused"),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      client.setPermissionOption("reject_once");
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      const run = await runPrompt(client, "Run the commands.", TIMEOUT);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const notes = run.messages
        .filter((message: any) => message.method === "session/request_permission")
        .map((message: any) =>
          String(message.params.toolCall.title).endsWith(
            "(risk: command may remove files forcefully; safer: inspect targets first)",
          ),
        );
      expect(notes).toEqual(commands.map(() => true));
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "a removal after a $( ) with a ( after a comment's last \\, or a qualifier after a quoted blank, a $( ), or a qualifier, gets its note",
  async () => {
    // A `\` at the end of a comment joins no line, so the `(` on the next line opens a subshell or an array whose
    // `#` starts a comment. zsh with extendedglob reads `/tmp\ (N)`, `/tmp(N)(.)`, and `$(echo /tmp)(N)` with a
    // glob qualifier whose `#2` is part of the word. Each shell runs `rm`.
    const commands = [
      "CI=$(\n# note\\\n(echo # )\n)) rm -rf /tmp/x",
      "CI=$(\n# note!\\\na=(1 # )\n)) rm -rf /tmp/x",
      "CI=$(printf %s /tmp\\ (N)#2 | wc -c) rm -rf /tmp/x",
      "CI=$(printf %s /tmp(N)(.)#2 | wc -c) rm -rf /tmp/x",
      "CI=$(printf %s $(echo /tmp)(N)#2 | wc -c) rm -rf /tmp/x",
    ];
    const fixture = createConfiguredProviderFixture(scripted([
      ...commands.map((command, index) => fakeShellRun(`pattern_after_word_note_${index}`, command)),
      finalText("every command refused"),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      client.setPermissionOption("reject_once");
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      const run = await runPrompt(client, "Run the commands.", TIMEOUT);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const notes = run.messages
        .filter((message: any) => message.method === "session/request_permission")
        .map((message: any) =>
          String(message.params.toolCall.title).endsWith(
            "(risk: command may remove files forcefully; safer: inspect targets first)",
          ),
        );
      expect(notes).toEqual(commands.map(() => true));
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "a removal after an assignment or a redirection whose word holds a pattern gets its note",
  async () => {
    // bash with extglob and zsh read `@(a|b)` and `test(N)` as part of their word, so each command runs `rm`.
    const commands = [
      "CI=@(a|b) rm -rf /tmp/x",
      "CI=test(N) rm -rf /tmp/x",
      "env CI=@(a|b) rm -rf /tmp/x",
      "CI=1 >out_@(a|b) rm -rf /tmp/x",
      "su -c 'CI=@(a|b) rm -rf /tmp/x'",
    ];
    const fixture = createConfiguredProviderFixture(scripted([
      ...commands.map((command, index) => fakeShellRun(`pattern_word_note_${index}`, command)),
      finalText("every command refused"),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      client.setPermissionOption("reject_once");
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      const run = await runPrompt(client, "Run the commands.", TIMEOUT);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const notes = run.messages
        .filter((message: any) => message.method === "session/request_permission")
        .map((message: any) =>
          String(message.params.toolCall.title).endsWith(
            "(risk: command may remove files forcefully; safer: inspect targets first)",
          ),
        );
      expect(notes).toEqual(commands.map(() => true));
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "a removal after a redirection whose target name=( ) holds a pattern gets its note, and a > in a pattern hides no option",
  async () => {
    // zsh reads `> a=(a|b)` as it reads `>a=(a|b)`, a file name pattern, so each of the first four runs `rm`.
    // bash with extglob passes `-@(a>n)` on as one word, as it passes `-@(a|n)`, so the last two read alike.
    const commands = [
      "CI=1 > a=(a|b) rm -rf /tmp/x",
      "CI=a> b=(a|b) rm -rf /tmp/x",
      "CI=1 >| a=(a|b) rm -rf /tmp/x",
      "su -c 'CI=1 > a=(a|b) rm -rf /tmp/x'",
      "su -c 'git clean -f -@(a>n)'",
      "su -c 'git clean -f -@(a|n)'",
    ];
    const fixture = createConfiguredProviderFixture(scripted([
      ...commands.map((command, index) => fakeShellRun(`target_pattern_note_${index}`, command)),
      finalText("every command refused"),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      client.setPermissionOption("reject_once");
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      const run = await runPrompt(client, "Run the commands.", TIMEOUT);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const notes = run.messages
        .filter((message: any) => message.method === "session/request_permission")
        .map((message: any) =>
          String(message.params.toolCall.title).endsWith(
            "(risk: command may remove files forcefully; safer: inspect targets first)",
          ),
        );
      expect(notes).toEqual([true, true, true, true, false, false]);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "a removal on the line after an su -c script's line with no program gets its note",
  async () => {
    // Every shell runs `rm` from these scripts: a line of redirections alone or of an assignment alone runs no
    // program, and a comment runs to its newline. A here-document's body is no command.
    const notes: [string, boolean][] = [
      ["su -c '>/dev/null\nrm -rf /tmp/x'", true],
      ["su -c 'CI=1 # quiet\nrm -rf /tmp/x'", true],
      ["su -c 'CI=1\nsudo rm -rf /tmp/x'", true],
      ["su -c '>/dev/null <<EOF\nrm -rf /tmp/x\nEOF'", false],
    ];
    const fixture = createConfiguredProviderFixture(scripted([
      ...notes.map(([command], index) => fakeShellRun(`su_next_line_note_${index}`, command)),
      finalText("every command refused"),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      client.setPermissionOption("reject_once");
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      const run = await runPrompt(client, "Run the commands.", TIMEOUT);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const seen = run.messages
        .filter((message: any) => message.method === "session/request_permission")
        .map((message: any) =>
          String(message.params.toolCall.title).endsWith(
            "(risk: command may remove files forcefully; safer: inspect targets first)",
          ),
        );
      expect(seen).toEqual(notes.map(([, note]) => note));
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);
