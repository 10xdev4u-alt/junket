// e2e-matrix
// What a tool call's result looks like in the request the model sees next, on
// the connection a user configures. The gateway suites read it out of a
// `prompt` array; a chat-completions connection carries the same output as a
// `tool` message, so `toolResultText` (`fixtures/chat-completions.ts`) reads
// from there. The first case is the FIFO `read_file` refusal: junket must say
// why it did not block, and it must say it to the model.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
import { completion, createConfiguredProviderFixture, toolCompletion, toolResultText } from "./fixtures/chat-completions";

const TIMEOUT = 30_000;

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
