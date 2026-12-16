// e2e-matrix
// The slash commands a session advertises on the connection a user configures.
// The case sat in `acp: model-independent` behind a fake gateway, which under
// D-20 is a host route no E2E may use; that describe is out of the matrix, so
// CI never ran it. The fixture's completion saves the one turn `session/load`
// and `session/resume` need, and no other model request is involved.
import { expect, test } from "bun:test";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
import { completion, createConfiguredProviderFixture } from "./fixtures/chat-completions";

const TIMEOUT = 30_000;

test("session/new, session/load, and session/resume advertise only supported slash commands", async () => {
  const fixture = createConfiguredProviderFixture(body => completion(body.model, "Saved turn."));
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", {}, 2) as any;
    const sessionId = created.result.sessionId as string;
    const notification = await client.readLine() as any;
    expect(notification.method).toBe("session/update");
    expect(notification.params.update.sessionUpdate).toBe("available_commands_update");
    expect(notification.params.update.availableCommands.map((command: any) => command.name)).toEqual(["compact"]);

    // One saved turn, so the two reopen paths have a session to find.
    expect((await runPrompt(client, "Save one turn.", TIMEOUT)).promptResult.result.stopReason).toBe("end_turn");
    await client.close();
    client = undefined;

    for (const method of ["session/load", "session/resume"] as const) {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await client.request("initialize", { protocolVersion: 1 }, 10);
      client.send({
        jsonrpc: "2.0",
        id: 11,
        method,
        params: { sessionId, cwd: fixture.workspace, mcpServers: [] },
      });
      const updates: any[] = [];
      while (true) {
        const message = await client.readLine() as any;
        if (message.id === 11) {
          expect(message.error).toBeUndefined();
          break;
        }
        if (message.method === "session/update") updates.push(message.params.update);
      }
      const commandsUpdate = updates.find((update: any) => update.sessionUpdate === "available_commands_update");
      expect(commandsUpdate, method).toBeDefined();
      expect(commandsUpdate.availableCommands.map((command: any) => command.name), method).toEqual(["compact"]);
      expect(client.stderr).toBe("");
      await client.close();
      client = undefined;
    }
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);
