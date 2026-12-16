// e2e-matrix
// `AcpClient`, the reader every ACP suite shares: what a read does when its
// deadline passes, when lines queue before it starts, and when a reply comes
// after a short timeout. A fake child process carries the streams, so no
// junket process runs here.
import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { AcpClient, AcpReadTimeoutError } from "./fixtures/acp-client";

// A child process that carries only the streams `AcpClient` reads, so a test
// can hand it lines without starting junket.
function fakeAcpProcess() {
  const proc = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { write() {} },
  });
  return {
    proc: proc as unknown as ChildProcess,
    write: (message: object) => { proc.stdout.emit("data", Buffer.from(`${JSON.stringify(message)}\n`)); },
  };
}

test("a read that timed out does not take the next line", async () => {
  const fake = fakeAcpProcess();
  const client = new AcpClient(fake.proc);
  await expect(client.readLine(30)).rejects.toBeInstanceOf(AcpReadTimeoutError);
  fake.write({ jsonrpc: "2.0", id: 7, result: { late: true } });
  expect(await client.readLine(500)).toEqual({ jsonrpc: "2.0", id: 7, result: { late: true } });
});

test("two reads time out one after the other, then one line arrives: the third read gets it, once", async () => {
  const fake = fakeAcpProcess();
  const client = new AcpClient(fake.proc);
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(client.readLine(20)).rejects.toBeInstanceOf(AcpReadTimeoutError);
  }
  fake.write({ id: 1 });
  expect(await client.readLine(500)).toEqual({ id: 1 });
  await expect(client.readLine(50)).rejects.toBeInstanceOf(AcpReadTimeoutError);
});

test("lines that were queued before a read starts come back in order, with no wait", async () => {
  const fake = fakeAcpProcess();
  const client = new AcpClient(fake.proc);
  fake.write({ id: 1 });
  fake.write({ id: 2 });
  expect(await client.readLine(20)).toEqual({ id: 1 });
  expect(await client.readLine(20)).toEqual({ id: 2 });
});

test("a read that gets its line in time leaves no timer that takes a later line", async () => {
  const fake = fakeAcpProcess();
  const client = new AcpClient(fake.proc);
  const first = client.readLine(80);
  fake.write({ id: 1 });
  expect(await first).toEqual({ id: 1 });
  await Bun.sleep(150);
  fake.write({ id: 2 });
  expect(await client.readLine(500)).toEqual({ id: 2 });
});

test("a reader that retries after each short timeout, as readResponse does after 3 s, still gets a reply that comes later", async () => {
  const fake = fakeAcpProcess();
  const client = new AcpClient(fake.proc);
  setTimeout(() => fake.write({ jsonrpc: "2.0", id: 42, result: { ok: true } }), 250);
  const until = Date.now() + 2_000;
  let reply: any = null;
  while (reply === null && Date.now() < until) {
    try {
      reply = await client.readLine(20);
    } catch (err) {
      if (err instanceof AcpReadTimeoutError) continue;
      throw err;
    }
  }
  expect(reply?.result).toEqual({ ok: true });
});

// The wait a caller does when one read deadline passes but the reply is still
// coming: the same reader, one slice later.
async function readResponse(client: Pick<AcpClient, "readLine">, id: number, timeoutMs = 5_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const message = await client.readLine(Math.min(3_000, Math.max(100, deadline - Date.now()))) as any;
      if (message.id === id) return message;
    } catch (err) {
      if (err instanceof AcpReadTimeoutError) continue;
      throw err;
    }
  }
  throw new Error(`timed out waiting for ACP response id=${id}`);
}

test("response waits continue across an internal read slice timeout", async () => {
  let reads = 0;
  const reader = { async readLine(): Promise<object> { reads += 1; if (reads === 1) throw new AcpReadTimeoutError(); return { id: 7, result: {} }; } };
  expect(await readResponse(reader, 7, 1_000)).toEqual({ id: 7, result: {} });
  expect(reads).toBe(2);
});
