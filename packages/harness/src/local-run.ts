// Scope: `jig run`: one workflow of the installed plugin, in the current
// checkout, with the person's own credentials and no hub. It starts only when
// the installed set is the tested one and every remote of the checkout, and
// every repository the arguments name, is proven unmanaged. A skill asks the
// same thing with one JSON request on standard input and reads one JSON
// answer.
import childProcess from "node:child_process";
import { isAbsolute } from "node:path";
import { type Environment, MANAGED_MARK, personEnv } from "./agent-env.ts";
import { forgeToken, githubReader } from "./forge.ts";
import { FRAME_BYTES } from "./frames.ts";
import { Inbox, STOPS } from "./inbox.ts";
import {
  driftedTools,
  type Installed,
  type Place,
  programProblem,
  readInstalled,
} from "./installed.ts";
import { operationProblem } from "./manifest.ts";
import { unmanagedProblem } from "./mode-verify.ts";
import type { InstalledTool } from "./record.ts";
import {
  errorName,
  EXIT,
  exitCodeOf,
  guidance,
  incompatible,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "./refusal.ts";
import { distinct, forgeRemotes, hostsOf } from "./remotes.ts";
import {
  closed,
  listOf,
  literal,
  oneOf,
  parseJson,
  text,
  that,
} from "./shape.ts";
import { takeStdout } from "./stdout.ts";
import { argumentTargets } from "./targets.ts";
import { now } from "./time.ts";
import { TOOL_IDS, TOOLS, type ToolId } from "./tools.ts";
import { WORKFLOW_NAMES, type WorkflowName, WORKFLOWS } from "./workflows.ts";

/** What to run and with which tool; the first installed tool when none is named. */
interface LocalRun {
  readonly workflow: WorkflowName;
  readonly args: readonly string[];
  readonly tool?: ToolId;
}

const OPERATION = "local.unmanaged.run";
/** All forge reads of one run together take at most this long. */
const VERIFY_MS = 5_000;
const REQUEST_MS = 2_000;

const USAGE = `usage: jig run [--tool ${TOOL_IDS.join("|")}] ${WORKFLOW_NAMES.join("|")} [arguments...], or jig run --request with a jig-local-request/v1 on standard input`;

const word = text(/^\P{Cc}{0,4096}$/u);
const RUN = closed(
  { workflow: oneOf(WORKFLOW_NAMES), args: listOf(word) },
  { tool: oneOf(TOOL_IDS) },
);
const REQUEST = closed(
  {
    schema: literal("jig-local-request/v1"),
    id: text(/^[A-Za-z0-9._-]{1,128}$/),
    workflow: oneOf(WORKFLOW_NAMES),
    args: listOf(word),
    cwd: that(
      (value): value is string =>
        typeof value === "string" && isAbsolute(value),
    ),
  },
  { tool: oneOf(TOOL_IDS) },
);

const malformed = (problem: string): Refusal =>
  refuse("invalid-request", `${problem}; ${USAGE}`);

function enough(run: LocalRun): Outcome<LocalRun> {
  return run.args.length < WORKFLOWS[run.workflow].least
    ? malformed(`${run.workflow} needs to be told what to work on`)
    : ok(run);
}

/** The run a command line asks for. */
export function localRun(args: readonly string[]): Outcome<LocalRun> {
  const [first, tool, ...others] = args;
  const [workflow, ...rest] = first === "--tool" ? others : args;
  const read = RUN(
    { workflow, args: rest, ...(first === "--tool" ? { tool } : {}) },
    "run",
  );
  return read.ok ? enough(read.value) : malformed(`${read.at} is not valid`);
}

const toStderr = (line: string): void => {
  process.stderr.write(`jig: ${line}\n`);
};

/** The tool to start, when it is installed and there to start. */
function toolOf(
  { record }: Installed,
  named: ToolId | undefined,
): Outcome<InstalledTool> {
  const tool =
    named === undefined
      ? record.tools[0]
      : record.tools.find((entry) => entry.id === named);
  if (tool === undefined)
    return incompatible(
      `${named ?? "an agent tool"} is not installed with this harness`,
    );
  return programProblem(tool.program, tool.id) ?? ok(tool);
}

/** Why this checkout, or a repository the run's arguments name, may not be worked on with the person's own credentials. */
async function checkoutProblem(
  { record }: Installed,
  args: readonly string[],
  cwd: string,
  env: Environment,
): Promise<Refusal | undefined> {
  const remotes = forgeRemotes(record.programs.git, cwd);
  if (!remotes.ok) return remotes;
  const named = argumentTargets(
    args,
    hostsOf(remotes.value),
    record.forges.map(({ host }) => host),
  );
  if (!named.ok) return named;
  const deadline = AbortSignal.timeout(VERIFY_MS);
  const targets = distinct([...remotes.value, ...named.value]);
  // One reader for each host, so gh is asked for its token once.
  const readers = new Map(
    record.forges
      .filter(({ host }) => hostsOf(targets).includes(host))
      .map(({ host, apiBase }) => {
        const token = forgeToken(host, record.programs, cwd, env, toStderr);
        return [host, githubReader(apiBase, token, deadline)];
      }),
  );
  return unmanagedProblem(targets, (host) => readers.get(host));
}

/** The tool to start, once nothing stands against the run. */
async function admitted(
  run: LocalRun,
  place: Place,
  say: (line: string) => void,
): Promise<Outcome<InstalledTool>> {
  if (process.env[MANAGED_MARK] !== undefined)
    return refuse(
      "effect-forbidden",
      "a managed worker proposes and starts no local run",
    );
  const installed = readInstalled(place);
  if (!installed.ok) return installed;
  const problem = operationProblem(installed.value.manifest, OPERATION);
  if (problem !== undefined) return problem;
  const tool = toolOf(installed.value, run.tool);
  if (!tool.ok) return tool;
  for (const drift of driftedTools(installed.value))
    say(`${drift.reason}; managed work would be refused`);
  const unproven = await checkoutProblem(
    installed.value,
    run.args,
    place.caller.cwd,
    process.env,
  );
  return unproven ?? tool;
}

/** Starts the tool on the skill and waits for it; the tool's exit code, or why it has none. */
function runTool(
  run: LocalRun,
  tool: InstalledTool,
  cwd: string,
  isRequest: boolean,
): Promise<Outcome<number>> {
  const interactive = !isRequest && process.stdin.isTTY === true;
  const args = TOOLS[tool.id].skill({
    skill: WORKFLOWS[run.workflow].skill,
    args: run.args,
    pluginRoot: tool.pluginRoot,
    interactive,
  });
  const child = childProcess.spawn(tool.program, [...args], {
    cwd,
    env: personEnv(process.env),
    shell: false,
    detached: !interactive && process.platform !== "win32",
    // An answer is read from standard output, so the tool may not write there.
    stdio: isRequest ? ["pipe", 2, 2] : "inherit",
  });
  child.stdin?.end();
  return new Promise((resolve) => {
    let escalation: ReturnType<typeof setTimeout> | undefined;
    let bound: ReturnType<typeof setTimeout> | undefined;
    const signal = (stop: NodeJS.Signals): void => {
      try {
        if (
          !interactive &&
          process.platform !== "win32" &&
          child.pid !== undefined
        )
          process.kill(-child.pid, stop);
        else child.kill(stop);
      } catch (error) {
        if (errorName(error) !== "ESRCH")
          toStderr(`cannot signal ${tool.id} (${errorName(error)})`);
      }
    };
    const finish = (outcome: Outcome<number>): void => {
      for (const stop of STOPS) process.off(stop, onStop);
      clearTimeout(escalation);
      clearTimeout(bound);
      resolve(outcome);
    };
    const onStop = (stop: NodeJS.Signals): void => {
      if (interactive) {
        if (stop !== "SIGINT") signal(stop);
        return;
      }
      if (escalation !== undefined) return;
      signal(stop);
      escalation = setTimeout(() => signal("SIGKILL"), 2_000);
      bound = setTimeout(() => {
        child.unref();
        finish(
          refuse("dependency-unavailable", `${tool.id} did not stop in time`),
        );
      }, 3_000);
    };
    for (const stop of STOPS) process.on(stop, onStop);
    child.once("error", (error) =>
      finish(
        refuse(
          "dependency-unavailable",
          `${tool.id} could not be started (${errorName(error)})`,
        ),
      ),
    );
    child.once("exit", (code, endedBy) => {
      if (escalation !== undefined) signal("SIGKILL");
      finish(
        code === null
          ? refuse(
              "dependency-unavailable",
              `${tool.id} was ended by ${endedBy}`,
            )
          : ok(code),
      );
    });
  });
}

/** What became of a run: the tool and its exit code, or a refusal. */
async function outcomeOf(
  run: LocalRun,
  place: Place,
  isRequest: boolean,
): Promise<Outcome<{ tool: ToolId; exitCode: number }>> {
  const tool = await admitted(run, place, toStderr);
  if (!tool.ok) return tool;
  const ended = await runTool(run, tool.value, place.caller.cwd, isRequest);
  return ended.ok ? ok({ tool: tool.value.id, exitCode: ended.value }) : ended;
}

/** The exit code of a run the tool finished: the tool's own code is on standard error, where it cannot be taken for the harness's. */
function finished(tool: string, exitCode: number): number {
  if (exitCode === 0) return EXIT.done;
  toStderr(`${tool} ended with exit code ${exitCode}`);
  return EXIT.refused;
}

function refused(refusal: Refusal): number {
  process.stderr.write(guidance(refusal));
  return exitCodeOf(refusal.code);
}

/** Why the input did not end right after the request, or nothing when it did. */
async function trailingProblem(
  inbox: Inbox,
  until: number,
): Promise<Refusal | undefined> {
  const after = await inbox.next(until - now());
  if (after?.on === "closed") return undefined;
  if (after?.on === "stopped")
    return refuse(
      "dependency-unavailable",
      "a stop signal cancelled the request",
    );
  if (after?.on === "refused") return after.refusal;
  return malformed(
    after === undefined
      ? "the input did not end after the request"
      : "the input holds more than the one request",
  );
}

/** The one request on standard input, which must end after it. */
async function requested(): Promise<
  Outcome<{ id: string; cwd: string; run: LocalRun }>
> {
  const inbox = new Inbox(process.stdin, FRAME_BYTES);
  const until = now() + REQUEST_MS;
  try {
    const arrival = await inbox.next(REQUEST_MS);
    if (arrival?.on === "refused") return arrival.refusal;
    if (arrival?.on === "stopped")
      return refuse(
        "dependency-unavailable",
        "a stop signal cancelled the request",
      );
    if (arrival?.on !== "frame") return malformed("no request came");
    const trailing = await trailingProblem(inbox, until);
    if (trailing !== undefined) return trailing;
    const read = parseJson(arrival.frame.body, REQUEST, "request");
    if (!read.ok) return malformed(`${read.at} is not valid`);
    const { schema: _, id, cwd, ...asked } = read.value;
    const run = enough(asked);
    return run.ok ? ok({ id, cwd, run: run.value }) : run;
  } finally {
    inbox.close();
  }
}

/** Moves to the request's directory, so every rule about the current one is about that. */
function enter(cwd: string, place: Place): Outcome<Place> {
  try {
    process.chdir(cwd);
    return ok({ ...place, caller: { ...place.caller, cwd: process.cwd() } });
  } catch (error) {
    return refuse(
      "invalid-request",
      `the request's directory cannot be entered (${errorName(error)})`,
    );
  }
}

async function answerRequest(place: Place): Promise<number> {
  const write = takeStdout();
  const asked = await requested();
  const there = asked.ok ? enter(asked.value.cwd, place) : asked;
  const outcome =
    asked.ok && there.ok
      ? await outcomeOf(asked.value.run, there.value, true)
      : there;
  const answer = {
    schema: "jig-local-result/v1",
    id: asked.ok ? asked.value.id : null,
    ...(outcome.ok
      ? { ok: true, ...("exitCode" in outcome.value ? outcome.value : {}) }
      : outcome),
  };
  const sent = await write("jig-local-result/v1", JSON.stringify(answer));
  if (!sent.ok) return refused(sent);
  if (!outcome.ok) return refused(outcome);
  return "exitCode" in outcome.value
    ? finished(outcome.value.tool, outcome.value.exitCode)
    : EXIT.defect;
}

/** Runs what the arguments ask for and returns the exit code. */
export async function runLocal(
  args: readonly string[],
  place: Place,
): Promise<number> {
  if (args.length === 1 && args[0] === "--request") return answerRequest(place);
  const run = localRun(args);
  if (!run.ok) return refused(run);
  const outcome = await outcomeOf(run.value, place, false);
  return outcome.ok
    ? finished(outcome.value.tool, outcome.value.exitCode)
    : refused(outcome);
}
