import { readFileSync } from "node:fs";

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\x1b\[[0-9;]*[A-Za-z]/g;
const FAIL_LINE = /^(?:\(fail\)|✗) (.+?)(?: \[\d+(?:\.\d+)?(?:ns|us|µs|ms|s)\])?$/;
const PASS_LINE = /^(?:\(pass\)|✓) (.+?)(?: \[\d+(?:\.\d+)?(?:ns|us|µs|ms|s)\])?$/;
const RECAP_HEADER_LINE = /^(\d+)\s+tests?\s+failed:$/;
const RECAP_DETAIL_LINE = /^\s+\^ /;
const RAN_LINE = /^Ran\s+(\d+)\s+tests?\s+across\s+1\s+file\./;
const PASS_SUMMARY_LINE = /^\s*(\d+)\s+pass$/;
const FAIL_SUMMARY_LINE = /^\s*(\d+)\s+fail$/;
const ERROR_SUMMARY_LINE = /^\s*([1-9]\d*)\s+errors?$/;
const ZERO_MATCH_LINE = /error:\s+regex\s+".*"\s+matched\s+0\s+tests\./;

export interface ParsedBunTestLog {
  failedNames: string[];
  passedNames: string[];
  recapNames: string[];
  recapExpected: number | null;
  ranCount: number | null;
  passCount: number | null;
  failCount: number | null;
  sawErrorSummary: boolean;
  sawZeroMatch: boolean;
}

export function parseBunTestLog(text: string): ParsedBunTestLog {
  const failedNames: string[] = [];
  const passedNames: string[] = [];
  let recapNames: string[] = [];
  let recapExpected: number | null = null;
  let inRecap = false;
  let ranCount: number | null = null;
  let passCount: number | null = null;
  let failCount: number | null = null;
  let sawErrorSummary = false;
  let sawZeroMatch = false;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(ANSI_ESCAPE, "");
    const trimmed = line.trim();

    if (inRecap) {
      if (trimmed === "") {
        inRecap = false;
        continue;
      }
      const recapMatch = line.match(FAIL_LINE);
      if (recapMatch) {
        recapNames.push(recapMatch[1]);
        continue;
      }
      if (RECAP_DETAIL_LINE.test(line)) {
        continue;
      }
      inRecap = false;
      recapExpected = null;
    }

    const recapHeader = trimmed.match(RECAP_HEADER_LINE);
    if (recapHeader) {
      recapExpected = Number(recapHeader[1]);
      recapNames = [];
      inRecap = true;
      continue;
    }

    const failMatch = line.match(FAIL_LINE);
    if (failMatch) {
      failedNames.push(failMatch[1]);
      continue;
    }

    const passMatch = line.match(PASS_LINE);
    if (passMatch) {
      passedNames.push(passMatch[1]);
      continue;
    }

    const ranMatch = trimmed.match(RAN_LINE);
    if (ranMatch) {
      ranCount = Number(ranMatch[1]);
      continue;
    }

    const passSummary = line.match(PASS_SUMMARY_LINE);
    if (passSummary) {
      passCount = Number(passSummary[1]);
      continue;
    }

    const failSummary = line.match(FAIL_SUMMARY_LINE);
    if (failSummary) {
      failCount = Number(failSummary[1]);
      continue;
    }

    if (ERROR_SUMMARY_LINE.test(line)) {
      sawErrorSummary = true;
      continue;
    }

    if (ZERO_MATCH_LINE.test(line)) {
      sawZeroMatch = true;
    }
  }

  return {
    failedNames,
    passedNames,
    recapNames,
    recapExpected,
    ranCount,
    passCount,
    failCount,
    sawErrorSummary,
    sawZeroMatch,
  };
}

function escapeRegexSegment(segment: string): string {
  return segment.replace(/[\\^$.*+?()[\]{}|]/g, (ch) => `\\${ch}`);
}

function countByName(names: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const name of names) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

export function buildRetryFilter(
  attemptText: string,
  maxRetries: number,
): { count: number; regex: string } | null {
  const parsed = parseBunTestLog(attemptText);
  if (
    parsed.ranCount === null ||
    parsed.sawErrorSummary ||
    parsed.failCount === null ||
    parsed.failedNames.length === 0 ||
    parsed.failedNames.length > maxRetries ||
    parsed.failedNames.length !== parsed.failCount ||
    (parsed.recapExpected !== null &&
      (parsed.recapNames.length !== parsed.recapExpected ||
        parsed.recapNames.length !== parsed.failedNames.length))
  ) {
    return null;
  }

  for (const name of parsed.failedNames) {
    if (name === "(unnamed)" || name.endsWith(" > (unnamed)")) {
      return null;
    }
  }

  const unique = [...new Set(parsed.failedNames)];
  // Bun prints nested describes with " > " in (fail) lines, while `-t` matches
  // describe prefixes joined by a single space. Allowing either preserves
  // literal " > " inside a test or describe name as well.
  const alts = unique.map((name) =>
    name.split(" > ").map(escapeRegexSegment).join("(?: > | )"),
  );
  return {
    count: parsed.failedNames.length,
    regex: `^(?:${alts.join("|")})$`,
  };
}

function attribute(attributes: string, name: string): string | null {
  const match = new RegExp(`\\b${name}="([^"]*)"`).exec(attributes);
  return match ? match[1]! : null;
}

export interface JunitCase {
  /// The test's identity. Names can repeat, so the file and line are part of it.
  key: string;
  failed: boolean;
  skipped: boolean;
}

/// The cases a Bun JUnit report lists. Bun writes every case, passing, skipped,
/// or not, which is what the console report no longer does.
export function parseJunitCases(xml: string): JunitCase[] {
  const cases: JunitCase[] = [];
  const caseTag = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  for (const match of xml.matchAll(caseTag)) {
    const attributes = match[1] ?? "";
    const name = attribute(attributes, "name");
    if (name === null) continue;
    const file = attribute(attributes, "file") ?? "";
    const line = attribute(attributes, "line") ?? "";
    const body = match[2] ?? "";
    cases.push({
      key: `${name}\u0000${file}\u0000${line}`,
      failed: /<(?:failure|error)\b/.test(body),
      skipped: /<skipped\b/.test(body),
    });
  }
  return cases;
}

export function targetedRetryMatchedAll(
  attemptText: string,
  retryText: string,
  attemptJunit?: string,
  retryJunit?: string,
): boolean {
  const attempt = parseBunTestLog(attemptText);
  const retry = parseBunTestLog(retryText);
  const needed = countByName(attempt.failedNames);
  const neededTotal = [...needed.values()].reduce((sum, count) => sum + count, 0);

  if (
    needed.size === 0 ||
    retry.sawErrorSummary ||
    retry.failCount !== 0 ||
    retry.passCount === null ||
    retry.ranCount === null ||
    retry.ranCount !== neededTotal ||
    retry.passCount !== retry.ranCount
  ) {
    return false;
  }

  // With a JUnit report, prove that each failing case passed. Bun 1.3 prints no
  // `(pass)` line, and two cases can share a name while only one runs, so the
  // counts alone cannot tell a real retry from a same-name pass.
  if (attemptJunit !== undefined && retryJunit !== undefined) {
    const attemptCases = parseJunitCases(attemptJunit);
    const retryCases = parseJunitCases(retryJunit);
    const countKeys = (cases: JunitCase[]) => {
      const counts = new Map<string, number>();
      for (const testCase of cases) counts.set(testCase.key, (counts.get(testCase.key) ?? 0) + 1);
      return counts;
    };
    const attemptCounts = countKeys(attemptCases);
    const retryCounts = countKeys(retryCases);
    const failedKeys = attemptCases
      .filter((testCase) => testCase.failed)
      .map((testCase) => testCase.key);
    const passedKeys = new Set(
      retryCases
        .filter((testCase) => !testCase.failed && !testCase.skipped)
        .map((testCase) => testCase.key),
    );
    // Two tests can share a name, file, and registration line, such as two
    // calls to one `test(...)` helper. The key then cannot say which case ran,
    // so fall back to the whole file rather than accept a same-key pass.
    return failedKeys.length > 0 && failedKeys.every((key) =>
      (attemptCounts.get(key) ?? 0) === 1 &&
      (retryCounts.get(key) ?? 0) === 1 &&
      passedKeys.has(key)
    );
  }

  return true;
}

export function targetedRetryMatchedZero(retryText: string): boolean {
  const retry = parseBunTestLog(retryText);
  return retry.sawZeroMatch && retry.failCount === null;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const [command, firstPath, secondArg] = args;
  if (command === "filter" && args.length === 3 && firstPath && secondArg) {
    const maxRetries = Number(secondArg);
    if (!Number.isInteger(maxRetries) || maxRetries < 1) {
      process.stderr.write(`invalid max retries: ${secondArg}\n`);
      process.exit(2);
    }
    const spec = buildRetryFilter(readFileSync(firstPath, "utf8"), maxRetries);
    if (spec) {
      process.stdout.write(`${spec.count}\n${spec.regex}\n`);
    }
    process.exit(0);
  }
  if (command === "matched-all" && (args.length === 3 || args.length === 5) && firstPath && secondArg) {
    const junitPair = args.length === 5 ? [args[3]!, args[4]!] as const : undefined;
    const ok = targetedRetryMatchedAll(
      readFileSync(firstPath, "utf8"),
      readFileSync(secondArg, "utf8"),
      junitPair ? readFileSync(junitPair[0], "utf8") : undefined,
      junitPair ? readFileSync(junitPair[1], "utf8") : undefined,
    );
    process.exit(ok ? 0 : 1);
  }
  if (command === "matched-zero" && args.length === 2 && firstPath) {
    const matchedZero = targetedRetryMatchedZero(readFileSync(firstPath, "utf8"));
    process.exit(matchedZero ? 0 : 1);
  }
  process.stderr.write(
    "usage: bun ci-retry-filter.ts <filter <attempt-log> <max-retries> | matched-all <attempt-log> <retry-log> [<attempt-junit> <retry-junit>] | matched-zero <retry-log>>\n",
  );
  process.exit(2);
}
