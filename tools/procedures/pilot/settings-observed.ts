/**
 * What is asked of a setting's code, and what is made of the answer.
 *
 * The answer went through code of the past revision, which can print
 * anything, so each part of it is held to its form before a word of it
 * becomes evidence. The facts keep two things apart. `effective` is what the
 * reader passes on, narrowed to the fields that changed between the runs, so
 * a setting whose value goes nowhere passes on nothing. `behavior` is what a
 * consumer did with it, or `null` where none was asked: that a value was read
 * does not show that it does anything.
 */
import { byCodeUnit } from "../../../plugin/dispatch/lib/progress-review-digest.ts";
import { isRecord } from "../../../lib/record.ts";
import { attempt } from "../../../plugin/shared/outcome.ts";
import { beyondJson, canonicalJson } from "../canonical.ts";
import type { CheckOutput } from "../contract.ts";
import type { DocumentedDefault } from "./settings-entry.ts";
import type { MappedSetting } from "./settings-map.ts";
import type { ProbeRun } from "./settings-probe.ts";

/** One run: what the machine file holds in it. */
export interface Asked {
  given: "no section" | "omitted" | "supplied" | "documented default";
  value?: unknown;
  /** The setting's section; `null` for a file without it. */
  section: Record<string, unknown> | null;
}

/** One setting and its runs. */
export interface Work {
  setting: MappedSetting;
  asked: readonly Asked[];
}

/** What to make of the work's runs, in their order: each one asked for, and the omission once more. The last shows whether the code gives the same twice. */
export const sectionsOf = ({ asked }: Work): Asked["section"][] => [
  ...asked.map(({ section }) => section),
  ...asked
    .filter(({ given }) => given === "omitted")
    .map(({ section }) => section),
];

/** A setting's facts, or why it has none. */
export type Observed = { facts: object } | { problem: string };

const same = (a: unknown, b: unknown): boolean =>
  canonicalJson(a) === canonicalJson(b);

/**
 * The runs of a setting: left out, supplied with each fixed value, and
 * supplied with the default its entry states. The last one lets the code
 * itself say what the documented text amounts to, so nobody has to know that
 * `6h` is so many milliseconds to compare it with what omission gives.
 */
export function runsFor(
  setting: MappedSetting,
  stated: DocumentedDefault,
): Work {
  const { key, beside, supplied } = setting;
  const documented = stated.kind === "literal" ? [stated.value] : [];
  const others = supplied.filter(
    (value) => !documented.some((one) => same(one, value)),
  );
  const given = (name: Asked["given"], values: readonly unknown[]): Asked[] =>
    values.map((value) => ({
      given: name,
      value,
      section: { ...beside, [key]: value },
    }));
  const alone = Object.keys(beside).length === 0;
  return {
    setting,
    asked: [
      ...(alone ? [{ given: "no section", section: null } as const] : []),
      { given: "omitted", section: { ...beside } },
      ...given("supplied", others),
      ...given("documented default", documented),
    ],
  };
}

/**
 * The most characters of a text the answer holds: a line of the probe's, which
 * has a bound of its own, and the words it puts before one. A longer text is
 * refused and none is cut here, since the snapshot clears it only later.
 */
const MOST_WORDS = 2_000;

const isWords = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= MOST_WORDS &&
  /\S/.test(value) &&
  !/\p{Cc}/u.test(value);

/** One run as the probe printed it, or `null` when it is not of that form. */
function runIn(value: unknown, probed: boolean): ProbeRun | null {
  if (!isRecord(value)) return null;
  const { accepted, refusal, effective, behavior } = value;
  if (accepted === false)
    return isWords(refusal)
      ? { accepted, refusal, effective: null, behavior: null }
      : null;
  const observed = probed ? isWords(behavior) : behavior === null;
  if (accepted !== true || !observed || beyondJson(effective)) return null;
  const did = typeof behavior === "string" ? behavior : null;
  return { accepted, refusal: null, effective, behavior: did };
}

/** The value of every field in `value`, by its path. A list is one value, and so is a field with nothing in it. */
function fieldsOf(value: unknown, path = ""): [string, unknown][] {
  const empty = isRecord(value) && Object.keys(value).length === 0;
  if (!isRecord(value) || (empty && path !== ""))
    return [[path === "" ? "value" : path, value]];
  return Object.entries(value).flatMap(([key, item]) =>
    fieldsOf(item, path === "" ? key : `${path}.${key}`),
  );
}

type Fields = ReadonlyMap<string, unknown>;

/** The fields that are not the same in every accepted run, in the order of their names. */
function changing(accepted: readonly Fields[]): string[] {
  const all = new Set(accepted.flatMap((fields) => [...fields.keys()]));
  const texts = (path: string) =>
    new Set(
      accepted.map((fields) =>
        fields.has(path) ? canonicalJson(fields.get(path)) : "",
      ),
    );
  return [...all].filter((path) => texts(path).size > 1).sort(byCodeUnit);
}

/** The most that the runs of a setting may differ in, so a case stays small enough to judge. */
const MOST_CHANGING = 8;
const MOST_FIELD = 200;

/** Why the runs show nothing of the setting; `null` when they do. */
function unshown(
  { asked }: Work,
  runs: readonly ProbeRun[],
  accepted: readonly Fields[],
  passesOn: readonly string[],
): string | null {
  const supplied = runs.filter((_, at) => asked[at]?.value !== undefined);
  const refused = supplied.find((run) => !run.accepted);
  if (refused !== undefined && !supplied.some((run) => run.accepted))
    return `every value supplied is refused: ${refused.refusal}`;
  const values = accepted.flatMap((fields) =>
    passesOn.map((path) => JSON.stringify(fields.get(path)) ?? ""),
  );
  return passesOn.length > MOST_CHANGING ||
    values.some((text) => text.length > MOST_FIELD)
    ? "its reader passes on more than the evidence has room for"
    : null;
}

/** The facts of a setting whose runs all have their form. */
function factsOf(work: Work, runs: readonly ProbeRun[]): Observed {
  const { name, read, consumer, beside } = work.setting;
  const fields = runs.map((run) => new Map(fieldsOf(run.effective)));
  const accepted = fields.filter((_, at) => runs[at]?.accepted);
  const passesOn = changing(accepted);
  const problem = unshown(work, runs, accepted, passesOn);
  if (problem !== null) return { problem };
  const narrowed = (at: number) =>
    Object.fromEntries(
      passesOn.flatMap((path) =>
        fields[at]?.has(path) ? [[path, fields[at].get(path)]] : [],
      ),
    );
  return {
    facts: {
      setting: name,
      reader: `${read.file} ${read.name}`,
      consumer:
        consumer === null ? "not probed" : `${consumer.file} ${consumer.name}`,
      beside,
      passes_on: passesOn,
      runs: runs.map(({ accepted: taken, refusal, behavior }, at) => {
        const { section: _section, ...given } = work.asked[at] as Asked;
        return {
          ...given,
          accepted: taken,
          ...(refusal === null ? {} : { refusal }),
          effective: taken ? narrowed(at) : null,
          behavior,
        };
      }),
    },
  };
}

/** A line that names an error, else the first one with anything on it. */
const TELLING = /^.*\berror\b.*$/im;

/**
 * `reason`, with one line of what the run wrote to standard error. The line
 * is raw and whole: the snapshot clears a gap of what may not leave and cuts
 * it short, in that order.
 */
export function withWritten(reason: string, stderr: string): string {
  const line = TELLING.exec(stderr)?.[0] ?? stderr.trim().split("\n")[0] ?? "";
  return line.trim() === "" ? reason : `${reason}; it wrote: ${line.trim()}`;
}

const MALFORMED = "the probe's answer is not of its form";

/** What the probe's answer says of one setting. `malformed` is the problem of one without its form. */
function observedIn(
  result: unknown,
  work: Work,
  malformed: { problem: string },
): Observed {
  const { setting } = work;
  if (!isRecord(result) || result.name !== setting.name) return malformed;
  if (isWords(result.problem)) return { problem: result.problem };
  const listed = Array.isArray(result.runs) ? result.runs : [];
  const runs = listed
    .map((run: unknown) => runIn(run, setting.consumer !== null))
    .filter((run) => run !== null);
  const expected = sectionsOf(work).length;
  if (runs.length !== expected || listed.length !== expected) return malformed;
  const made = runs.slice(0, work.asked.length);
  const omitted = made.filter((_, at) => work.asked[at]?.given === "omitted");
  return same(omitted, runs.slice(work.asked.length))
    ? factsOf(work, made)
    : { problem: "two runs with the setting left out differ" };
}

/** What the probe printed of each setting it was asked about, in that order. */
export function readAnswer(
  { stdout, stderr }: Pick<CheckOutput, "stdout" | "stderr">,
  works: readonly Work[],
): Observed[] {
  const parsed = attempt("not-json", "the answer", (): unknown =>
    JSON.parse(stdout),
  );
  if (!parsed.ok) {
    const problem = withWritten("the probe's answer is not JSON", stderr);
    return works.map(() => ({ problem }));
  }
  const malformed = { problem: withWritten(MALFORMED, stderr) };
  const answer = isRecord(parsed.value) ? parsed.value : {};
  const results: unknown[] =
    answer.version === 1 && Array.isArray(answer.settings)
      ? answer.settings
      : [];
  return works.map((work, at) => observedIn(results[at], work, malformed));
}
