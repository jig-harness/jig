#!/usr/bin/env bun
/**
 * Resolve one otherwise-`accepted` review finding against the escalating
 * decline ladder — the mechanical read behind the triage rubric's
 * § The decline ladder.
 *
 * Usage:
 *   triage-ladder.ts --severity <sev> --tier <1-4> --category <cat|unknown>
 *                    --self-inflicted true|false|unknown
 *                    [--round N | --pr N [--key KEY]] [--local] [--obligatory]
 *                    [--config PATH]
 *
 *   --severity        `blocker` | `high` | `medium` | `low` | `unknown`, as
 *                     `severityOf` in drive-pr's summary-findings.ts reports
 *                     it. REQUIRED — passing it wrong is a usage error, not a
 *                     silent `unknown`.
 *   --tier            the rubric's priority tier the finding sits in: 1
 *                     CI/quality gates, 2 production code, 3 docs, 4 tests
 *                     (a VACUOUS test is tier 1, not 4). REQUIRED and always
 *                     knowable — it is the rubric's own first question — so it
 *                     is not defaulted: an omitted tier would silently remove
 *                     the standing safety net that keeps tier-1/2 findings
 *                     accepted while category emission is still pending.
 *   --category        a `categories` token from the config, or `unknown` when
 *                     the reviewer emitted no category tag (the answer for
 *                     every finding until the reviewer emits category
 *                     tags and this skill parses them). REQUIRED — an omitted flag must not be
 *                     indistinguishable from the explicit `unknown` a caller
 *                     passes when the finding genuinely carries none; a
 *                     category can only ever ADMIT, so silently defaulting it
 *                     here can wrongly decline a finding whose real category
 *                     should have admitted it. Validated against the LOADED
 *                     config's own vocabulary once it is known — an
 *                     unrecognised token is a usage error, not a silent
 *                     abstention that can decline a finding on a typo.
 *   --self-inflicted  self-inflicted.ts's answer for this finding's anchor.
 *                     REQUIRED — an omitted flag must not be indistinguishable
 *                     from the explicit `unknown` a caller passes when the
 *                     anchor genuinely was not measured; the rubric requires
 *                     this measurement for every finding. `unknown` is `null`,
 *                     NOT `false` — see the abstention it produces in the
 *                     output.
 *   --round           the round ordinal. Omit to read it mechanically from
 *                     `current-round.ts` (never from session memory).
 *   --pr              the PR to read the round for, when `--round` is omitted.
 *                     Defaults to the current branch's PR. With a known PR,
 *                     the ladder config is read from the driver's snapshot
 *                     (`$DRIVE_PR_POLICY_BOUND` for a stacked pull request,
 *                     else `$DRIVE_PR_POLICY_BASE`) or from the forge (the
 *                     pull request's base branch when it is the default branch
 *                     or requires a pull request for changes, else the default
 *                     branch), never from the checkout under review. A pull
 *                     request that cannot be identified — an unreadable
 *                     lookup, or gh finding none for the branch, which its
 *                     bounded branch search cannot prove — leaves the ladder
 *                     inert (accepted) and reports why, as does an unreadable
 *                     base or file. Only `--local` reads the working tree.
 *   --key             persist this finding's verdict with --pr, required before
 *                     a live accepted hold. A --round calculation never records
 *                     evidence for a drive.
 *   --local           this session reviews no pull request (a person's local
 *                     review of their own branch): read the working tree's
 *                     `.config/review-triage.yaml`. Verified before it is
 *                     honoured: refused (exit 2) with --pr or --key, in a
 *                     driver pass ($DRIVE_PR_TARGET, $DRIVE_PR_POLICY_BASE or
 *                     $DRIVE_PR_POLICY_BOUND set), and when the pull request
 *                     lookup finds one for this tree.
 *   --obligatory      the work must eventually happen, so a decline is
 *                     `deferred` (with a follow-up per deferral-protocol.md)
 *                     rather than `wont-fix`. The obligation boundary is the
 *                     rubric's and is unchanged by the ladder.
 *   --config          override the config path (tests; a checked-out variant).
 *   --finding-text    a file holding the finding's own text; for a `high` or
 *                     `blocker` finding the four grounds (where, what, when,
 *                     so what) are read from it and recorded beside the
 *                     severity. Recorded only: it changes no outcome, verdict,
 *                     park or exit code.
 *   --grounds         the pass's own reading of the four grounds from prose:
 *                     `present`, `absent` or `unreadable`. Recorded beside
 *                     the severity exactly as `--finding-text` is.
 *
 * Prints ONE JSON object on stdout. The fields a caller acts on:
 *
 *   stance       `accepted` (post the ordinary accepted reply and fix it) or
 *                `declined` (post `reply` verbatim).
 *   reply        the ready-to-post body for a decline, `null` otherwise. For a
 *                `deferred` decline the caller appends the follow-up issue
 *                link per deferral-protocol.md — this script does not file it.
 *   minimalDiff  `true` once an escalated band is in force: fix the finding
 *                with the smallest change that resolves it, no opportunistic
 *                refactor. The mandatory sibling sweep is unaffected.
 *   anomalies    every fail-open reason, never silent. A non-empty list on an
 *                `accepted` stance means the ladder did not arm, which is the
 *                pre-ladder rubric's own answer and not an error.
 *
 * Exit codes:
 *   0  a verdict was printed — INCLUDING an inert one. Fail-open is an answer.
 *   2  usage error or a verdict whose round changed before it was recorded.
 *
 * The ladder never exits nonzero for a config or round problem: it only ever
 * declines findings, so every uncertainty resolves toward `accepted` and says
 * why. A caller that treated an unreadable config as a hard failure would stop
 * a drive over a rule whose entire job is damping.
 *
 * On Windows, invoke through the runtime (`bun triage-ladder.ts …`) — a
 * shebang only carries the POSIX direct-execution path.
 */

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { formatJson } from "../../../../../plugin/shared/json-out.ts";
import {
  isGroundStatus,
  isSevereSeverity,
  lowerSeverity,
  readFindingGrounds,
  unreadableGrounds,
} from "../../../../../plugin/shared/drive/finding-grounds.ts";
import {
  fail,
  isDigits,
  isSafeDigits,
  runMain,
} from "../../../../../plugin/shared/cli.ts";
import {
  CANONICAL_SEVERITIES,
  CATEGORY_UNKNOWN,
  type LadderInput,
  type LoadResult,
  loadLadder,
  MAX_TIER,
  MIN_TIER,
  resolveStance,
  SEVERITY_UNKNOWN,
} from "../../shared/review-threads/ladder.ts";
import {
  loadLadderForReview,
  unreadableBase,
} from "../../shared/review-threads/ladder-review.ts";
import {
  lookupPr,
  type PrLookup,
  type RunResult,
  run,
} from "../../../../../plugin/shared/proc.ts";
import {
  POLICY_BASE_VARIABLE,
  POLICY_BOUND_VARIABLE,
} from "../../../../../plugin/shared/autonomy.ts";
import { skillArgv } from "../self.ts";
import type { RecordedLadderVerdict } from "../drive-pr/lib/state/ladder-verdict-model.ts";

/** The exact tokens `severityOf` (harness:skills/drive-pr/summary-findings.ts) can
 * produce — a malformed value (`urgent`, a typo) must not silently reach the
 * ladder as if it were a real severity: an unrecognised token abstains rather
 * than going through fail_open.inert_when_unknown's louder inert path, which
 * can turn an otherwise-accepted finding into a decline for no reason but a
 * bad CLI argument. */
const VALID_SEVERITIES = [...CANONICAL_SEVERITIES, SEVERITY_UNKNOWN];

/**
 * Pure interpretation of `current-round.ts`'s process result, split out from
 * `readRound` so the case that used to be silently dropped — a SUCCESSFUL
 * exit that still carries an anomaly on stderr — is unit-testable without a
 * subprocess or a fake git dir.
 *
 * current-round.ts can exit 0 with a genuine ordinal on stdout (it takes the
 * max of two counters) while still reporting on stderr that ONE of those
 * counters was unreadable or corrupt. A wrapper that only looks at stderr
 * after a nonzero exit never sees that: a valid ordinal from the other
 * counter arms the ladder and can decline a finding with no trace that part
 * of the round state was unreadable.
 */
function interpretRoundResult(
  r: Pick<RunResult, "code" | "stdout" | "stderr" | "timedOut">,
): [number, string] {
  if (r.code !== 0) {
    const why = r.timedOut ? "timed out" : `exited ${r.code}`;
    return [
      0,
      `current-round.ts ${why} — reading round 0, so the ladder does not arm this pass`,
    ];
  }
  const out = r.stdout.trim();
  if (!/^(0|[1-9][0-9]*)$/.test(out) || !Number.isSafeInteger(Number(out))) {
    return [
      0,
      `current-round.ts printed ${JSON.stringify(out)}, not an ordinal — reading round 0, so the ladder does not arm this pass`,
    ];
  }
  const round = Number.parseInt(out, 10);
  const relayed = r.stderr.trim();
  if (relayed !== "") {
    return [
      round,
      `current-round.ts (round ${round} still used): ${relayed.replaceAll("\n", " / ")}`,
    ];
  }
  return [round, ""];
}

/**
 * The round, read the way the rubric requires — mechanically, never recalled.
 * Any failure reads 0, which leaves the ladder inert, and says so: the same
 * fail-open polarity and the same announced-anomaly discipline
 * `current-round.ts` already applies inside itself.
 */
async function readRound(pr: string): Promise<[number, string]> {
  const r = await run(
    skillArgv(
      "resolve-review-comments",
      "current-round",
      pr === "" ? [] : [pr],
    ),
    {
      timeoutSec: 60,
    },
  );
  return interpretRoundResult(r);
}

/** The driver variables whose presence makes this run a drive pass, never local-only. */
const DRIVE_CONTEXT_VARIABLES = [
  "DRIVE_PR_TARGET",
  POLICY_BASE_VARIABLE,
  POLICY_BOUND_VARIABLE,
];

/** Refuse an explicit local review when the arguments or driver identify a PR. */
function requireLocalContext(pr: string, key: string): void {
  if (pr !== "" || key !== "")
    fail(
      2,
      "triage-ladder.ts: --local means this session reviews no pull request, so it excludes --pr and --key",
    );
  const driver = DRIVE_CONTEXT_VARIABLES.find(
    (name) => (process.env[name] ?? "").trim() !== "",
  );
  if (driver !== undefined)
    fail(
      2,
      `triage-ladder.ts: --local is refused in a driver pass ($${driver} is set): a drive always reviews a pull request.`,
    );
}

/**
 * Load the ladder config for this run. The working tree is read only for a
 * verified `--local` run; a pull request that cannot be identified — an
 * unreadable lookup, or gh's bounded branch search finding none — leaves the
 * ladder inert.
 */
async function loadConfigForRun(
  configPath: string,
  lookup: PrLookup | null,
  resolvedPr: string,
  local: boolean,
): Promise<LoadResult> {
  if (local) {
    const current = lookup ?? (await lookupPr(""));
    if (current.kind === "found")
      fail(
        2,
        `triage-ladder.ts: --local is refused: this tree has pull request #${current.pr}, whose findings its policy branch's ladder decides.`,
      );
  }
  if (configPath !== "") return loadLadder(configPath);
  const env = process.env;
  const override = env.JIG_REVIEW_TRIAGE_CONFIG;
  if (override !== undefined && override.trim() !== "")
    return loadLadder(override);
  if (local) return loadLadderForReview({ pr: "" });
  if (resolvedPr !== "") return loadLadderForReview({ pr: resolvedPr });
  const target = (env.DRIVE_PR_TARGET ?? "").trim();
  if (/^\d+$/.test(target)) return loadLadderForReview({ pr: target });
  const resolved = lookup ?? (await lookupPr(""));
  if (resolved.kind === "found")
    return loadLadderForReview({ pr: resolved.pr });
  if (resolved.kind === "none")
    return unreadableBase(
      "gh found no pull request for the current branch, but its bounded branch search cannot prove none exists; pass --local for a session that reviews no pull request",
    );
  return unreadableBase(
    `the current branch's pull request could not be determined (${resolved.reason})`,
  );
}

function takeValue(argv: string[], i: number, flag: string): string {
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("--")) {
    fail(2, `triage-ladder.ts: ${flag} needs a value`);
  }
  return v;
}

/**
 * Refuse the grounds flags in a combination or domain the reading cannot
 * honour: both sources at once, or a status outside the closed vocabulary.
 * The reading then records `unreadable`, never a guessed `present`.
 */
function checkGroundsFlags(findingText: string, groundsRaw: string): void {
  if (findingText !== "" && groundsRaw !== "")
    fail(2, "triage-ladder.ts: pass only one of --finding-text and --grounds");
  if (groundsRaw !== "" && !isGroundStatus(groundsRaw))
    fail(
      2,
      `triage-ladder.ts: --grounds must be present, absent or unreadable (got '${groundsRaw}')`,
    );
}

export async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  let severity = "";
  let category = "";
  let tierRaw = "";
  let selfInflictedRaw = "";
  let roundRaw = "";
  let pr = "";
  let key = "";
  let obligatory = false;
  let local = false;
  let configPath = "";
  let findingText = "";
  let groundsRaw = "";

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--severity":
        severity = takeValue(argv, i, a);
        i += 1;
        break;
      case "--category":
        category = takeValue(argv, i, a);
        i += 1;
        break;
      case "--tier":
        tierRaw = takeValue(argv, i, a);
        i += 1;
        break;
      case "--self-inflicted":
        selfInflictedRaw = takeValue(argv, i, a);
        i += 1;
        break;
      case "--round":
        roundRaw = takeValue(argv, i, a);
        i += 1;
        break;
      case "--key":
        key = takeValue(argv, i, a);
        i += 1;
        break;
      case "--pr":
        pr = takeValue(argv, i, a);
        i += 1;
        break;
      case "--config":
        configPath = takeValue(argv, i, a);
        i += 1;
        break;
      case "--finding-text":
        findingText = takeValue(argv, i, a);
        i += 1;
        break;
      case "--grounds":
        groundsRaw = takeValue(argv, i, a);
        i += 1;
        break;
      case "--obligatory":
        obligatory = true;
        break;
      case "--local":
        local = true;
        break;
      default:
        fail(
          2,
          `triage-ladder.ts: unknown argument: ${a}`,
          "usage: triage-ladder.ts --severity <sev> --tier <1-4> --category <cat|unknown>",
          "                       --self-inflicted true|false|unknown",
          "                       [--round N | --pr N [--key KEY]] [--local] [--obligatory]",
          "                       [--config PATH]",
        );
    }
  }

  if (severity === "") {
    fail(
      2,
      "triage-ladder.ts: --severity is required (blocker|high|medium|low|unknown).",
      "Pass `unknown` explicitly when the finding carries no severity token — the ladder",
      "then reads its own fail_open.inert_when_unknown to decide, which is not the same",
      "thing as the flag being forgotten.",
    );
  }
  if (!VALID_SEVERITIES.includes(severity)) {
    fail(
      2,
      `triage-ladder.ts: --severity must be one of ${VALID_SEVERITIES.join("|")} (got '${severity}')`,
      "An out-of-domain value would abstain from every band's min_severity clause",
      "silently — that reads as a real, low-ranked severity rather than the malformed",
      "input it is, and can decline a finding for no reason but a bad argument.",
    );
  }
  if (tierRaw === "") {
    fail(
      2,
      "triage-ladder.ts: --tier is required (1 CI/quality gates, 2 production code, 3 docs, 4 tests).",
      "It is the rubric's own first question and is always knowable; defaulting it would",
      "silently remove the clause that keeps tier-1/2 findings accepted in every band.",
    );
  }
  if (
    !isDigits(tierRaw) ||
    Number(tierRaw) < MIN_TIER ||
    Number(tierRaw) > MAX_TIER
  ) {
    fail(
      2,
      `triage-ladder.ts: --tier must be an integer ${MIN_TIER}-${MAX_TIER} (got '${tierRaw}')`,
    );
  }
  if (selfInflictedRaw === "") {
    fail(
      2,
      "triage-ladder.ts: --self-inflicted is required (true|false|unknown).",
      "Pass `unknown` explicitly when self-inflicted.ts did not measure this finding’s",
      "anchor — an omitted flag must not be indistinguishable from that explicit answer,",
      "which is the one case the self_inflicted clause exists to protect.",
    );
  }
  if (
    selfInflictedRaw !== "true" &&
    selfInflictedRaw !== "false" &&
    selfInflictedRaw !== "unknown"
  ) {
    fail(
      2,
      `triage-ladder.ts: --self-inflicted must be true, false, or unknown (got '${selfInflictedRaw}')`,
    );
  }
  if (roundRaw !== "" && !isSafeDigits(roundRaw)) {
    fail(
      2,
      `triage-ladder.ts: --round must be a whole number, safely representable (got '${roundRaw}')`,
      "An unsafe-integer digit string would parse imprecisely or to Infinity and could",
      "select the wrong band instead of the documented fail-open round-0 behavior.",
    );
  }
  if (pr !== "" && !isDigits(pr)) {
    fail(2, `triage-ladder.ts: --pr must be a number (got '${pr}')`);
  }
  if (roundRaw !== "" && pr !== "") {
    fail(
      2,
      "triage-ladder.ts: --round and --pr are exclusive — --round is the answer, --pr is how to read it.",
    );
  }
  if (category === "") {
    fail(
      2,
      `triage-ladder.ts: --category is required (a config category, or '${CATEGORY_UNKNOWN}').`,
      `Pass '${CATEGORY_UNKNOWN}' explicitly when the finding carries no category tag — an`,
      "omitted flag must not be indistinguishable from that explicit answer. A category can",
      "only ever ADMIT a finding, so silently defaulting it here can wrongly decline one whose",
      "real category should have admitted it.",
    );
  }

  if (key !== "" && (pr === "" || /[\n\r]/.test(key)))
    fail(
      2,
      "triage-ladder.ts: --key requires --pr and a single-line finding key",
    );
  checkGroundsFlags(findingText, groundsRaw);

  if (local) requireLocalContext(pr, key);

  const anomalies: string[] = [];
  let round: number;
  let resolvedPr = pr;
  let lookup: PrLookup | null = null;
  if (roundRaw !== "") {
    round = Number.parseInt(roundRaw, 10);
  } else {
    lookup = await lookupPr(pr);
    resolvedPr = lookup.kind === "found" ? lookup.pr : "";
    const [read, why] = await readRound(resolvedPr);
    round = read;
    if (why !== "") {
      anomalies.push(why);
    }
  }

  const input: LadderInput = {
    round,
    severity,
    category,
    tier: Number.parseInt(tierRaw, 10),
    selfInflicted:
      selfInflictedRaw === "unknown" ? null : selfInflictedRaw === "true",
  };

  const loaded = await loadConfigForRun(configPath, lookup, resolvedPr, local);
  // A typo'd --category (`securty`) is not the documented `unknown` token,
  // but resolveStance cannot tell them apart: an unrecognised category only
  // abstains from the categories clause, exactly like `unknown` does, which
  // lets a fat-fingered argument reach a real decline instead of being
  // caught as the malformed input it is. The vocabulary is dynamic — this
  // config's own `categories:` list — unlike severity/tier's static domain,
  // so this can only be checked once the config has loaded; skip it when the
  // config itself is unusable, since the ladder is already inert for that
  // reason and there is no vocabulary to validate against.
  if (
    loaded.config !== null &&
    category !== CATEGORY_UNKNOWN &&
    !loaded.config.categories.includes(category)
  ) {
    fail(
      2,
      `triage-ladder.ts: --category must be '${CATEGORY_UNKNOWN}' or one of the config's categories (got '${category}')`,
      `known categories: ${loaded.config.categories.join(", ")}`,
      "An out-of-domain value would abstain from the categories clause silently — indistinguishable",
      "from a real but non-matching category, and can decline a finding for no reason but a typo.",
    );
  }
  const verdict = resolveStance(loaded, input, obligatory);
  verdict.anomalies = [...anomalies, ...verdict.anomalies];
  for (const line of verdict.anomalies) console.error(`triage-ladder: ${line}`);
  if (key !== "") {
    const recordedGrounds = ladderGrounds(
      input,
      loaded,
      obligatory,
      findingText,
      groundsRaw,
    );
    const saved = await run(
      skillArgv("drive-pr", "drive-state", ["record-ladder", pr]),
      {
        stdin: JSON.stringify({
          key,
          stance: verdict.stance,
          round: verdict.round,
          severity,
          ...recordedGrounds,
        }),
        timeoutSec: 60,
      },
    );
    if (saved.code !== 0)
      fail(
        saved.code || 1,
        "triage-ladder: could not record verdict",
        saved.stderr,
      );
  }
  console.log(formatJson(verdict));
  return 0;
}

if (import.meta.main) runMain("triage-ladder", main);

/** The most finding text read; a longer file is truncated and so unreadable. */
const FINDING_TEXT_MAX_BYTES = 256 * 1024;

/**
 * A finding-text file's content, or `null` when it is no regular file, is
 * longer than the bound or cannot be read. It is opened without blocking, so
 * a named pipe with no writer is refused instead of waited on.
 */
function readFindingText(path: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > FINDING_TEXT_MAX_BYTES) return null;
    const buffer = Buffer.alloc(FINDING_TEXT_MAX_BYTES + 1);
    let length = 0;
    for (;;) {
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      if (n === 0) break;
      length += n;
      if (length > FINDING_TEXT_MAX_BYTES) return null;
    }
    return buffer.subarray(0, length).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Store the pass's aggregate judgment or the automatic reading, with a
 * comparison made under the same inputs and policy as the real verdict. */
function ladderGrounds(
  input: LadderInput,
  loaded: LoadResult,
  obligatory: boolean,
  findingText: string,
  groundsRaw: string,
): Pick<RecordedLadderVerdict, "grounds" | "passGrounds" | "loweredStance"> {
  if (!isSevereSeverity(input.severity)) return {};
  const reading = isGroundStatus(groundsRaw)
    ? { passGrounds: groundsRaw }
    : {
        grounds:
          findingText === ""
            ? unreadableGrounds()
            : readFindingGrounds(readFindingText(findingText)),
      };
  if (
    (reading.passGrounds ?? reading.grounds?.status) !== "absent" ||
    loaded.config === null ||
    input.round === 0
  )
    return reading;
  const lowered = { ...input, severity: lowerSeverity(input.severity) };
  return {
    ...reading,
    loweredStance: resolveStance(loaded, lowered, obligatory).stance,
  };
}

export { interpretRoundResult, ladderGrounds };
