/**
 * The review capacity study's command: reads outcome log text copies (or
 * builds a demonstration), runs the study and prints it. It writes nothing,
 * calls nothing outside this machine and changes no dispatch decision.
 *
 * Exit 0 with the report; exit 2 for a usage error, a file that cannot be
 * read, or files that hold no row of the log.
 */
import { readFileSync } from "node:fs";
import { cli, strictOptions } from "../../lib/cli.ts";
import { ExitError, USAGE_EXIT } from "../../plugin/shared/cli.ts";
import { currentMs, isoFromMs, parseMs } from "../../plugin/shared/time.ts";
import { analyse, type Scope, type StudyOptions } from "./analyse.ts";
import type { Interval } from "./episodes.ts";
import { DAY_MS } from "./measures.ts";
import { type ReportSource, report } from "./report.ts";
import {
  type ForgeFact,
  readForgeFacts,
  readRows,
  type TimedRow,
} from "./rows.ts";
import { type Rule, ruleProblem } from "./rule.ts";
import { isScenarioName, SCENARIOS, scenario } from "./scenarios.ts";

const USAGE = `usage: bun tools/review-capacity/study.ts (--log <file>... | --scenario ${SCENARIOS.join("|")}) [options]
  --log <file>             an outcome log text copy (log-<yyyy-mm>.jsonl, or the
                           output of jig dispatch log --jsonl from main's release); repeat it, or list
                           more files after it
  --forge <file>           forge facts, one JSON object per line:
                           {"repo": "owner/name", "number": 12, "mergedAt": …, "closedAt": …}
  --scenario <name>        a demonstration on synthetic rows instead of a log
  --from <instant>         the window's start (default: 14 days before its end)
  --to <instant>           the window's end (default: just after the last row)
  --baseline <instant>     the start of a baseline window as long as the window
  --repo <owner/name>      study only this repository; repeat for several
  --pool                   judge every repository against one shared queue
  --scope <scope>          review (default: needs and ready pull requests),
                           needs, or ready
  --hold-depth <n>         hold at this many waiting (default 4)
  --hold-age <hours>       and the oldest waiting this long (default 24)
  --resume-depth <n>       resume at this many or fewer (default 2)
  --sweep-depths <list>    hold depths the sensitivity table tries (default 2,4,8,16)
  --sweep-ages <list>      hold ages in hours it tries (default 0,24)
  --release <from>/<to>    a stretch in which a person released the hold (a held
                           pickup starts when it begins); repeat
  --gap <minutes>          the longest silence between the tick's rows that is
                           still observed (default 60)
  --reopen <minutes>       a need reopened within this is the same wait (default 30)
  --coverage-floor <share> below this share observed (0 to 1), the comparison
                           is withheld (default 0.9)
  --unseen-wait <hours>    assume a merge no row showed ready waited at most
                           this long (default: no limit)
  --json                   print the study as JSON`;

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

const CONFIG = {
  allowPositionals: true,
  options: {
    log: { type: "string", multiple: true },
    forge: { type: "string" },
    scenario: { type: "string" },
    from: { type: "string" },
    to: { type: "string" },
    baseline: { type: "string" },
    repo: { type: "string", multiple: true },
    pool: { type: "boolean" },
    scope: { type: "string" },
    "hold-depth": { type: "string" },
    "hold-age": { type: "string" },
    "resume-depth": { type: "string" },
    "sweep-depths": { type: "string" },
    "sweep-ages": { type: "string" },
    release: { type: "string", multiple: true },
    gap: { type: "string" },
    reopen: { type: "string" },
    "coverage-floor": { type: "string" },
    "unseen-wait": { type: "string" },
    json: { type: "boolean" },
  },
} as const;

type Values = ReturnType<typeof strictOptions<typeof CONFIG>>["values"];

function usage(message: string): never {
  throw new ExitError(USAGE_EXIT, `${message}\n${USAGE}`);
}

function instant(name: string, text: string | undefined): number | null {
  if (text === undefined) return null;
  const ms = parseMs(text);
  return Number.isFinite(ms)
    ? ms
    : usage(`--${name} is not an instant: ${text}`);
}

/** The forms an amount may take: a whole number, or any number with an optional fraction, never below 0. */
const AMOUNTS = {
  whole: { pattern: /^\d+$/, words: "a whole number" },
  any: { pattern: /^\d+(\.\d+)?$/, words: "a number" },
} as const;

function amount(
  name: string,
  text: string | undefined,
  fallback: number,
  whole = false,
): number {
  if (text === undefined) return fallback;
  const form = AMOUNTS[whole ? "whole" : "any"];
  if (form.pattern.test(text)) return Number(text);
  return usage(`--${name} must be ${form.words} of at least 0: ${text}`);
}

function list(
  name: string,
  text: string | undefined,
  fallback: number[],
  whole: boolean,
): number[] {
  if (text === undefined) return fallback;
  return text.split(",").map((part) => amount(name, part, 0, whole));
}

function release(text: string): Interval {
  const [from, to, extra] = text.split("/");
  if (extra !== undefined) usage(`--release takes <from>/<to>: ${text}`);
  const fromMs =
    instant("release", from) ?? usage(`--release takes <from>/<to>: ${text}`);
  const toMs =
    instant("release", to) ?? usage(`--release takes <from>/<to>: ${text}`);
  return toMs > fromMs
    ? { fromMs, toMs }
    : usage(`--release must end after it starts: ${text}`);
}

function scopeOf(text: string | undefined): Scope {
  if (text === undefined) return "review";
  if (text === "review" || text === "needs" || text === "ready") return text;
  return usage(`--scope is review, needs or ready: ${text}`);
}

function checked(rule: Rule): Rule {
  const problem = ruleProblem(rule);
  return problem === null ? rule : usage(problem);
}

function rules(values: Values): { rule: Rule; sweep: Rule[] } {
  const rule = checked({
    holdDepth: amount("hold-depth", values["hold-depth"], 4, true),
    holdAgeMs: amount("hold-age", values["hold-age"], 24) * HOUR_MS,
    resumeDepth: amount("resume-depth", values["resume-depth"], 2, true),
  });
  const depths = list(
    "sweep-depths",
    values["sweep-depths"],
    [2, 4, 8, 16],
    true,
  );
  const ages = list("sweep-ages", values["sweep-ages"], [0, 24], false);
  const sweep = depths.flatMap((holdDepth) =>
    ages.map((age) =>
      checked({
        holdDepth,
        holdAgeMs: age * HOUR_MS,
        resumeDepth: Math.floor(holdDepth / 2),
      }),
    ),
  );
  return { rule, sweep };
}

interface Loaded {
  rows: TimedRow[];
  facts: ForgeFact[];
  source: ReportSource;
  window: Interval | null;
  releases: Interval[];
}

function fromScenario(name: string): Loaded {
  if (!isScenarioName(name))
    usage(`--scenario is one of ${SCENARIOS.join(", ")}: ${name}`);
  const built = scenario(name);
  const read = readRows([built.text]);
  return {
    rows: read.rows,
    facts: [],
    source: {
      kind: "demonstration",
      label: `scenario "${name}", ${built.description}`,
      rows: read.rows.length,
      unreadable: read.unreadable,
      repeated: read.repeated,
      facts: 0,
      factsUnreadable: 0,
    },
    window: built.window,
    releases: built.releases,
  };
}

function fromFiles(files: string[], forge: string | undefined): Loaded {
  if (files.length === 0) usage("give --log <file> or --scenario <name>");
  const read = readRows(files.map((file) => readFileSync(file, "utf8")));
  if (read.rows.length === 0)
    usage(`no row of the outcome log in ${files.join(", ")}`);
  const facts =
    forge === undefined
      ? { facts: [], unreadable: 0 }
      : readForgeFacts(readFileSync(forge, "utf8"));
  return {
    rows: read.rows,
    facts: facts.facts,
    source: {
      kind: "observation",
      label: `${files.length} file${files.length === 1 ? "" : "s"}${forge === undefined ? "" : ", forge facts"}`,
      rows: read.rows.length,
      unreadable: read.unreadable,
      repeated: read.repeated,
      facts: facts.facts.length,
      factsUnreadable: facts.unreadable,
    },
    window: null,
    releases: [],
  };
}

function load(values: Values, positionals: string[]): Loaded {
  const files = [...(values.log ?? []), ...positionals];
  if (values.scenario === undefined) return fromFiles(files, values.forge);
  if (files.length > 0 || values.forge !== undefined)
    usage("--scenario reads no log and no forge facts");
  return fromScenario(values.scenario);
}

const FORTNIGHT_MS = 14 * DAY_MS;

/** The window a run reads unless told otherwise: a scenario's own, else the fortnight up to the last row. */
function fallbackWindow(loaded: Loaded): Interval {
  const lastMs = (loaded.rows.at(-1) as TimedRow).ms;
  // The window is half-open, so it ends just after the last row to keep that row inside it.
  const toMs = lastMs + 1;
  return loaded.window ?? { fromMs: toMs - FORTNIGHT_MS, toMs };
}

/** `--from` and `--to` where given; a `--to` alone moves the fortnight with it. */
function windowOf(values: Values, loaded: Loaded): Interval {
  const fallback = fallbackWindow(loaded);
  const toMs = instant("to", values.to) ?? fallback.toMs;
  const start = values.to === undefined ? fallback.fromMs : toMs - FORTNIGHT_MS;
  const fromMs = instant("from", values.from) ?? start;
  if (toMs > fromMs) return { fromMs, toMs };
  return usage("the window must end after it starts");
}

function studyOptions(values: Values, loaded: Loaded): StudyOptions {
  const unseen = values["unseen-wait"];
  return {
    window: windowOf(values, loaded),
    baselineFromMs: instant("baseline", values.baseline),
    repos: values.repo ?? null,
    pool: values.pool === true,
    scope: scopeOf(values.scope),
    ...rules(values),
    gapMs: amount("gap", values.gap, 60) * MINUTE_MS,
    reopenMs: amount("reopen", values.reopen, 30) * MINUTE_MS,
    coverageFloor: Math.min(
      1,
      amount("coverage-floor", values["coverage-floor"], 0.9),
    ),
    unseenWaitMs:
      unseen === undefined ? null : amount("unseen-wait", unseen, 0) * HOUR_MS,
    releases: [...loaded.releases, ...(values.release ?? []).map(release)],
  };
}

function main(): number {
  const startedMs = currentMs();
  const { values, positionals } = strictOptions(CONFIG, USAGE);
  const loaded = load(values, positionals);
  const options = studyOptions(values, loaded);
  const study = analyse({ rows: loaded.rows, facts: loaded.facts }, options);
  const elapsedMs = currentMs() - startedMs;
  if (values.json === true) {
    const window = {
      from: isoFromMs(options.window.fromMs),
      to: isoFromMs(options.window.toMs),
    };
    console.log(
      JSON.stringify(
        { source: loaded.source, window, options, study, elapsedMs },
        null,
        2,
      ),
    );
  } else console.log(report(study, options, loaded.source, elapsedMs));
  return 0;
}

if (import.meta.main) cli(main);
