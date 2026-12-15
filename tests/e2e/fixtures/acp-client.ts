// The ACP client the end-to-end suites drive `junket acp` with: one spawned
// process, JSON-RPC over stdio, and the reads a case waits on. It lives here so
// a suite can drive ACP without carrying the fixtures of `acp.test.ts`.

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { JUNKET_BIN, fxChildEnv, REPO_ROOT } from "../../evals/eval-helpers";
import { LineQueue } from "../line-queue";
import { localCreditsEnv } from "../tmux-helpers";

export class AcpReadTimeoutError extends Error {
  constructor() {
    super("ACP readLine timeout");
  }
}

export const CONFIG_UPDATES_INITIALIZE = { protocolVersion: 1, clientCapabilities: { _meta: { fx: { configOptionUpdates: true } } } };

/// True when a line is a `config_option_update` notification.
export function isConfigOptionUpdate(message: any): boolean {
  return message.method === "session/update" && message.params?.update?.sessionUpdate === "config_option_update";
}

// The default prompt timeout: a live model can take longer than a fixture.
const LIVE_TIMEOUT = 120_000;

export class AcpClient {
  private proc: ChildProcess;
  private buffer: string = "";
  private queue = new LineQueue();
  // A read can end inside a multi-byte character; the decoder keeps it.
  private decoder = new TextDecoder();
  private _stdoutChunks: Buffer[] = [];
  private _closed = false;
  private _stderrChunks: Buffer[] = [];
  private activeSessionId: string | null = null;
  private pendingSessionTargets = new Map<number | string, string>();
  private pendingNewSessions = new Set<number | string>();
  readonly rawLines: string[] = [];
  private permissionOptionId: "allow_once" | "allow_always" | "reject_once" = "reject_once";
  private holdPermissionRequests = false;
  private elicitationHandler?: (
    params: Record<string, unknown>,
    id: number | string,
  ) => object | undefined;
  private mcpMessageHandler?: (params: any) => object | undefined;
  readonly mcpMessages: any[] = [];

  constructor(proc: ChildProcess) {
    this.proc = proc;
    proc.stdout!.on("data", (chunk: Buffer) => {
      this._stdoutChunks.push(chunk);
      this.buffer += this.decoder.decode(chunk, { stream: true });
      const parts = this.buffer.split("\n");
      this.buffer = parts.pop() ?? "";
      for (const line of parts) {
        if (line.trim()) {
          this.rawLines.push(line);
          this.queue.push(line);
        }
      }
    });
    proc.stderr!.on("data", (chunk: Buffer) => { this._stderrChunks.push(chunk); });
    proc.on("close", () => { this._closed = true; });
  }

  static async create(opts?: {
    cwd?: string;
    args?: string[];
    env?: Record<string, string | undefined>;
    omitHome?: boolean;
  }): Promise<AcpClient> {
    const args = opts?.args ?? ["acp"];
    // The model-backed tests below start junket on the developer's own key.
    const inheritedEnv: Record<string, string | undefined> = fxChildEnv({}, { keepCredentials: true });
    if (opts?.omitHome) delete inheritedEnv.HOME;
    for (const [key, value] of Object.entries(opts?.env ?? {})) {
      if (value === undefined) {
        delete inheritedEnv[key];
      } else {
        inheritedEnv[key] = value;
      }
    }
    const proc = nodeSpawn(JUNKET_BIN, args, {
      env: localCreditsEnv({
        ...inheritedEnv,
        NO_COLOR: "1",
        PATH: inheritedEnv.PATH ?? "",
      }),
      cwd: opts?.cwd ?? REPO_ROOT,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return new AcpClient(proc);
  }

  get stderr(): string {
    return Buffer.concat(this._stderrChunks).toString();
  }

  get hookEvents(): any[] {
    return this.rawLines.map(line => JSON.parse(line)).filter(message => message.method === "libfx/hook").map(message => message.params);
  }

  get closed(): boolean {
    return this._closed;
  }

  // The pid of the junket process this client started, for a test that signals it.
  get processId(): number {
    if (!this.proc.pid) throw new Error("junket acp has no process id");
    return this.proc.pid;
  }

  setPermissionOption(optionId: "allow_once" | "allow_always" | "reject_once"): void {
    this.permissionOptionId = optionId;
  }

  setHoldPermissionRequests(hold: boolean): void {
    this.holdPermissionRequests = hold;
  }

  setElicitationHandler(handler: (
    params: Record<string, unknown>,
    id: number | string,
  ) => object | undefined): void {
    this.elicitationHandler = handler;
  }

  /// Serves MCP over ACP: `handler` returns the `{ result }` or `{ error }`
  /// carrier for each `mcp/message` request, or undefined to leave it pending.
  setMcpMessageHandler(handler: (params: any) => object | undefined): void {
    this.mcpMessageHandler = handler;
  }

  drainBufferedMessages(): any[] {
    return this.queue.drain().map((line) => JSON.parse(line)).filter((message) => !isConfigOptionUpdate(message));
  }

  send(msg: object): void {
    let outgoing = msg as any;
    if (
      outgoing.method === "session/new" &&
      (typeof outgoing.id === "number" || typeof outgoing.id === "string")
    ) {
      this.pendingNewSessions.add(outgoing.id);
    }
    if (
      (outgoing.method === "session/load" || outgoing.method === "session/resume") &&
      (typeof outgoing.id === "number" || typeof outgoing.id === "string") &&
      typeof outgoing.params?.sessionId === "string"
    ) {
      this.pendingSessionTargets.set(outgoing.id, outgoing.params.sessionId);
    }
    if (
      this.activeSessionId !== null &&
      [
        "session/prompt",
        "session/cancel",
        "session/set_mode",
        "session/set_config_option",
      ].includes(outgoing.method) &&
      outgoing.params?.sessionId === undefined
    ) {
      outgoing = {
        ...outgoing,
        params: { ...(outgoing.params ?? {}), sessionId: this.activeSessionId },
      };
    }
    this.proc.stdin!.write(JSON.stringify(outgoing) + "\n");
  }

  endStdin(): void {
    this.proc.stdin!.end();
  }

  async readLine(timeoutMs = 10_000): Promise<object> {
    // junket sends a config_option_update when the model catalog lands after a
    // setup reply, at no fixed place among the other lines, so a read skips
    // it. Tests read it from rawLines (`configOptionUpdates`).
    let message: any;
    do {
      const line = await this.queue.next(timeoutMs, () => new AcpReadTimeoutError());
      message = JSON.parse(line);
    } while (isConfigOptionUpdate(message));
    if (typeof message.id === "number" || typeof message.id === "string") {
      if (this.pendingNewSessions.delete(message.id)) {
        if (message.error === undefined && typeof message.result?.sessionId === "string") {
          this.activeSessionId = message.result.sessionId;
        }
      }
      const sessionId = this.pendingSessionTargets.get(message.id);
      if (sessionId !== undefined) {
        this.pendingSessionTargets.delete(message.id);
        if (message.error === undefined) this.activeSessionId = sessionId;
      }
    }
    if (message.method === "session/request_permission" && message.id !== undefined) {
      if (!this.holdPermissionRequests) {
        this.send({
          jsonrpc: "2.0",
          id: message.id,
          result: { outcome: { outcome: "selected", optionId: this.permissionOptionId } },
        });
      }
    }
    if (message.method === "mcp/message" && message.id !== undefined) {
      this.mcpMessages.push(message);
      const carrier = this.mcpMessageHandler?.(message.params ?? {});
      if (carrier !== undefined) {
        this.send({ jsonrpc: "2.0", id: message.id, result: carrier });
      }
    }
    if (
      message.method === "elicitation/create" &&
      message.id !== undefined &&
      this.elicitationHandler
    ) {
      const result = this.elicitationHandler(message.params ?? {}, message.id);
      if (result !== undefined) {
        this.send({
          jsonrpc: "2.0",
          id: message.id,
          result,
        });
      }
    }
    return message;
  }

  async request(method: string, params?: object, id?: number, timeoutMs?: number): Promise<object> {
    const reqId = id ?? Math.floor(Math.random() * 100000);
    this.send({ jsonrpc: "2.0", id: reqId, method, params: params ?? {} });
    let resp: any;
    do {
      resp = await this.readLine(timeoutMs) as any;
    } while (resp.id !== reqId);
    if (resp.error === undefined) {
      if (method === "session/new" && typeof resp.result?.sessionId === "string") {
        this.activeSessionId = resp.result.sessionId;
      } else if (
        (method === "session/load" || method === "session/resume") &&
        typeof (params as any)?.sessionId === "string"
      ) {
        this.activeSessionId = (params as any).sessionId;
      } else if (method === "session/close") {
        this.activeSessionId = null;
      }
    }
    return resp as object;
  }

  /// The lines junket wrote to stdout that are not valid UTF-8.
  get invalidUtf8Lines(): Buffer[] {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const bytes = Buffer.concat(this._stdoutChunks);
    const invalid: Buffer[] = [];
    let start = 0;
    while (start < bytes.length) {
      const newline = bytes.indexOf(0x0a, start);
      const end = newline === -1 ? bytes.length : newline;
      const line = bytes.subarray(start, end);
      try {
        decoder.decode(line);
      } catch {
        invalid.push(line);
      }
      start = end + 1;
    }
    return invalid;
  }

  /** False once the agent process has exited or been killed. */
  isRunning(): boolean {
    return this.proc.exitCode === null && this.proc.signalCode === null;
  }

  kill(signal: NodeJS.Signals = "SIGKILL"): boolean {
    return this.proc.kill(signal);
  }

  get signalCode(): NodeJS.Signals | null {
    return this.proc.signalCode;
  }

  async close(): Promise<void> {
    if (!this._closed) {
      this.proc.stdin!.end();
      this.proc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 200));
      if (!this._closed) this.proc.kill("SIGKILL");
    }
  }

  async waitForExit(timeoutMs = 10_000): Promise<number | null> {
    if (this.proc.exitCode !== null) return this.proc.exitCode;
    return await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("ACP process exit timeout")),
        timeoutMs,
      );
      this.proc.once("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  }
}

/// Waits until `condition` holds, or fails after `timeoutMs`.
export async function waitForCondition(
  label: string,
  condition: () => boolean,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/// Sends one text prompt and reads until its reply, collecting what came first.
export async function runPrompt(client: AcpClient, text: string, timeoutMs = LIVE_TIMEOUT) {
  return runPromptBlocks(client, [{ type: "text", text }], timeoutMs);
}

/// The same for a prompt that carries more than text blocks.
export async function runPromptBlocks(
  client: AcpClient,
  prompt: Array<Record<string, unknown>>,
  timeoutMs = LIVE_TIMEOUT,
) {
  const promptId = Math.floor(Math.random() * 100000) + 1000;
  client.send({
    jsonrpc: "2.0",
    id: promptId,
    method: "session/prompt",
    params: { prompt },
  });

  const messages: any[] = [];
  let promptResult: any = null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const msg = await client.readLine(Math.min(30_000, Math.max(1_000, deadline - Date.now()))) as any;
    if (msg.id === promptId && (msg.result !== undefined || msg.error !== undefined)) {
      promptResult = msg;
      break;
    }
    messages.push(msg);
  }
  if (!promptResult) throw new Error(`ACP prompt timed out; messages=${JSON.stringify(messages)}`);
  return { promptResult, messages };
}
