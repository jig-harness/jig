/**
 * The jobs of a GitHub Actions workflow, as far as they decide which of a
 * repository's tests run: every step that runs some, or may, with all that
 * has to hold for it, and the name, the legs and the needs of every job.
 */
import { isRecord } from "../../../lib/record.ts";
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../../plugin/shared/outcome.ts";
import { load } from "../../../plugin/shared/yaml.ts";
import {
  envWritten,
  holdsNoFiles,
  linesOf,
  QUIET_ACTION,
  type Runs,
  runsOf,
  UNFOLLOWED,
} from "./workflow-commands.ts";
import {
  type Condition,
  type Conditions,
  readConditions,
  type Trust,
} from "./workflow-conditions.ts";
import { type Legs, legsOf } from "./workflow-legs.ts";

/** A step that runs tests or may, or a job written in another file, with everything that has to hold for it. */
export interface TestStep {
  job: string;
  runs: Runs;
  when: Condition[];
  legs: Legs;
}

/** What a job is beside its steps. */
export interface WorkflowJob {
  /** Its display name as it is written; null when it has none of its own. */
  name: string | null;
  /** Whether it has a matrix, or a strategy that may give it one. */
  matrix: boolean;
  legs: Legs;
  /** The jobs it waits for. */
  needs: string[];
}

export interface Workflow {
  events: string[];
  /** The `pull_request` event's filters; null when the workflow does not wait for the event. */
  pullRequest: Record<string, unknown> | null;
  steps: TestStep[];
  jobs: Map<string, WorkflowJob>;
  /** The label that holds the router's job back, and the others with it; null when there is none. */
  hold: string | null;
}

type Fields = Record<string, unknown>;

const fieldsOf = (value: unknown): Fields => (isRecord(value) ? value : {});
const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];
const textOf = (value: unknown): string | null =>
  value === undefined || value === null ? null : String(value);

const stepsOf = (job: unknown): Fields[] =>
  listOf(fieldsOf(job).steps).map(fieldsOf);
const needsOf = ({ needs }: Fields): string[] =>
  (typeof needs === "string" ? [needs] : listOf(needs)).map(String);

/** The router's script: the command that chooses a pull request's tests from the merge's first parent, so for exactly its change. */
const ROUTER_SCRIPT = [
  'if [ "$EVENT" = pull_request ]; then',
  "bun scripts/change-areas.ts --base HEAD^1",
  "else",
  "bun scripts/change-areas.ts --all",
  "fi",
];

/** Whether `value` is the output `name` of the step `id`. */
function isOutput(value: unknown, id: string, name: string): boolean {
  const found = /^\$\{\{\s*steps\.([\w-]+)\.outputs\.([\w-]+)\s*\}\}$/.exec(
    String(value ?? "").trim(),
  );
  return found?.[1] === id && found?.[2] === name;
}

const ROUTER_EVENT = /^\$\{\{\s*github\.event_name\s*\}\}$/;
const SET_LINE = /^set -[eux]+(?:o pipefail)?$/;
const PLAIN_DIRECTORY = /^\.\/?$/;
const PLAIN_SHELLS = new Set(["bash", "sh"]);

/** The directory a step runs in, from the repository's root; null when that is not said. */
const stepDirectory = (step: Fields, settings: Fields): string | null =>
  textOf(step["working-directory"] ?? settings["working-directory"]);

/** The shell that reads a step's script; null for the runner's own. */
const stepShell = (step: Fields, settings: Fields): string | null =>
  textOf(step.shell ?? settings.shell);

/** Whether a step runs its script in the repository's root, in a shell whose rules are known here. */
function plainPlace(step: Fields, settings: Fields): boolean {
  const directory = stepDirectory(step, settings);
  const shell = stepShell(step, settings);
  const plainDirectory = directory === null || PLAIN_DIRECTORY.test(directory);
  const plainShell = shell === null || PLAIN_SHELLS.has(shell);
  return plainDirectory && plainShell;
}

const CHECKOUT = /^actions\/checkout@/;
/** The checkout inputs that leave the merge commit and the files it holds as they are. */
const PLAIN_CHECKOUT = new Set([
  "fetch-depth",
  "fetch-tags",
  "persist-credentials",
]);
/** The set-up actions before the router that change no file and no commit. */
const QUIET_SETUP = new Set(["jdx/mise-action"]);

/** Whether a step runs the router's script unchanged for a pull request. */
function routerScript(step: Fields): boolean {
  const lines = linesOf(String(step.run ?? "")).filter(
    (line) => !SET_LINE.test(line),
  );
  const env = fieldsOf(step.env);
  const event = String(env.EVENT ?? "");
  return (
    Object.keys(env).length === 1 &&
    ROUTER_EVENT.test(event) &&
    lines.length === ROUTER_SCRIPT.length &&
    lines.every((line, at) => line === ROUTER_SCRIPT[at])
  );
}

/** Whether a step may be the router's step at all. */
const routerStep = (step: Fields, settings: Fields): boolean =>
  step.uses === undefined &&
  readConditions(step.if).all.length === 0 &&
  plainPlace(step, settings) &&
  routerScript(step);

/** Whether `outputs` pass on the step `id`'s areas and matrix. */
const routerOutputs = (outputs: Fields, id: string): boolean =>
  isOutput(outputs.areas, id, "areas") &&
  isOutput(outputs.matrix, id, "matrix");

/** Whether `env` settles no variable. */
const noEnv = (env: unknown): boolean =>
  env === undefined || (isRecord(env) && Object.keys(env).length === 0);

/** Whether a checkout's `fetch-depth` fetches the first parent of the merge commit, which the router reads; `actions/checkout` fetches only the commit itself by default. */
function fetchesParent(inputs: Fields): boolean {
  const depth = inputs["fetch-depth"];
  const text = typeof depth === "number" ? String(depth) : depth;
  if (typeof text !== "string" || !/^\d+$/.test(text.trim())) return false;
  const count = Number(text);
  return count === 0 || count >= 2;
}

/** Whether a step checks out the merge commit, its first parent and its files as they are. */
function plainCheckout(step: Fields, settings: Fields): boolean {
  if (!CHECKOUT.test(String(step.uses ?? ""))) return false;
  if (!plainPlace(step, settings)) return false;
  if (readConditions(step.if).all.length > 0) return false;
  if (step.with !== undefined && !isRecord(step.with)) return false;
  const inputs = fieldsOf(step.with);
  return (
    fetchesParent(inputs) &&
    Object.keys(inputs).every((input) => PLAIN_CHECKOUT.has(input))
  );
}

/** Whether a step before the router changes no file and no commit. */
function quietBeforeRouter(step: Fields, settings: Fields): boolean {
  if (step.uses === undefined) return false;
  if (!plainPlace(step, settings)) return false;
  if (readConditions(step.if).all.length > 0) return false;
  const name = String(step.uses).split("@")[0] ?? "";
  return QUIET_SETUP.has(name);
}

/** The index of the step that resolves the change and whose outputs `outputs` pass on; -1 when none does. */
function routerIndex(
  steps: readonly Fields[],
  outputs: Fields,
  settings: Fields,
): number {
  return steps.findIndex((step) => {
    const id = textOf(step.id) ?? "";
    return routerStep(step, settings) && routerOutputs(outputs, id);
  });
}

/** Whether the steps before the router leave its merge commit and files checked out. */
function setupBeforeRouter(
  steps: readonly Fields[],
  settings: Fields,
): boolean {
  let checkouts = 0;
  for (const step of steps) {
    if (CHECKOUT.test(String(step.uses ?? ""))) {
      if (checkouts > 0 || !plainCheckout(step, settings)) return false;
      checkouts++;
      continue;
    }
    if (!quietBeforeRouter(step, settings)) return false;
  }
  return checkouts === 1;
}

/** The step of `job` that has the router resolve a pull request's change from a checkout of the merge commit, whose outputs the job passes on; null when none does. */
function routerIn(
  job: Fields,
  { env, run }: Pick<Context, "env" | "run">,
): string | null {
  if (!noEnv(env) || !noEnv(job.env)) return null;
  const steps = stepsOf(job);
  const settings = { ...run, ...fieldsOf(fieldsOf(job.defaults).run) };
  const outputs = fieldsOf(job.outputs);
  const at = routerIndex(steps, outputs, settings);
  if (at < 0) return null;
  const step = steps[at] ?? {};
  return setupBeforeRouter(steps.slice(0, at), settings)
    ? (textOf(step.id) ?? "")
    : null;
}

/** A workflow's jobs, and what holds for all of them. */
interface Context {
  jobs: Fields;
  /** The variables set for every job, as the workflow gives them. */
  env: unknown;
  /** The `run` settings every job starts from. */
  run: Fields;
  isTrusted: Trust;
}

/** Whether a job's whole strategy is an expression, so that nothing here says what its matrix is. */
const isComputed = ({ strategy }: Fields): boolean =>
  textOf(strategy) !== null && !isRecord(strategy);

function legsFor(job: Fields, context: Context): Legs {
  if (isComputed(job)) return null;
  const { matrix } = fieldsOf(job.strategy);
  const from = /^\$\{\{\s*fromJSON\(needs\.([\w-]+)\.outputs\.matrix\)\s*\}\}$/;
  const router = from.exec(
    typeof matrix === "string" ? matrix.trim() : "",
  )?.[1];
  return router !== undefined &&
    routerIn(fieldsOf(context.jobs[router]), context) !== null
    ? "routed"
    : legsOf(matrix);
}

/** What has to hold for the job `id` to run, with what the jobs it needs wait for. */
function jobConditions(
  id: string,
  context: Context,
  seen: ReadonlySet<string> = new Set(),
): Condition[] {
  if (seen.has(id)) return [];
  const job = fieldsOf(context.jobs[id]);
  const { all, outlasts }: Conditions = readConditions(
    job.if,
    context.isTrusted,
  );
  if (outlasts) return all;
  const inherited = needsOf(job).flatMap((need) =>
    jobConditions(need, context, new Set([...seen, id])),
  );
  return [...all, ...inherited];
}

/** The items without the ones said before. */
const distinct = <T>(items: T[]): T[] => [
  ...new Map(items.map((one) => [JSON.stringify(one), one] as const)).values(),
];

/** The variables of some `levels`, the last of which wins; null when one is a whole expression, so that nothing here says what it sets. */
const mergedEnv = (...levels: unknown[]): Fields | null =>
  levels.some((env) => textOf(env) !== null && !isRecord(env))
    ? null
    : Object.assign({}, ...levels.map(fieldsOf));

/** What one step of `job` runs of the tests; null when nothing. */
function stepRuns(
  step: Fields,
  job: Fields,
  legs: Legs,
  { env, run }: Context,
  written: Fields | null,
): Runs | null {
  if (step.uses !== undefined)
    return QUIET_ACTION.test(String(step.uses)) ? null : UNFOLLOWED;
  const settings = { ...run, ...fieldsOf(fieldsOf(job.defaults).run) };
  return runsOf({
    text: String(step.run ?? ""),
    directory: textOf(
      step["working-directory"] ?? settings["working-directory"],
    ),
    shell: textOf(step.shell ?? settings.shell),
    env: written === null ? null : mergedEnv(env, job.env, written, step.env),
    legs,
  });
}

/** What later steps know of GitHub's environment after `step`: the variables before, and those it writes when it is known to run. */
function afterEnv(written: Fields | null, step: Fields): Fields | null {
  if (written === null) return null;
  const conditions = readConditions(step.if).all;
  if (conditions.some((one) => one.kind === "never")) return written;
  const always = conditions.length === 0;
  if (step.uses !== undefined)
    return QUIET_ACTION.test(String(step.uses)) ? written : null;
  const more = envWritten(String(step.run ?? ""));
  if (more === null) return null;
  if (Object.keys(more).length === 0) return written;
  return always ? { ...written, ...more } : null;
}

/** The steps of the job `id` that run tests or may, alike ones once. */
function testSteps(id: string, context: Context): TestStep[] {
  const job = fieldsOf(context.jobs[id]);
  const legs = legsFor(job, context);
  const waits = jobConditions(id, context);
  if (job.uses !== undefined)
    return [{ job: id, runs: UNFOLLOWED, when: distinct(waits), legs }];
  const steps = stepsOf(job);
  const isBare = holdsNoFiles(job, steps);
  let written: Fields | null = {};
  const found = steps.flatMap((step) => {
    const runs = stepRuns(step, job, legs, context, written);
    written = afterEnv(written, step);
    if (runs === null || (isBare && runs === UNFOLLOWED)) return [];
    const own = readConditions(step.if, context.isTrusted).all;
    return [{ job: id, runs, when: distinct([...own, ...waits]), legs }];
  });
  return distinct(found);
}

/** The label that holds `job` back; null when none does. */
const holdOf = (job: unknown): string | null =>
  readConditions(fieldsOf(job).if).all.flatMap((one) =>
    one.kind === "not-held" ? [one.label] : [],
  )[0] ?? null;

/** Trusts the areas that a router's job wrote, and the one label that holds that job back. */
function trustIn(routers: string[], hold: string | null): Trust {
  return (condition) => {
    switch (condition.kind) {
      case "area":
        return routers.includes(condition.from);
      case "not-held":
      case "not-mirrored":
        return condition.label === hold;
      default:
        return true;
    }
  };
}

/** The events under `on`, which may be one name, a list or a mapping, with their filters. */
function eventsOf(on: unknown): Fields | null {
  if (typeof on === "string") return { [on]: null };
  if (Array.isArray(on))
    return Object.fromEntries(on.map((event) => [String(event), null]));
  return isRecord(on) ? on : null;
}

const unavailable = (reason: string, cause?: unknown) =>
  failed("unavailable", reason, cause);

/** The workflow `text` describes, or why it is none. */
export function readWorkflow(text: string): Outcome<Workflow, "unavailable"> {
  const parsed = attempt("unavailable", "not YAML", () => load(text));
  if (!parsed.ok) {
    const [reason = ""] = parsed.failure.reason.split("\n");
    return unavailable(reason, parsed.failure.cause);
  }
  const document = fieldsOf(parsed.value);
  const { on, jobs } = document;
  const events = eventsOf(on);
  if (events === null || !isRecord(jobs))
    return unavailable("not one this reader knows the form of");
  const ids = Object.keys(jobs);
  const run = fieldsOf(fieldsOf(document.defaults).run);
  const base = { jobs, env: document.env, run };
  const routers = ids.filter(
    (id) => routerIn(fieldsOf(jobs[id]), base) !== null,
  );
  const hold = holdOf(jobs[routers[0] ?? ""]);
  const context: Context = {
    ...base,
    isTrusted: trustIn(routers, hold),
  };
  const jobOf = (id: string): WorkflowJob => {
    const job = fieldsOf(jobs[id]);
    return {
      name: textOf(job.name),
      matrix: isComputed(job) || fieldsOf(job.strategy).matrix !== undefined,
      legs: legsFor(job, context),
      needs: needsOf(job),
    };
  };
  return ok({
    events: Object.keys(events),
    pullRequest: Object.hasOwn(events, "pull_request")
      ? fieldsOf(events.pull_request)
      : null,
    steps: ids.flatMap((id) => testSteps(id, context)),
    jobs: new Map(ids.map((id) => [id, jobOf(id)] as const)),
    hold,
  });
}
