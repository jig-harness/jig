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
  /** Whether the entry says what the setting does. */
  described: boolean;
  /** Whether it says more than its default, that effect and that it is ignored, in plain words. */
  more: boolean;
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
/** The most characters of one value, of what one run passed on, and of a whole claim: a report's claim is refused over 2,000. */
const MOST_SHOWN = 200;
const MOST_PASSED = 500;
const MOST_CLAIM = 1_800;

/** Thrown for evidence that cannot be compared. The answer is then incomplete. */
class Incomplete extends Error {}
const incomplete = (why: string, cause?: unknown): never => {
  throw new Incomplete(why, { cause });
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
  const { ignored, effect } = entry;
  if (effect !== "stated" && effect !== "not-stated")
    return incomplete(`${what} does not say whether an effect is described`);
  if (typeof entry.more !== "boolean")
    return incomplete(`${what} does not say whether the entry says more`);
  if (ignored !== "stated" && ignored !== "not-stated" && ignored !== "unclear")
    return incomplete(`${what} does not say whether the setting is ignored`);
  return {
    setting: text(entry.setting, `${what}.setting`),
    file: text(entry.file, `${what}.file`),
    default: fields(entry.default, `${what}.default`),
    ignored,
    described: effect === "stated",
    more: entry.more,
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

/** `said`, cut at `most` characters, which it then says. */
const within = (said: string, most: number): string =>
  said.length > most ? `${said.slice(0, most).toWellFormed()} (cut)` : said;

/** A value as a sentence shows it, cut short. */
const shown = (value: unknown): string =>
  within(JSON.stringify(value) ?? "nothing", MOST_SHOWN);

/** What the reader made of a run, in words that follow its name. */
function outcome({ refusal, effective }: Run): string {
  if (refusal !== null) return `refuses the file (${refusal})`;
  const passed = Object.entries(effective).map(
    ([field, value]) => `${field} = ${shown(value)}`,
  );
  return `passes on ${within(passed.join(" and "), MOST_PASSED) || "nothing for it"}`;
}

/** The same, with what the consumer then did. */
const whole = (run: Run, { consumer }: Observation): string =>
  run.behavior === null
    ? outcome(run)
    : `${outcome(run)}, and ${consumer} does this: ${run.behavior}`;

/** What a run with the setting left out came to, as a sentence. */
function omission(run: Run, observed: Observation): string {
  const without =
    run.given === "no section" ? "its whole section" : "the setting";
  return `With ${without} left out it ${whole(run, observed)}.`;
}

/** Whether two values are the same. The host writes the fields of both in one order. */
const same = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/** Whether the code made the same of two runs, in what it passed on and in what came of that. */
const sameOutcome = (a: Run, b: Run): boolean =>
  a.refusal === b.refusal &&
  a.behavior === b.behavior &&
  same(a.effective, b.effective);

/**
 * Whether two runs differ only in which fields were passed on, such as none
 * for a missing section and a full set otherwise. A consumer can take both
 * for the same, so without a difference in what it did they contradict
 * nothing.
 */
const inAnotherForm = (a: Run, b: Run): boolean =>
  wasAccepted(a) &&
  wasAccepted(b) &&
  a.behavior === b.behavior &&
  !same(Object.keys(a.effective), Object.keys(b.effective));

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
  const others = omissionsOf(observed).filter(
    (run) => !sameOutcome(run, documented),
  );
  const contrary = others.find((run) => !inAnotherForm(run, documented));
  const other = contrary ?? others[0];
  if (other === undefined) return null;
  const claim = `${file} gives ${shown(entry.default.value)} as the default of ${setting}. With that value ${observed.reader} ${whole(documented, observed)}. ${omission(other, observed)}`;
  return contrary === undefined
    ? {
        kind: "question",
        cause: "default-of-another-form",
        claim: `${claim} The two have different fields, and no difference in what came of them was seen.`,
        recommendation: `Does leaving ${setting} out amount to ${shown(entry.default.value)} for everything that uses it?`,
      }
    : {
        kind: "default",
        cause: "stale-default",
        claim,
        recommendation: START,
      };
}

/** Whether a value can be what "none" or "unset" means: off, zero or empty. */
const isOff = (value: unknown): boolean =>
  [false, 0, "", [], {}].some((off) => same(value, off));

/** What is wrong with an entry that says the setting has no default. */
function noneFinding(entry: Entry, observed: Observation): Finding | null {
  const { setting, file } = entry;
  const omissions = omissionsOf(observed);
  const valued = omissions.filter((run) =>
    Object.values(run.effective).some((value) => value !== null),
  );
  const [first] = valued;
  if (first === undefined) return null;
  const settled = !omissions.some((run) => inAnotherForm(run, first));
  const contrary = valued.find(({ effective }) =>
    Object.values(effective).some((value) => value !== null && !isOff(value)),
  );
  const said = `${file} says that ${setting} has no default`;
  if (!settled || contrary === undefined)
    return {
      kind: "question",
      cause: "none-or-off",
      claim: `${said}. ${omission(first, observed)} The words can mean that too.`,
      recommendation: `Should the entry of ${setting} name the value that leaving it out gives?`,
    };
  return entry.more
    ? {
        kind: "question",
        cause: "none-beside-more",
        claim: `${said}, beside words that this check does not read. ${omission(contrary, observed)}`,
        recommendation: `Does the rest of the entry give that value? If so, begin the entry with it.`,
      }
    : {
        kind: "default",
        cause: "stale-default",
        claim: `${said}. ${omission(contrary, observed)}`,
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
    claim: `${reader} accepts ${acceptedValues(observed)} for ${setting} and passes it on as ${passesOn.join(", ")}, and ${consumer} did the same each time. Its entry in ${file} does not plainly say that it is ignored.`,
    recommendation: `Does ${setting} have an effect anywhere else? If not, the entry should say that it is ignored.`,
  };
}

/**
 * What the entry should say of a setting that the code reads and drops. It is
 * contradicted only when it describes an effect and says nothing more, since
 * the rest could take the effect back. A default it states is no effect.
 */
function droppedFinding(entry: Entry, observed: Observation): Finding {
  const { setting, file } = entry;
  const dropped = `${observed.reader} accepts ${acceptedValues(observed)} for ${setting} and passes on the same settings as without it.`;
  if (entry.ignored === "unclear")
    return {
      kind: "question",
      cause: "unclear-ignored-option",
      claim: `${dropped} The entry in ${file} has words of something ignored, retired or without effect, and they do not settle that this setting is.`,
      recommendation: `Does the entry mean that ${setting} itself is ignored? If so, it could say that in one clause.`,
    };
  if (entry.described && entry.more)
    return {
      kind: "question",
      cause: "unread-ignored-option",
      claim: `${dropped} The entry in ${file} describes an effect of it, beside words that this check does not read.`,
      recommendation: `Does the rest of the entry say that ${setting} does nothing? If not, the entry should say that it is ignored.`,
    };
  return entry.described
    ? {
        kind: "ignored-option",
        cause: "undocumented-ignored-option",
        claim: `${dropped} Its entry in ${file} does not say that it is ignored.`,
        recommendation: `Say in the entry that ${setting} is accepted and ignored, or give it the effect the entry describes.`,
      }
    : {
        kind: "question",
        cause: "unsaid-ignored-option",
        claim: `${dropped} The entry in ${file} names no effect of it that the rules of this check know, and does not say that it is ignored.`,
        recommendation: `Is ${setting} meant to do anything? If not, the entry should say that it is ignored.`,
      };
}

/** What is wrong when the entry says a setting is ignored and its value goes on. */
function effectiveFinding(
  { setting, file }: Entry,
  observed: Observation,
): Finding {
  const { reader, consumer, passesOn } = observed;
  const taken =
    passesOn.length === 0
      ? "takes it"
      : `passes it on as ${passesOn.join(", ")}`;
  const passed = `${file} says that ${setting} is ignored. ${reader} ${taken}`;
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

/** What to ask about words that may say a setting is ignored, when its value goes on. */
function unclearFinding(
  { setting, file }: Entry,
  observed: Observation,
): Finding {
  const { reader, consumer } = observed;
  const seen =
    consumer === null
      ? `${reader} passes it on, and nothing here shows whether it has an effect`
      : `${consumer} then differs: ${behaviorsOf(observed).join(" / ")}`;
  return {
    kind: "question",
    cause: "unclear-effective-option",
    claim: `The entry of ${setting} in ${file} has words of something ignored, retired or without effect, and they do not settle what they are about. With other values of it ${seen}.`,
    recommendation: `Are those words about ${setting} itself? If not, the entry could name what they are about.`,
  };
}

/** What is wrong with the entry's words on a setting whose value has an effect or goes on. */
function takenFinding(entry: Entry, observed: Observation): Finding | null {
  if (entry.ignored === "not-stated") return null;
  // Words beside that statement can limit it to a case.
  const isPlain = !entry.more || observed.consumer === null;
  return entry.ignored === "stated" && isPlain
    ? effectiveFinding(entry, observed)
    : unclearFinding(entry, observed);
}

/** What is wrong when the entry does not plainly say that a setting without a seen effect is ignored. */
const unsaidFinding = (entry: Entry, observed: Observation): Finding =>
  observed.passesOn.length === 0
    ? droppedFinding(entry, observed)
    : unseenFinding(entry, observed);

/** Every finding on one setting: on its default, then on its effect. */
function findingsOn(entry: Entry, observed: Observation): Finding[] {
  const byDefault = defaultFinding(entry, observed);
  const ignored = hadNoEffect(observed);
  // An entry that is right about this needs no default beside it.
  if (ignored && entry.ignored === "stated") return [];
  const byEffect = ignored
    ? unsaidFinding(entry, observed)
    : takenFinding(entry, observed);
  return [byDefault, byEffect].filter((finding) => finding !== null);
}

/** One piece of evidence, as its file holds it. A file that cannot be read is no fault of the case, so that ends the check. */
function evidence<T>(
  request: Fields,
  name: string,
  read: (item: unknown, what: string) => T,
): T[] {
  const paths = fields(request.evidence, "the request's evidence");
  const path = text(paths[name], `the path of ${name}`);
  const written = readFileSync(path, "utf8");
  let facts: unknown;
  try {
    facts = JSON.parse(written);
  } catch (error) {
    return incomplete(`${name} is no JSON file`, error);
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
    return findingsOn(entry, observed).map((finding) => ({
      scope: entry.setting,
      ...finding,
      claim: within(finding.claim, MOST_CLAIM),
      recommendation: within(finding.recommendation, MOST_CLAIM),
    }));
  });
  return found.map((finding, at) => ({
    id: `D${at + 1}`,
    evidence: [REFERENCE, BEHAVIOR],
    ...finding,
  }));
}

/** Why an answer is incomplete. Of a cause only its class is told, since its message can quote the evidence. */
const whyIncomplete = ({ message, cause }: Incomplete): string =>
  cause instanceof Error ? `${message} (${cause.name})` : message;

/** The answer's status and findings. Why it is incomplete goes to standard error, for whoever runs the study. */
function answerTo(request: Fields): { status: string; findings: object[] } {
  try {
    return { status: "complete", findings: examine(request) };
  } catch (error) {
    if (!(error instanceof Incomplete)) throw error;
    console.error(whyIncomplete(error));
    return { status: "incomplete", findings: [] };
  }
}

const request = fields(JSON.parse(await Bun.stdin.text()), "the request");
console.log(
  JSON.stringify({ version: 1, case: request.case, ...answerTo(request) }),
);
