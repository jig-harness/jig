/**
 * What one step of a workflow job runs of a repository's tests: the gate set
 * (`bun run gates`), suites named by path (`bun run test ./dir/`), nothing,
 * or something nobody can tell from the workflow alone.
 *
 * Only a plain script counts as running a suite: the command on a line of its
 * own, with nothing around it that a shell could leave it out for. Only the
 * command forms listed here count as running none. Every other step may run
 * any test, and is said to be unknown, since a suite called unrun by mistake
 * is as wrong as one called run. The one exception is a job that never fetches
 * the repository's files (`holdsNoFiles`): a command in it that is not known
 * here has no tests to run.
 */
import type { Leg, Legs } from "./workflow-legs.ts";

/** What one step runs of the tests. */
export type Runs =
  /** The gate set over the legs the router chose, with the separate suites or without; null when an expression decides that. */
  | { of: "routed-gates"; withSeparate: boolean | null }
  /** The gate set over every test, whatever the router chose. */
  | { of: "every-gate"; withSeparate: boolean | null }
  /** The tests these arguments name, as they are written: a path with `./`, and without it any text of a test file's path. Each leg the share that its value under `shard` names; null when every leg runs all of them. */
  | { of: "paths"; paths: string[]; shard: string | null }
  /** Nobody can tell, for this reason. */
  | { of: "unknown"; because: string };

type Fields = Record<string, unknown>;

/** A step that runs a script, with what holds around it. */
export interface Script {
  text: string;
  /** Where it runs, from the repository's root; null when that is not said. */
  directory: string | null;
  /** The shell that reads it; null for the runner's own. */
  shell: string | null;
  /** The variables it is given; null when nobody can tell which. */
  env: Fields | null;
  legs: Legs;
}

const UNTOLD: Runs = {
  of: "unknown",
  because: "which tests the step runs",
};
/** What a job or step runs whose commands are not read here. */
export const UNFOLLOWED: Runs = {
  of: "unknown",
  because: "a job or step this reader cannot follow",
};

/** The lines of a script that run something, each with its continuations. */
export const linesOf = (script: string): string[] =>
  script
    .replace(/\\\n\s*/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^[^#]/.test(line));

/** How the gate set is told its leg: each variable, and the matrix key it takes. */
const LEG_VARIABLES = {
  JIG_GATES_PART: "part",
  JIG_GATES_TEST_SHARD: "shard",
  JIG_GATES_TEST_PATHS: "paths",
};
const SKIPS_SEPARATE = "JIG_GATES_SKIP_SEPARATE_SUITES";

/** Whether `legs` are the one of a job without a matrix. */
const isSingle = (legs: Legs): boolean =>
  legs !== null &&
  legs !== "routed" &&
  legs.length === 1 &&
  Object.keys(legs[0] ?? {}).length === 0;

/** Whether a gate set with `env` runs the separate suites too; null when an expression decides it. */
function runsSeparate(env: Fields): boolean | null {
  const skips = String(env[SKIPS_SEPARATE] ?? "");
  return skips.includes("${{") ? null : skips !== "1";
}

/** Which legs a gate set runs. */
function gateSet({ env, legs }: Script): Runs {
  if (env === null) return UNTOLD;
  const withSeparate = runsSeparate(env);
  const told = Object.entries(LEG_VARIABLES).map(([name, key]) =>
    env[name] === undefined
      ? "unset"
      : new RegExp(`^\\$\\{\\{\\s*matrix\\.${key}\\s*\\}\\}$`).test(
          String(env[name]),
        ),
  );
  if (legs === "routed" && told.every((one) => one === true))
    return { of: "routed-gates", withSeparate };
  return isSingle(legs) && told.every((one) => one === "unset")
    ? { of: "every-gate", withSeparate }
    : UNTOLD;
}

const SHARD = /\s--shard=(?:\$\{\{\s*matrix\.([\w-]+)\s*\}\}\/(\d+)|\S+)/;

/** The matrix key that gives each leg its shard: null when the command asks for none, undefined when the legs are not plainly all of them. */
function shardKey(args: string, legs: Legs): string | null | undefined {
  const found = SHARD.exec(args);
  if (found === null) return null;
  const [, key = "", of = ""] = found;
  if (Number(of) === 0 || legs === null || legs === "routed") return undefined;
  const shards = legs.map((leg) => Number(leg[key]));
  return Array.from({ length: Number(of) }, (_, i) => i + 1).every((shard) =>
    shards.includes(shard),
  )
    ? key
    : undefined;
}

/** What `bun run test` runs with `args`: the tests they name. */
function namedTests(args: string, legs: Legs): Runs {
  const shard = shardKey(args, legs);
  if (shard === undefined) return UNTOLD;
  const paths = args.replace(SHARD, " ").split(/\s+/).filter(Boolean);
  return paths.length > 0 &&
    paths.every((path) => /^(?:\.\/)?\.?\w[\w./-]*$/.test(path))
    ? { of: "paths", paths, shard }
    : UNTOLD;
}

const TESTS = /^bun (?:run (gates|test)|(test))(?![\w:-])(.*)$/;
/** The lines that may stand before a test command: none leaves the script or the directory. */
const BESIDE = /^(?:set -[eux]+(?:o pipefail)?|bun install(?: --[\w-]+)*)$/;

/** Whether a step's script is read by a shell whose rules are known here, in the repository's root. */
const isPlain = ({ directory, shell }: Script): boolean =>
  (directory === null || /^\.\/?$/.test(directory)) &&
  (shell === null || ["bash", "sh"].includes(shell));

/** The programs the jobs of `gates.yml` set themselves up with, none of which runs a test. One that is not listed leaves its step unknown. */
const PROGRAMS = new Set(
  "[ set cd echo exit printf id tr mkdir tar chmod rm curl grep tee sha256sum apparmor_parser loginctl systemctl apt-get".split(
    " ",
  ),
);
/** The other commands `gates.yml` has held that run no test, in the forms it has held them. */
const PACKAGE_FORMS = [
  /^npm pack /,
  /^bun install(?: --[\w-]+)*$/,
  // The gate set without its tests.
  /^bun run gates --fast$/,
  /^bun run (?:check|build)$/,
  /^bun scripts\/(?:change-areas|check-context-budget|check-supply-chain-lockstep)\.ts(?: [\w^/-]+)*$/,
  /^bun tools\/formal\/check-formal\.ts --check$/,
  // The slow runner note: it reads the failure records of the jobs before it.
  /^bun scripts\/slow-runner\/run\.ts(?: [\w"$./-]+)*$/,
  // The recorded test times: read before the tests and refreshed after them.
  /^bun scripts\/test-timings\.ts (?:check|refresh)(?: [\w"$./-]+)+$/,
  // The proof-routing step: it only lists the changed catalog's name.
  /^git diff --name-only [\w./^-]+(?: [\w./^-]+)*$/,
];
/** What may stand before a command: a word or bracket of the shell, a variable, or `sudo`. */
const LEAD = /^(?:(?:if|then|else|fi|!|\{|\}|\w+=\S*|sudo)(?:\s+|$))+/;
/** Text that `tee` writes to a file. */
const WRITTEN = /(\btee [^\n;&|()]*)<<'(\w+)'\n[\s\S]*?\n\2(?=\n|$)/g;

/**
 * Whether `command` is known to run no test. It is what stands between two
 * signs that could end a command, also where they are only text: that can make
 * a command look unknown, and never hides one.
 */
function isQuiet(command: string): boolean {
  const bare = command.trim().replace(LEAD, "").trim();
  // A quote left over from a split, or a redirection of a group's output.
  if (/^(?:["']?|>>? ?\S+)$/.test(bare)) return true;
  return (
    PROGRAMS.has(bare.split(/\s/)[0] ?? "") ||
    PACKAGE_FORMS.some((form) => form.test(bare))
  );
}

/** Whether every command of a script is known to run no test. */
const runsNoTest = (script: string): boolean =>
  linesOf(script.replace(WRITTEN, "$1"))
    .flatMap((line) => line.split(/\$\(|[`;&|()]/))
    .every(isQuiet);

const ENV_REDIRECT = />>\s*(?:"\$\{?GITHUB_ENV\}?"|\$\{?GITHUB_ENV\}?)\s*$/;
const ENV_ASSIGNMENT =
  /^(?:echo|printf)\s+(?:-[a-z]+\s+)?(?:"([^"]*)"|'([^']*)'|(\S+))\s*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BLOCK_END = /^\}\s*>>/;

const isGateVariable = (name: string): boolean =>
  name === SKIPS_SEPARATE || Object.hasOwn(LEG_VARIABLES, name);

const saidIn = (match: RegExpExecArray): string =>
  match[1] ?? match[2] ?? match[3] ?? "";

/** Whether a value of the environment file is one this reader can know. */
const knownValue = (name: string, value: string): boolean =>
  !isGateVariable(name) || !value.includes("$") || value.includes("${{");

function writeIn(assignment: string, found: Fields): boolean {
  const at = assignment.indexOf("=");
  if (at <= 0) return false;
  const name = assignment.slice(0, at);
  const value = assignment.slice(at + 1);
  if (!ENV_NAME.test(name)) return false;
  if (!knownValue(name, value)) return false;
  found[name] = value;
  return true;
}

function assignedIn(command: string, found: Fields): boolean {
  const match = ENV_ASSIGNMENT.exec(command.trim());
  if (match === null) return false;
  return writeIn(saidIn(match).replace(/\\n$/, ""), found);
}

function blockIn(lines: readonly string[], at: number, found: Fields): boolean {
  const open = lines.lastIndexOf("{", at - 1);
  if (open < 0) return false;
  return lines.slice(open + 1, at).every((inside) => assignedIn(inside, found));
}

function lineIn(
  line: string,
  lines: readonly string[],
  at: number,
  found: Fields,
): boolean {
  if (BLOCK_END.test(line))
    return ENV_REDIRECT.test(line) && blockIn(lines, at, found);
  const tail = ENV_REDIRECT.exec(line);
  if (tail === null) return false;
  return assignedIn(line.slice(0, tail.index), found);
}

const envLines = (lines: readonly string[]): [string, number][] =>
  lines.flatMap((line, at): [string, number][] =>
    line.includes("GITHUB_ENV") ? [[line, at]] : [],
  );

/** Shell control flow or a command that may leave a write out. */
const CONDITIONAL =
  /\b(?:if|then|elif|else|fi|for|while|until|do|done|case|esac|function|trap)\b|&&|\|\|/;

/** The environment variables a step writes to GitHub's environment file; null when it writes some in a form not read here or under a shell condition. */
export function envWritten(script: string): Fields | null {
  if (!script.includes("GITHUB_ENV")) return {};
  const lines = linesOf(script);
  if (lines.some((line) => CONDITIONAL.test(line))) return null;
  const found: Fields = {};
  for (const [line, at] of envLines(lines))
    if (!lineIn(line, lines, at, found)) return null;
  return found;
}

/** What the script of a step runs of the tests; null when nothing. */
export function runsOf(script: Script): Runs | null {
  const { text, legs } = script;
  if ([null, "bash", "sh"].includes(script.shell) && runsNoTest(text))
    return null;
  const lines = linesOf(text);
  const others = lines.filter((line) => !TESTS.test(line));
  const [, ofGates, , args = ""] =
    TESTS.exec(lines.find((line) => TESTS.test(line)) ?? "") ?? [];
  if (others.length === lines.length) return UNFOLLOWED;
  if (
    lines.length - others.length > 1 ||
    !others.every((line) => BESIDE.test(line)) ||
    !isPlain(script)
  )
    return UNTOLD;
  if (ofGates !== "gates") return namedTests(args, legs);
  return args.trim() === "" ? gateSet(script) : UNTOLD;
}

/** The actions a job sets itself up with, none of which runs a test. */
export const QUIET_ACTION =
  /^(?:actions\/(?:checkout|cache(?:\/(?:restore|save))?|upload-artifact|download-artifact)|jdx\/mise-action)@/;

/** What could bring a repository's files to a job that checks none out. */
const FETCHES = /\b(?:git|gh repo|tar|unzip|docker|(?:ba)?sh)\b/;

/** Whether a job never holds the repository's files, so that a command this reader does not know cannot be one that runs their tests. */
export const holdsNoFiles = (job: Fields, steps: Fields[]): boolean =>
  job.container === undefined &&
  steps.every(
    ({ uses, run }) => uses === undefined && !FETCHES.test(String(run ?? "")),
  );

/**
 * The legs a step needs to run all that it runs, in groups of which one leg
 * each is enough: every leg of the gate set that has tests, every shard of a
 * suite, and any leg for what each runs whole.
 */
export function neededLegs(
  runs: Runs,
  legs: readonly Leg[],
): (readonly Leg[])[] {
  if (runs.of === "routed-gates")
    return legs.filter(({ part }) => part === "tests").map((leg) => [leg]);
  const shard = runs.of === "paths" ? runs.shard : null;
  return shard === null
    ? [legs]
    : [...Map.groupBy(legs, (leg) => leg[shard]).values()];
}
