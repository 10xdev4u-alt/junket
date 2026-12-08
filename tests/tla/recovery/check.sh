#!/bin/sh
# Model-check the recovery module's model with TLC and require each config's
# expected verdict.
#
# recovery.cfg and recovery-deep.cfg are the correct module and must pass.
# Each recovery-mutation-*.cfg plants one defect, and the rule it names must
# catch it. Most are bugs junket has shipped:
#
#   stall-stop          stops a request after repeated quick failures      NeverGivesUp
#   no-wake             a wait whose deadline never fires                  Heals
#   stale-socket        a dead pooled connection shown as a failure        NoFalseAlarm
#   frozen-status       a retry warning left over a streaming answer       StatusHonest
#   no-closing          a closed window treated as a crash                 ResumesAfterClose
#   no-guard            a request that crashes junket resumes forever          CrashLoopStops
#   hot-retry           resending at once after a failure                  NoHotRetry
#   send-without-save   a retry sent without saving the record first       SaveBeforeSend
#   yield-retry-status  a continued turn shown as a retry ("attempt 2")    NoFalseAlarm
#   filter-unbounded    every blocked reply resent, without a bound        FilterBounded
#   filter-asks-early   the first blocked reply asks, with no resend       FilterBounded
#   cannot-ask-resends  junket ask resends a request that needs the user       CannotAskEnds
#   asking-host-resends the TUI resends without the user's answer          AskingHostWaits
#   filter-answer-keeps-count  the user's answer keeps the blocks' count  AnswerGivesResends
#   budget-on-unbudgeted  a non-budgeted host ends on the retry budget     BudgetOnlyForBudgeted
#   budget-never-ends   a budgeted host keeps retrying past its budget     BudgetEnds
#   updates-return      a send after a wait carries the refused effort
#                       updates again                                      DropsUpdatesOnce
#
# RecoveryTimed.tla adds a discrete clock. recovery-timed.cfg must pass, and
# each of its mutations plants one defect:
#
#   unbounded-wait      a Retry-After past the 30-second cap               WaitBounded
#   frozen-countdown    the countdown stops changing every second          StatusFresh
#   handoff             a resend shown as plain thinking after two seconds RetryStaysUntilAnswer
#
# Resume.tla models the app around the module across process exits.
# resume.cfg and resume-deep.cfg are the design and must pass;
# resume-today.cfg is junket before it, which leaves an interrupted request for
# the user (AutoResumes). Each resume-mutation-*.cfg plants one defect:
#
#   no-closing          a closed window counted as a crash                 NoFalseCrash
#   no-clear            a finished request's record left behind            NoFalseCrash
#   send-before-save    a send on the wire before its record is saved      CrashLoopStops
#   reset-on-resume     a resumed request saves a fresh death count        CrashLoopStops
#   resume-answered     a turn whose final answer was saved sent again     DoneNeverResent
#   resume-cancelled    a turn the user cancelled sent again               CancelNeverResumes
#   no-lock             a second junket resuming a session another holds       OneWorker
#   note-turn           a resumed turn started as a new turn with no work  SameTurn
#   guard-asks          at the guard, the launch asks                      ResumeNeverAsks
#   no-guard            the turn continues whatever its count              CrashLoopStops
#   guard-late          the guard looks only at the first send, after a    CrashLoopStops
#                       steer hid the count or a saved answer was delivered
#   tool-death-uncounted  a death while tools run is not counted           CrashLoopStops
#   rerun-death-uncounted  the count reaches the log only after the rerun  CrashLoopStops
#   fail-open           a failed turn left open reads as a crash           NoFalseCrash
#   tools-run-unsaved   a failed save of the tool calls still runs them    ToolsRunSaved
#   tools-run-unsaved-later  the same, only on a step after one that ran  ToolsRunSaved
#                       tools
#
# HeadlessClose.tla models how `junket ask` and `junket acp` end on a signal, or
# on the end of the client's input, in the middle of a turn, with the
# closer's steps: the handler's take, the save, the mark of each open
# session under its lock, the stop of every process junket started, then the
# exit, and the host's claim on its own exit.
# headless-close-ask.cfg and headless-close-acp.cfg are the design and must
# pass. headless-close-acp-early-end.cfg is a witness: under the design a
# turn end can come between the close's save and its mark, and it stands
# (EarlyEndStands), so it must break NoEarlyEnd.
# headless-close-*-current-*.cfg are junket before it: `junket ask` cancels on
# SIGTERM (CloseResumes) and dies on SIGHUP with its send's record
# (NoFalseCrash); `junket acp` cancels on the end of its input (CloseResumes)
# and saves no record, so the crash guard never counts its deaths
# (KillCounts). headless-close-*-design-b.cfg are the smaller change, which
# each break one rule. Each headless-close-mutation-*.cfg plants one defect:
#
#   int-closes          junket ask's Ctrl+C closes instead of cancelling       InterruptCancels
#   close-skips-save    the closer ends junket without closeActive             NoFalseCrash
#   eof-cancels         junket acp's end of input still cancels the turn       CloseResumes
#   no-record           junket acp gets the closer but saves no record         KillCounts
#   no-latch            the turn sends and starts tools after the close's
#                       save                                               NoStepAfterClose
#   no-latch-crash      the same, and its send record counts the close as
#                       a death                                            NoFalseCrash
#   latch-skips-record-only  a request after the save writes no record
#                       but is still sent                                  NoStepAfterClose
#   replay-skips-hold   the request a refreshed sign-in sends again skips
#                       the hold                                           NoStepAfterClose
#   review-skips-hold   the safety review's request skips the hold         NoStepAfterClose
#   hook-skips-hold     the hooks before a send and before the tools run
#                       after the save                                     NoStepAfterClose
#   tool-send-skips-hold  a running tool's own lookup and connect skip the
#                       hold                                               NoStepAfterClose
#   late-end-skips-hold  a cancel after the save ends the turn the close
#                       left open                                          CloseResumes
#   check-then-lock     a turn end reads the closer's flag before it takes
#                       the session's lock, so it lands after the mark     NoStepAfterClose
#   failed-end-skips-check  the drop of a failed resumed continuation
#                       ignores the closer's flag                          CloseResumes
#   exit-checks-latch-only  the host's exit looks only at the save's
#                       latch, so a run that ends between the handler and
#                       the save ends junket itself                            OneEnd
#   eof-skips-claim     junket acp's end of input closes without the claim,
#                       so during a signal's close it ends junket with status 0 OneEnd
#   close-skips-stop    the close's stop reaches only the listed helper
#                       groups, so a running shell command outlives it     ToolsStopped
#   stopped-tool-saves  a command the close stopped returns, and its
#                       cancelled result is saved                          StoppedToolUnsaved
#   chain-skips-hold    only a step's first hook holds, so the next hook
#                       of a chain starts after the save                   NoStepAfterClose
#   close-ignores-cancel  a close saves a cancelled turn as closed      CloseKeepsCancel
#   ack-before-durable  junket says "cancelled" before the mark is synced     CancelKept
#   mark-not-synced     the mark is a plain line that is never synced     CancelKept
#   late-cancel-marks   the marker marks a turn whose cancel came after
#                       the close's save                                   LateCancelLoses
#   late-cancel-acked   a session/cancel request after the close was taken
#                       gets a success answer, though junket took no cancel    CancelKept
# headless-close-cancel-today.cfg is junket today, with no cancel mark: a close
# after a cancel saves the turn as closed (CloseKeepsCancel).
#   close-kills-launcher  the close's stop kills a terminal's launcher
#                       before the terminal's own stop, so its command can
#                       run on after junket ended                              StopsByKind
#   cancel-stops-process-entry  junket ask's Ctrl+C stops junket's own children,
#                       a terminal's launcher among them                   CancelScope
#   reserve-then-check  a start checks, then takes its slot later, so a
#                       child starts after the close's save                NoStepAfterClose
#   wait-skips-reserved  the close's wait skips a start that took its slot,
#                       so junket ends while it spawns                         ChildrenStopped
#
# SessionHold.tla splits two of those steps into the steps the session's
# code takes, with the closer's begin and its scan of the open sessions
# between them: Session.close, which marks its turn, leaves the closer's
# list, and only then reads whether the marks began, and a turn end that
# needs a blob, which Session.admit decides once before any line or blob
# lands. session-hold-close.cfg and session-hold-write.cfg are the design
# and must pass. session-hold-*-current.cfg are junket before it: the close read
# the marks before it left the list (NoEndAfterMark), and the write put the
# turn's start and its blob before it decided (RefusedWritesNothing). Each
# session-hold-mutation-*.cfg plants one defect:
#
#   leave-before-mark   the close leaves the list before its own mark, so a
#                       close that holds leaves no close mark      HeldIsMarked
#   admit-each-batch    the write decides again before its last batch
#                                                                  RefusedWritesNothing
#
# Needs Java 11+ and tla2tools.jar, as ../README.md describes.
#
# Usage:
#   ./check.sh
#   ./check.sh recovery recovery-mutation-no-closing
#   TLA2TOOLS_JAR=/path/tla2tools.jar ./check.sh
set -eu

CDPATH='' cd -- "$(dirname -- "$0")/."
# shellcheck source-path=SCRIPTDIR source=../lib/tlc.sh
. ../lib/tlc.sh

tlc_verdicts "$@" <<'EOF'
Recovery recovery -
Recovery recovery-deep -
Recovery recovery-mutation-stall-stop NeverGivesUp
Recovery recovery-mutation-no-wake temporal
Recovery recovery-mutation-stale-socket NoFalseAlarm
Recovery recovery-mutation-yield-retry-status NoFalseAlarm
Recovery recovery-mutation-frozen-status StatusHonest
Recovery recovery-mutation-no-closing ResumesAfterClose
Recovery recovery-mutation-no-guard CrashLoopStops
Recovery recovery-mutation-hot-retry NoHotRetry
Recovery recovery-mutation-send-without-save SaveBeforeSend
Recovery recovery-mutation-poll-reopens StatusHonest
Recovery recovery-mutation-poll-drop-reasks PollKeepsSignIn
Recovery recovery-mutation-filter-unbounded FilterBounded
Recovery recovery-mutation-filter-asks-early FilterBounded
Recovery recovery-mutation-cannot-ask-resends CannotAskEnds
Recovery recovery-mutation-asking-host-resends AskingHostWaits
Recovery recovery-mutation-filter-answer-keeps-count AnswerGivesResends
Recovery recovery-mutation-budget-on-unbudgeted BudgetOnlyForBudgeted
Recovery recovery-mutation-budget-never-ends temporal
Recovery recovery-mutation-updates-return DropsUpdatesOnce
RecoveryTimed recovery-timed -
RecoveryTimed recovery-mutation-unbounded-wait WaitBounded
RecoveryTimed recovery-mutation-frozen-countdown StatusFresh
RecoveryTimed recovery-mutation-handoff RetryStaysUntilAnswer
RecoveryTimed recovery-mutation-poll-hot PollWaits
RecoveryTimed recovery-mutation-never-poll PollBounded
Resume resume -
Resume resume-deep -
Resume resume-today AutoResumes
Resume resume-mutation-no-closing NoFalseCrash
Resume resume-mutation-no-clear NoFalseCrash
Resume resume-mutation-send-before-save CrashLoopStops
Resume resume-mutation-reset-on-resume CrashLoopStops
Resume resume-mutation-resume-answered DoneNeverResent
Resume resume-mutation-resume-cancelled CancelNeverResumes
Resume resume-mutation-no-lock OneWorker -workers 1
Resume resume-mutation-note-turn SameTurn
Resume resume-mutation-guard-asks ResumeNeverAsks
Resume resume-mutation-no-guard CrashLoopStops
Resume resume-mutation-guard-late CrashLoopStops
Resume resume-mutation-tool-death-uncounted CrashLoopStops
Resume resume-mutation-rerun-death-uncounted CrashLoopStops
Resume resume-mutation-fail-open NoFalseCrash -workers 1
Resume resume-mutation-tools-run-unsaved ToolsRunSaved
Resume resume-mutation-tools-run-unsaved-later ToolsRunSaved
Resume resume-cancel-today CloseKeepsCancel
Resume resume-mutation-close-ignores-cancel CloseKeepsCancel
HeadlessClose headless-close-ask -
HeadlessClose headless-close-acp -
HeadlessClose headless-close-acp-early-end NoEarlyEnd
HeadlessClose headless-close-ask-current-term CloseResumes
HeadlessClose headless-close-ask-current-hup NoFalseCrash
HeadlessClose headless-close-acp-current-eof CloseResumes
HeadlessClose headless-close-acp-current-kill KillCounts
HeadlessClose headless-close-ask-design-b CloseResumes
HeadlessClose headless-close-acp-design-b KillCounts
HeadlessClose headless-close-mutation-int-closes InterruptCancels
HeadlessClose headless-close-mutation-close-skips-save NoFalseCrash
HeadlessClose headless-close-mutation-eof-cancels CloseResumes
HeadlessClose headless-close-mutation-no-record KillCounts
HeadlessClose headless-close-mutation-no-latch NoStepAfterClose
HeadlessClose headless-close-mutation-no-latch-crash NoFalseCrash
HeadlessClose headless-close-mutation-latch-skips-record-only NoStepAfterClose
HeadlessClose headless-close-mutation-replay-skips-hold NoStepAfterClose
HeadlessClose headless-close-mutation-review-skips-hold NoStepAfterClose
HeadlessClose headless-close-mutation-hook-skips-hold NoStepAfterClose
HeadlessClose headless-close-mutation-tool-send-skips-hold NoStepAfterClose
HeadlessClose headless-close-mutation-late-end-skips-hold CloseResumes
HeadlessClose headless-close-mutation-check-then-lock NoStepAfterClose
HeadlessClose headless-close-mutation-failed-end-skips-check CloseResumes
HeadlessClose headless-close-mutation-exit-checks-latch-only OneEnd
HeadlessClose headless-close-mutation-eof-skips-claim OneEnd
HeadlessClose headless-close-mutation-close-skips-stop ToolsStopped
HeadlessClose headless-close-mutation-stopped-tool-saves StoppedToolUnsaved
HeadlessClose headless-close-mutation-chain-skips-hold NoStepAfterClose
HeadlessClose headless-close-cancel-today CloseKeepsCancel
HeadlessClose headless-close-mutation-close-ignores-cancel CloseKeepsCancel
HeadlessClose headless-close-mutation-ack-before-durable CancelKept
HeadlessClose headless-close-mutation-mark-not-synced CancelKept
HeadlessClose headless-close-mutation-late-cancel-marks LateCancelLoses
HeadlessClose headless-close-mutation-late-cancel-acked CancelKept
HeadlessClose headless-close-mutation-close-kills-launcher StopsByKind
HeadlessClose headless-close-mutation-cancel-stops-process-entry CancelScope
HeadlessClose headless-close-mutation-reserve-then-check NoStepAfterClose
HeadlessClose headless-close-mutation-wait-skips-reserved ChildrenStopped
SessionHold session-hold-close -
SessionHold session-hold-write -
SessionHold session-hold-close-current NoEndAfterMark
SessionHold session-hold-write-current RefusedWritesNothing
SessionHold session-hold-mutation-leave-before-mark HeldIsMarked
SessionHold session-hold-mutation-admit-each-batch RefusedWritesNothing
EOF
