/**
 * This repository's own check on documented settings: does the configuration
 * reference state the default the code has, and does it say so when the code
 * reads a setting and ignores it?
 *
 * It compares two pieces of evidence taken at one revision, what the
 * reference's entry states and what the code did with the setting left out
 * and supplied, and guesses nothing. Wording that settles nothing is a
 * question for a person. Evidence that is missing, or of another form than
 * this check knows, makes the whole answer incomplete, never an empty list.
 * That a setting is read does not show that it does anything, so without a
 * consumer's behaviour no finding says that it does.
 *
 * It reads its request on standard input and prints one version 1 response.
 */
import { readFileSync } from "node:fs";

type Fields = Record<string, unknown>;

/** What the reference's entry of one setting states. */
interface Entry {
  setting: string;
  file: string;
  default: Fields;
  ignored: "stated" | "not-stated" | "unclear";
}

/** One run of the code: what it was given, what it passed on and what came of that. */
interface Run {
  given: string;
  value: unknown;
  refusal: string | null;
  effective: Fields;
  behavior: string | null;
}

/** What the code did with one setting. */
interface Observation {
  setting: string;
  reader: string;
  /** Who uses what the reader passes on; `null` when nobody was asked. */
  consumer: string | null;
  /** The fields that changed with the setting. */
  passesOn: string[];
  runs: Run[];
}

interface Finding {
  kind: "default" | "ignored-option" | "question";
  cause: string;
  claim: string;
  recommendation: string;
}

const REFERENCE = "configuration_reference";
const BEHAVIOR = "setting_behavior";
const OMISSIONS = ["no section", "omitted"];
const DOCUMENTED = "documented default";
const GIVEN = new Set([...OMISSIONS, "supplied", DOCUMENTED]);
const NOT_PROBED = "not probed";
const MOST_SHOWN = 200;

/** Thrown for evidence that cannot be compared. The answer is then incomplete. */
class Incomplete extends Error {}
const incomplete = (why: string): never => {
  throw new Incomplete(why);
};

const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const fields = (value: unknown, what: string): Fields =>
  isFields(value) ? value : incomplete(`${what} is no object`);

const text = (value: unknown, what: string): string =>
  typeof value === "string" && value !== ""
    ? value
    : incomplete(`${what} is no text`);

function list<T>(
  value: unknown,
  what: string,
  read: (item: unknown, what: string) => T,
): T[] {
  if (!Array.isArray(value)) return incomplete(`${what} is no list`);
  return value.map((item, at) => read(item, `${what}[${at}]`));
}

function entryOf(value: unknown, what: string): Entry {
  const entry = fields(value, what);
  const { ignored } = entry;
  if (ignored !== "stated" && ignored !== "not-stated" && ignored !== "unclear")
    return incomplete(`${what} does not say whether the setting is ignored`);
  return {
    setting: text(entry.setting, `${what}.setting`),
    file: text(entry.file, `${what}.file`),
    default: fields(entry.default, `${what}.default`),
    ignored,
  };
}

const textOrNull = (value: unknown, what: string): string | null =>
  value === null ? null : text(value, what);

function runOf(value: unknown, what: string): Run {
  const run = fields(value, what);
  const given = text(run.given, `${what}.given`);
  if (!GIVEN.has(given)) return incomplete(`${what} is a run of no known kind`);
  const tried = { given, value: run.value };
  if (run.accepted === false) {
    const refusal = text(run.refusal, `${what}.refusal`);
    return { ...tried, refusal, effective: {}, behavior: null };
  }
  if (run.accepted !== true)
    return incomplete(`${what} says neither accepted nor refused`);
  return {
    ...tried,
    refusal: null,
    effective: fields(run.effective, `${what}.effective`),
    behavior: textOrNull(run.behavior, `${what}.behavior`),
  };
}

const wasAccepted = (run: Run): boolean => run.refusal === null;

function observationOf(value: unknown, what: string): Observation {
  const observed = fields(value, what);
  const consumer = text(observed.consumer, `${what}.consumer`);
  const probed = consumer !== NOT_PROBED;
  const runs = list(observed.runs, `${what}.runs`, runOf);
  for (const run of runs.filter(wasAccepted))
    if (probed !== (run.behavior !== null))
      incomplete(`${what} has a consumer or its behaviour, and not both`);
  return {
    setting: text(observed.setting, `${what}.setting`),
    reader: text(observed.reader, `${what}.reader`),
    consumer: probed ? consumer : null,
    passesOn: list(observed.passes_on, `${what}.passes_on`, text),
    runs,
  };
}

/** A value as a sentence shows it, cut short. */
function shown(value: unknown): string {
  const written = JSON.stringify(value) ?? "nothing";
  return written.length > MOST_SHOWN
    ? `${written.slice(0, MOST_SHOWN)} (cut)`
    : written;
}

/** What the reader made of a run, in words that follow its name. */
function outcome({ refusal, effective }: Run): string {
  if (refusal !== null) return `refuses the file (${refusal})`;
  const passed = Object.entries(effective).map(
    ([field, value]) => `${field} = ${shown(value)}`,
  );
  return `passes on ${passed.join(" and ") || "nothing for it"}`;
}

/** The same for a run with the setting left out, with what its consumer then did. */
function omission(run: Run, { consumer }: Observation): string {
  const without =
    run.given === "no section" ? "its whole section" : "the setting";
  const then =
    run.behavior === null ? "" : `, and ${consumer} does this: ${run.behavior}`;
  return `With ${without} left out it ${outcome(run)}${then}.`;
}

/** Whether two values are the same. The host writes the fields of both in one order. */
const same = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/** Whether the code made the same of two runs. */
const sameOutcome = (a: Run, b: Run): boolean =>
  a.refusal === b.refusal && same(a.effective, b.effective);

/** The runs with the setting left out. */
function omissionsOf({ setting, runs }: Observation): Run[] {
  const found = runs.filter(({ given }) => OMISSIONS.includes(given));
  return found.length > 0 ? found : incomplete(`${setting} was never left out`);
}

/** What leaving the setting out came to first, as a sentence. */
const firstOmission = (observed: Observation): string =>
  omissionsOf(observed)
    .slice(0, 1)
    .map((run) => omission(run, observed))
    .join("");

const START =
  "Start from the reference: correct its default if the code is as intended, or the code if the reference is.";

/** The run with the value the entry states as the default. */
function documentedRun(entry: Entry, { setting, runs }: Observation): Run {
  const run = runs.find(({ given }) => given === DOCUMENTED);
  return run !== undefined && same(run.value, entry.default.value)
    ? run
    : incomplete(`the documented default of ${setting} was not run`);
}

/** What to ask about a default that the code does not take as a value. */
function refusedFinding(entry: Entry, observed: Observation): Finding {
  const { setting, file } = entry;
  const stated = shown(entry.default.value);
  const { refusal } = documentedRun(entry, observed);
  return {
    kind: "question",
    cause: "refused-default",
    claim: `${file} gives ${stated} as the default of ${setting}, and ${observed.reader} refuses that value (${refusal}). ${firstOmission(observed)}`,
    recommendation: `Is ${stated} meant as a value that a file can hold? If so, which value does leaving ${setting} out amount to?`,
  };
}

/** What is wrong with a default the entry states as a value. */
function literalFinding(entry: Entry, observed: Observation): Finding | null {
  const { setting, file } = entry;
  const documented = documentedRun(entry, observed);
  if (!wasAccepted(documented)) return refusedFinding(entry, observed);
  const other = omissionsOf(observed).find(
    (run) => !sameOutcome(run, documented),
  );
  return other === undefined
    ? null
    : {
        kind: "default",
        cause: "stale-default",
        claim: `${file} gives ${shown(entry.default.value)} as the default of ${setting}. With that value ${observed.reader} ${outcome(documented)}. ${omission(other, observed)}`,
        recommendation: START,
      };
}

/** What is wrong with an entry that says the setting has no default. */
function noneFinding(entry: Entry, observed: Observation): Finding | null {
  const { setting, file } = entry;
  const other = omissionsOf(observed).find((run) =>
    Object.values(run.effective).some((value) => value !== null),
  );
  return other === undefined
    ? null
    : {
        kind: "default",
        cause: "stale-default",
        claim: `${file} says that ${setting} has no default. ${omission(other, observed)}`,
        recommendation: START,
      };
}

function ambiguousFinding(entry: Entry, observed: Observation): Finding {
  const { setting, file } = entry;
  const why = text(entry.default.why, "the reason a default is ambiguous");
  return {
    kind: "question",
    cause: "ambiguous-default",
    claim: `The entry of ${setting} in ${file} does not settle its default: ${why}. ${firstOmission(observed)}`,
    recommendation: `What should the entry of ${setting} give as its default? Once that is settled, begin the entry with that one value.`,
  };
}

/** What is examined for each kind of default an entry can state. */
const EXAMINED = new Map<
  unknown,
  (entry: Entry, observed: Observation) => Finding | null
>([
  ["literal", literalFinding],
  ["none", noneFinding],
  ["ambiguous", ambiguousFinding],
  [
    "missing",
    ({ file, setting }) => incomplete(`${file} has no entry for ${setting}`),
  ],
]);

/** What the entry's default and the runs without the setting disagree on. */
function defaultFinding(entry: Entry, observed: Observation): Finding | null {
  const examined = EXAMINED.get(entry.default.kind);
  return examined === undefined
    ? incomplete(`the default of ${entry.setting} is of no known kind`)
    : examined(entry, observed);
}

/** The accepted runs that supply the setting. One alone shows nothing, since its value could be the default. */
function suppliedOf({ setting, runs }: Observation): Run[] {
  const supplied = runs.filter(
    (run) => wasAccepted(run) && run.value !== undefined,
  );
  return supplied.length > 1
    ? supplied
    : incomplete(`too few values of ${setting} were accepted`);
}

/** What the consumer did in the accepted runs, each thing once. */
const behaviorsOf = ({ runs }: Observation) => [
  ...new Set(runs.filter(wasAccepted).map(({ behavior }) => behavior)),
];

/**
 * Whether nothing came of the setting in any run. A value that is passed on,
 * with nobody asked what it does, is no sign of that.
 */
function hadNoEffect(observed: Observation): boolean {
  if (observed.consumer === null && observed.passesOn.length > 0) return false;
  if (behaviorsOf(observed).length > 1) return false;
  return suppliedOf(observed).length > 1;
}

/** The values of a setting that the code accepted, as a sentence lists them. */
const acceptedValues = (observed: Observation): string =>
  suppliedOf(observed)
    .map(({ value }) => shown(value))
    .join(" and ");

/** What to ask about a value that goes on to a consumer which did the same each time. Another may use it, so this is no proof that it is ignored. */
function unseenFinding({ file }: Entry, observed: Observation): Finding {
  const { setting, reader, consumer, passesOn } = observed;
  return {
    kind: "question",
    cause: "no-effect-seen",
    claim: `${reader} accepts ${acceptedValues(observed)} for ${setting} and passes it on as ${passesOn.join(", ")}, and ${consumer} did the same each time. ${file} does not plainly say that it is ignored.`,
    recommendation: `Does ${setting} have an effect anywhere else? If not, the entry should say that it is ignored.`,
  };
}

/** What the entry should say of a setting that the code reads and drops. */
function droppedFinding(entry: Entry, observed: Observation): Finding {
  const { setting, file } = entry;
  const dropped = `${observed.reader} accepts ${acceptedValues(observed)} for ${setting} and passes on the same settings as without it.`;
  return entry.ignored === "unclear"
    ? {
        kind: "question",
        cause: "unclear-ignored-option",
        claim: `${dropped} The entry in ${file} speaks of ignoring something, and not clearly of this setting.`,
        recommendation: `Does the entry mean that ${setting} itself is ignored? If so, it could say that in one clause.`,
      }
    : {
        kind: "ignored-option",
        cause: "undocumented-ignored-option",
        claim: `${dropped} ${file} does not say that it is ignored.`,
        recommendation: `Say in the entry that ${setting} is accepted and ignored, or give it the effect the entry describes.`,
      };
}

/** What is wrong when the entry says a setting is ignored and its value goes on. */
function effectiveFinding(
  { setting, file }: Entry,
  observed: Observation,
): Finding {
  const { reader, consumer, passesOn } = observed;
  const passed = `${file} says that ${setting} is ignored. ${reader} passes it on as ${passesOn.join(", ")}`;
  return consumer === null
    ? {
        kind: "question",
        cause: "passed-on-option-described-as-ignored",
        claim: `${passed}. Nothing here shows whether it has an effect.`,
        recommendation: `Does anything use ${setting}? If not, the reader could stop passing it on. If so, the entry should say what it does.`,
      }
    : {
        kind: "ignored-option",
        cause: "effective-option-described-as-ignored",
        claim: `${passed}, and ${consumer} then differs: ${behaviorsOf(observed).join(" / ")}.`,
        recommendation: `Describe in the entry what ${setting} does, or stop reading it.`,
      };
}

/** What is wrong when the entry does not plainly say that a setting without a seen effect is ignored. */
const unsaidFinding = (entry: Entry, observed: Observation): Finding =>
  observed.passesOn.length === 0
    ? droppedFinding(entry, observed)
    : unseenFinding(entry, observed);

/** What the entry says of being ignored, against what the runs show. */
function effectFinding(entry: Entry, observed: Observation): Finding | null {
  const ignored = hadNoEffect(observed);
  if (entry.ignored === "stated")
    return ignored ? null : effectiveFinding(entry, observed);
  return ignored ? unsaidFinding(entry, observed) : null;
}

/** One piece of evidence, as its file holds it. */
function evidence<T>(
  request: Fields,
  name: string,
  read: (item: unknown, what: string) => T,
): T[] {
  const paths = fields(request.evidence, "the request's evidence");
  const path = text(paths[name], `the path of ${name}`);
  let facts: unknown;
  try {
    facts = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return incomplete(`${name} is no JSON file`);
  }
  return list(fields(facts, name).settings, `${name}.settings`, read);
}

/** Every finding on the case's settings, in their order. */
function examine(request: Fields): object[] {
  const entries = evidence(request, REFERENCE, entryOf);
  const observations = evidence(request, BEHAVIOR, observationOf);
  if (entries.length === 0) incomplete("the evidence is about no setting");
  if (entries.length !== observations.length)
    incomplete("the two pieces of evidence are about different settings");
  const found = entries.flatMap((entry, at) => {
    const observed = observations[at];
    if (observed?.setting !== entry.setting)
      return incomplete(`${entry.setting} was not observed`);
    return [defaultFinding(entry, observed), effectFinding(entry, observed)]
      .filter((finding) => finding !== null)
      .map((finding) => ({ scope: entry.setting, ...finding }));
  });
  return found.map((finding, at) => ({
    id: `D${at + 1}`,
    evidence: [REFERENCE, BEHAVIOR],
    ...finding,
  }));
}

/** The answer's status and findings. Why it is incomplete goes to standard error, for whoever runs the study. */
function answerTo(request: Fields): { status: string; findings: object[] } {
  try {
    return { status: "complete", findings: examine(request) };
  } catch (error) {
    if (!(error instanceof Incomplete)) throw error;
    console.error(error.message);
    return { status: "incomplete", findings: [] };
  }
}

const request = fields(JSON.parse(await Bun.stdin.text()), "the request");
console.log(
  JSON.stringify({ version: 1, case: request.case, ...answerTo(request) }),
);
