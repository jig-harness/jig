/**
 * What the jobs of a GitHub Actions workflow run of a repository's tests: the
 * gate set (`bun run gates`) and suites named by path (`bun run test ./dir/`).
 * A command that a shell may skip, a share of a suite that is not plainly
 * all of its shards and a job written in another file are told apart from a
 * job that runs no test.
 */
import { isRecord } from "../../../lib/record.ts";
import { attempt } from "../../../plugin/shared/outcome.ts";
import { load } from "../../../plugin/shared/yaml.ts";
import {
  type Condition,
  type Conditions,
  readConditions,
} from "./workflow-conditions.ts";

/** What one step runs of the tests. */
export type Runs =
  /** The gate set over the legs the router chose. */
  | { of: "routed-gates"; withSeparate: boolean }
  /** The gate set over every test, whatever the router chose. */
  | { of: "every-gate"; withSeparate: boolean }
  /** The tests under these paths. */
  | { of: "paths"; paths: string[] }
  /** Tests, but which or whether cannot be told. */
  | { of: "unknown" };

/** A step that runs tests, with everything that has to hold for it. */
export interface TestStep {
  job: string;
  runs: Runs;
  when: Condition[];
  /** The values a leg of the job's own matrix can have by key; `routed` when the router gives the legs, null when it has no matrix or another form. */
  legs: "routed" | Record<string, unknown[]> | null;
}

export interface Workflow {
  events: string[];
  /** The `pull_request` event's filters; null when the workflow does not wait for the event. */
  pullRequest: Record<string, unknown> | null;
  steps: TestStep[];
  /** The fixed parts of every job's display name, by job. */
  jobs: Map<string, string[]>;
  /** Whether a job or step is written in another file, so what it runs is not known. */
  elsewhere: boolean;
}

type Fields = Record<string, unknown>;

const fieldsOf = (value: unknown): Fields => (isRecord(value) ? value : {});
const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];

/** The command that has the router choose a pull request's tests: from the merge's first parent, so for exactly its change. */
const ROUTER = /\bbun scripts\/change-areas\.ts --base HEAD\^1(?:\s|$)/;

/** Whether the job's matrix holds the legs the router wrote. */
function isRouted(matrix: unknown, jobs: Fields): boolean {
  const from = /^\$\{\{\s*fromJSON\(needs\.([\w-]+)\.outputs\.matrix\)\s*\}\}$/;
  const job = from.exec(typeof matrix === "string" ? matrix.trim() : "")?.[1];
  return listOf(fieldsOf(jobs[job ?? ""]).steps).some((step) =>
    ROUTER.test(String(fieldsOf(step).run ?? "")),
  );
}

function legsOf(job: Fields, jobs: Fields): TestStep["legs"] {
  const { matrix } = fieldsOf(job.strategy);
  if (isRouted(matrix, jobs)) return "routed";
  if (!isRecord(matrix) || "include" in matrix || "exclude" in matrix)
    return null;
  return Object.fromEntries(
    Object.entries(matrix).map(([key, values]) => [key, listOf(values)]),
  );
}

/** How the gate set is told its leg: each variable, and the matrix key it takes. */
const LEG_VARIABLES = {
  JIG_GATES_PART: "part",
  JIG_GATES_TEST_SHARD: "shard",
  JIG_GATES_TEST_PATHS: "paths",
};
const SKIPS_SEPARATE = "JIG_GATES_SKIP_SEPARATE_SUITES";

/** Which legs a gate set with `env` runs. */
function gateSet(env: Fields, job: Fields, legs: TestStep["legs"]): Runs {
  const withSeparate = String(env[SKIPS_SEPARATE] ?? "") !== "1";
  const told = Object.entries(LEG_VARIABLES).map(([name, key]) =>
    env[name] === undefined
      ? "unset"
      : new RegExp(`^\\$\\{\\{\\s*matrix\\.${key}\\s*\\}\\}$`).test(
          String(env[name]),
        ),
  );
  if (legs === "routed" && told.every((one) => one === true))
    return { of: "routed-gates", withSeparate };
  return job.strategy === undefined && told.every((one) => one === "unset")
    ? { of: "every-gate", withSeparate }
    : { of: "unknown" };
}

const SHARD = /\s--shard=(?:\$\{\{\s*matrix\.([\w-]+)\s*\}\}\/(\d+)|\S+)/;

/** Whether the job's legs are all the shards a command asks for a part of. */
function holdsEveryShard(args: string, legs: TestStep["legs"]): boolean {
  const found = SHARD.exec(args);
  if (found === null) return true;
  const [, key = "", of = ""] = found;
  const shards = legs === null || legs === "routed" ? [] : (legs[key] ?? []);
  return (
    Number(of) > 0 &&
    Array.from({ length: Number(of) }, (_, i) => i + 1).every((shard) =>
      shards.map(Number).includes(shard),
    )
  );
}

/** What `bun run test` runs with `args`: the paths it names, as the repository writes them. */
function namedTests(args: string, legs: TestStep["legs"]): Runs {
  if (!holdsEveryShard(args, legs)) return { of: "unknown" };
  const words = args.replace(SHARD, " ").split(/\s+/).filter(Boolean);
  const paths = words.filter((word) => /^[\w.][\w./-]*$/.test(word));
  return paths.length > 0 && paths.length === words.length
    ? { of: "paths", paths: paths.map((path) => path.replace(/^\.\//, "")) }
    : { of: "unknown" };
}

const COMMAND = /\bbun (?:run (gates|test)|(test))(?![\w:-])([^\n]*)/;
/** What lets a shell leave a command of a script out. */
const CHOICE = /&&|\|\||\b(?:if|case|for|while|until)\b/;

/** What the script of a step runs of the tests; null when nothing. */
function runsOf(
  script: string,
  env: Fields,
  job: Fields,
  legs: TestStep["legs"],
): Runs | null {
  const found = COMMAND.exec(script);
  if (found === null) return null;
  const [command, gatesOrTest, , args = ""] = found;
  const others = script.replace(command, "");
  if (CHOICE.test(script) || COMMAND.test(others)) return { of: "unknown" };
  if (gatesOrTest !== "gates") return namedTests(args, legs);
  // `--fast` is the gate set without its tests.
  if (args.trim() === "--fast") return null;
  return args.trim() === "" ? gateSet(env, job, legs) : { of: "unknown" };
}

/** What has to hold for the job `id` to run, with what the jobs it needs wait for. */
function jobConditions(
  id: string,
  jobs: Fields,
  seen: ReadonlySet<string> = new Set(),
): Condition[] {
  if (seen.has(id)) return [];
  const job = fieldsOf(jobs[id]);
  const { all, outlasts }: Conditions = readConditions(job.if);
  if (outlasts) return all;
  const needs = typeof job.needs === "string" ? [job.needs] : listOf(job.needs);
  const inherited = needs.flatMap((need) =>
    jobConditions(String(need), jobs, new Set([...seen, id])),
  );
  return [...all, ...inherited];
}

/** The conditions without the ones said before. */
function distinct(conditions: Condition[]): Condition[] {
  const byText = new Map(
    conditions.map((one) => [JSON.stringify(one), one] as const),
  );
  return [...byText.values()];
}

function testSteps(id: string, jobs: Fields, env: Fields): TestStep[] {
  const job = fieldsOf(jobs[id]);
  const legs = legsOf(job, jobs);
  return listOf(job.steps).flatMap((value) => {
    const step = fieldsOf(value);
    const variables = { ...env, ...fieldsOf(job.env), ...fieldsOf(step.env) };
    const runs = runsOf(String(step.run ?? ""), variables, job, legs);
    if (runs === null) return [];
    const when = distinct([
      ...readConditions(step.if).all,
      ...jobConditions(id, jobs),
    ]);
    return [{ job: id, runs, when, legs }];
  });
}

/** Whether what a job runs is written in another file of a repository. */
function isElsewhere(value: unknown): boolean {
  const job = fieldsOf(value);
  return (
    job.uses !== undefined ||
    listOf(job.steps).some((step) =>
      String(fieldsOf(step).uses ?? "").startsWith("./"),
    )
  );
}

/** The fixed parts of the name GitHub shows for the job `id`: the text around the expressions of its own, or its id with a leg's values after it. */
function nameParts(id: string, value: unknown): string[] {
  const { name, strategy } = fieldsOf(value);
  if (name !== undefined) return String(name).split(/\$\{\{[\s\S]*?\}\}/);
  return strategy === undefined ? [id] : [id, ""];
}

/** The events under `on`, which may be one name, a list or a mapping, with their filters. */
function eventsOf(on: unknown): Fields | null {
  if (typeof on === "string") return { [on]: null };
  if (Array.isArray(on))
    return Object.fromEntries(on.map((event) => [String(event), null]));
  return isRecord(on) ? on : null;
}

/** The workflow `text` describes; null when it is not one. */
export function readWorkflow(text: string): Workflow | null {
  const parsed = attempt("no-yaml", "the workflow", () => load(text));
  const document = parsed.ok ? fieldsOf(parsed.value) : {};
  const events = eventsOf(document.on);
  if (events === null || !isRecord(document.jobs)) return null;
  const jobs = document.jobs;
  const ids = Object.keys(jobs);
  return {
    events: Object.keys(events),
    pullRequest: Object.hasOwn(events, "pull_request")
      ? fieldsOf(events.pull_request)
      : null,
    steps: ids.flatMap((id) => testSteps(id, jobs, fieldsOf(document.env))),
    jobs: new Map(ids.map((id) => [id, nameParts(id, jobs[id])] as const)),
    elsewhere: ids.some((id) => isElsewhere(jobs[id])),
  };
}
