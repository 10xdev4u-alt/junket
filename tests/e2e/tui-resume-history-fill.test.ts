// e2e-matrix
// A resumed session's history fills scrollback a byte budget a frame while
// the live turn stays on screen (`tests/tla/flow_ledger/FlowLedger.tla`).
// Each test checks what the person sees, frame by frame, from junket's own
// terminal tape: the live turn after every frame (LiveShown), every history
// row once and in order at the end (ScrollbackOrdered), no frame over the
// budget (FrameBudget), and a fill that finishes (Completes). Set
// `JUNKET_RESUME_FILL_KEEP=1` to keep each case's trace, tape and scrollback.
import { describe, expect, test } from "bun:test";
import { JUNKET_BIN } from "../evals/eval-helpers";
import { BUSY_REDRAW_MESSAGE, FRAME_BYTES, TIMEOUT, TRANSCRIPT_VIEW_HINT, measureResizes, resumeWithLiveTurn } from "./resume-fill-harness";
import { tmuxAvailable } from "./tmux-helpers";

/// The stress cases run only with `JUNKET_RESUME_FILL_STRESS=1`. They take
/// minutes, and the resize one reports numbers rather than checking them.
/// `JUNKET_RESUME_FILL_BIN` points them at another build, such as main's.
const STRESS = process.env.JUNKET_RESUME_FILL_STRESS === "1";
const STRESS_BIN = process.env.JUNKET_RESUME_FILL_BIN ?? JUNKET_BIN;

function expectFacts(result: Awaited<ReturnType<typeof resumeWithLiveTurn>>, lines: number) {
  expect(result.scrollback).toEqual({ history_rows: lines, repeats: 0, out_of_order: 0, first_missing: [] });
  expect(result.prompt_rows).toBe(1);
  expect(result.frames.largest_write).toBeLessThanOrEqual(FRAME_BYTES);
  expect({ shown: result.frames.shown, hidden: result.frames.hidden, first_hidden: result.frames.first_hidden })
    .toEqual({ shown: true, hidden: 0, first_hidden: "" });
}

describe.skipIf(!tmuxAvailable())("tui: a resumed history fills scrollback while the live turn stays on screen", () => {
  test("junket --resume with a prompt: the turn shows after every frame, and every row lands once, in order", async () => {
    expectFacts(await resumeWithLiveTurn({ lines: 3000, send: "launch" }), 3000);
  }, TIMEOUT * 6);

  test("a prompt typed while the history is written: the turn shows after every frame", async () => {
    expectFacts(await resumeWithLiveTurn({ lines: 3000, send: "typed", sliceBytes: 16 * 1024 }), 3000);
  }, TIMEOUT * 6);

  test("a session opened from the picker: every frame stays within the budget while it fills", async () => {
    expectFacts(await resumeWithLiveTurn({ lines: 3000, send: "picker", sliceBytes: 16 * 1024 }), 3000);
  }, TIMEOUT * 6);

  test("more than 65,535 owed rows (40,000 long lines): the fill finishes, once, in order", async () => {
    // The configured protocols cap one message at 8 MiB content_bytes
    // (src/gateway/chat_completions_protocol.zig), and the full 389-byte fill
    // would make the seed reply about 16 MB. This fill keeps 40,000 lines
    // under the cap, and at width 100 each line still wraps to three rows:
    // 120,000 owed rows, above the 65,535 the case exists to cover.
    const lineFill = "alpha beta gamma delta ".repeat(8).trimEnd();
    expectFacts(await resumeWithLiveTurn({ lines: 40_000, send: "launch", lineFill }), 40_000);
  }, TIMEOUT * 12);

  test("a tool row that replaces itself many times during the fill: the fill still finishes", async () => {
    expectFacts(await resumeWithLiveTurn({ lines: 6000, send: "launch", tool: "storm" }), 6000);
  }, TIMEOUT * 8);

  test("Ctrl+O opened and closed during the fill: the fill goes on after it closes", async () => {
    expectFacts(await resumeWithLiveTurn({
      lines: 3000,
      send: "launch",
      duringFill: async (terminal) => {
        await terminal.waitForComposer(TIMEOUT);
        await terminal.sendKeys("C-o");
        await terminal.waitForText(TRANSCRIPT_VIEW_HINT, TIMEOUT);
        await terminal.sendKeys("C-o");
        await terminal.waitForComposer(TIMEOUT);
      },
    }), 3000);
  }, TIMEOUT * 6);

  test("Esc and a second prompt during the fill: both prompts land once, after the history", async () => {
    const result = await resumeWithLiveTurn({ lines: 3000, send: "launch", escThenSecond: true });
    expectFacts(result, 3000);
    expect(result.second_rows).toBe(1);
  }, TIMEOUT * 6);

  test("a busy terminal stopped at junket's start: the cut inside the history append is owed, and the fill finishes once, in order", async () => {
    // junket's writes do not wait (FXC-3067). Nothing reads the terminal, so the
    // first history slice is cut inside its append and its cleanup is
    // refused too; both stay owed until the terminal takes bytes again.
    const result = await resumeWithLiveTurn({ lines: 3000, send: "launch", busyTerminal: true, stopReader: "at_start" });
    expect(result.stop?.owed_at_stop).toBe(true);
    expect(result.partial_frames.inside_append).toBeGreaterThan(0);
    expect(result.partial_frames.cleanup_owed).toBeGreaterThan(0);
    // junket builds no frame for a terminal that cannot take bytes: a frame
    // while it is stopped runs only when the poll shows room, and takes some.
    expect(result.stop!.frames_taking_nothing).toBe(0);
    expect(result.stop!.cpu_seconds).toBeLessThan(1);
    expect(result.scrollback).toEqual({ history_rows: 3000, repeats: 0, out_of_order: 0, first_missing: [] });
    expect(result.prompt_rows).toBe(1);
    expect(result.key_shown).toBe(true);
  }, TIMEOUT * 6);

  test("a busy terminal stopped while the turn runs: the turn's rows land while junket recovers, and the recovery ends stable", async () => {
    // The turn's tool rows and the first lines of its reply land after a
    // frame the terminal took only part of, so the frame that recovers from
    // the cut finds rows it never planned for.
    const result = await resumeWithLiveTurn({
      lines: 6000,
      send: "launch",
      busyTerminal: true,
      sliceBytes: 16 * 1024,
      stopReader: "after_turn_starts",
      toolWhileStopped: true,
      textWhileStopped: "reply line one\nreply line two\nreply line three\n",
    });
    expect(result.stop?.owed_at_stop).toBe(true);
    expect(result.partial_frames.live_while_recovering).toBeGreaterThan(0);
    expect(result.stop!.frames_taking_nothing).toBe(0);
    expect(result.stop!.cpu_seconds).toBeLessThan(1);
    expect(result.scrollback).toEqual({ history_rows: 6000, repeats: 0, out_of_order: 0, first_missing: [] });
    expect(result.prompt_rows).toBe(1);
    expect(result.key_shown).toBe(true);
  }, TIMEOUT * 8);

  test("a screen cleared outside junket after it recovered from a cut: the next key's cursor check sees the clear", async () => {
    // While its terminal holds a cut frame, junket starts no cursor check and
    // ignores the answer to one it started before, since the cursor is not
    // where the footer says. Once the recovery commits, checks count again.
    const result = await resumeWithLiveTurn({
      lines: 3000,
      send: "launch",
      busyTerminal: true,
      stopReader: "at_start",
      clearAfterRecovery: true,
    });
    expect(result.native_clear?.cuts_before_clear).toBeGreaterThan(0);
    expect(result.native_clear!.recovering_at_clear).toBe(false);
    expect(result.native_clear!.checks_after_clear[0]).toBe("mismatch");
    expect(result.native_clear!.recovery_requested).toBe(true);
    expect(result.native_clear!.key_shown).toBe(true);
  }, TIMEOUT * 6);

  test("progress reports a stopped terminal cannot take for a minute: junket keeps running, owes only the newest, and sends it once", async () => {
    // A running turn reports its progress (OSC 9;4) again every 5 s. The
    // terminal needs only the newest, so a report that waits whole gives way
    // to the next one, and the queue of bytes junket owes stays small however
    // long the stall (`tests/tla/flow_ledger/OwedQueue.tla` ProgressBounded).
    const result = await resumeWithLiveTurn({
      lines: 3000,
      send: "launch",
      busyTerminal: true,
      stopReader: "after_turn_starts",
      progressWhileStopped: { reports: 11 },
    });
    expect(result.progress!.owed_reports).toBeGreaterThanOrEqual(11);
    expect(result.progress!.most_owed_progress).toBe(1);
    expect(result.progress!.most_owed_bytes).toBeLessThan(1024);
    expect(result.progress!.sent_after_resume).toBe(1);
    expect(result.stop!.cpu_seconds).toBeLessThan(2);
    expect(result.scrollback).toEqual({ history_rows: 3000, repeats: 0, out_of_order: 0, first_missing: [] });
    expect(result.key_shown).toBe(true);
  }, TIMEOUT * 10);

  test("a busy terminal stopped while junket resizes: junket ends, saying the terminal could not take the redraw", async () => {
    // A resize redraws the whole flow in one frame. A busy terminal takes only
    // part of it, and the next frame would redraw it all again from the start,
    // so junket ends instead of trying forever (FXC-3067 recovers only fill and
    // live frames).
    const result = await resumeWithLiveTurn({
      lines: 3000,
      send: "launch",
      busyTerminal: true,
      stopReader: "at_start",
      resizeWhileStopped: { cols: 90, rows: 36 },
      expectExit: true,
    });
    expect(result.exit?.ended).toBe(true);
    expect(result.exit!.reset_cuts).toBeGreaterThan(0);
    expect(result.exit!.stderr).toStartWith(`junket: ${BUSY_REDRAW_MESSAGE}\n`);
  }, TIMEOUT * 6);

  test("a theme change on a busy terminal: junket ends, saying the terminal could not take the redraw", async () => {
    const result = await resumeWithLiveTurn({
      lines: 3000,
      send: "launch",
      busyTerminal: true,
      // junket reads the terminal's theme reports once its composer shows.
      duringFill: async (terminal, _trace, steps) => {
        await terminal.waitForComposer(TIMEOUT);
        steps.switchTheme();
      },
      expectExit: true,
    });
    expect(result.exit?.ended).toBe(true);
    expect(result.exit!.reset_cuts).toBeGreaterThan(0);
    expect(result.exit!.stderr).toStartWith(`junket: ${BUSY_REDRAW_MESSAGE}\n`);
  }, TIMEOUT * 6);

  test("a resize during the fill keeps its one-frame replay: every row lands once, in order", async () => {
    const result = await resumeWithLiveTurn({
      lines: 3000,
      send: "launch",
      duringFill: async (terminal) => {
        await terminal.waitForComposer(TIMEOUT);
        await terminal.resizeWindow(70, 30);
        await terminal.waitForComposer(TIMEOUT);
        await terminal.resizeWindow(100, 40);
        await terminal.waitForComposer(TIMEOUT);
      },
    });
    expect(result.scrollback).toEqual({ history_rows: 3000, repeats: 0, out_of_order: 0, first_missing: [] });
    expect(result.prompt_rows).toBe(1);
  }, TIMEOUT * 6);
});

describe.skipIf(!tmuxAvailable() || !STRESS)("tui: a resumed history fill under stress", () => {
  test("about 20 MB of history (55,000 long lines): the fill finishes, once, in order, a budget a frame", async () => {
    expectFacts(await resumeWithLiveTurn({ lines: 55_000, send: "launch", bin: STRESS_BIN }), 55_000);
  }, TIMEOUT * 20);

  test("resizes on a huge session after the fill: numbers only, and every row still lands once, in order", async () => {
    let numbers: Awaited<ReturnType<typeof measureResizes>> | undefined;
    const result = await resumeWithLiveTurn({
      lines: 40_000,
      send: "launch",
      bin: STRESS_BIN,
      afterFill: async (terminal) => {
        numbers = await measureResizes(terminal, [[60, 30], [160, 50], [60, 30], [160, 50], [100, 40]]);
      },
    });
    // Resize keeps its one-frame replay, so its numbers are reported, not
    // checked: compare them with the same run against main's build.
    console.log(JSON.stringify({ resize: numbers, bin: STRESS_BIN }));
    expect(result.scrollback).toEqual({ history_rows: 40_000, repeats: 0, out_of_order: 0, first_missing: [] });
    expect(result.prompt_rows).toBe(1);
  }, TIMEOUT * 20);
});
