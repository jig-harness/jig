// Scope: `jig run`: one workflow of the installed plugin, in the current
// checkout, with the person's own credentials and no hub. It starts only when
// the installed program is the released one and every repository it can be seen
// to write to, the checkout's, the configuration's and the arguments', is
// proven unmanaged. A plugin or a tool that is not the tested one is said, and
// does not stop it. A skill asks the same thing with one JSON request on
// standard input and reads one JSON answer.
import childProcess from "node:child_process";
import { isAbsolute } from "node:path";
import {
  type Environment,
  MANAGED_MARK,
  personEnv,
  redirectingName,
} from "../agent-env.ts";
import { FRAME_BYTES } from "../frames.ts";
import { Inbox, STOPS } from "../inbox.ts";
import {
  driftedTools,
  type Installed,
  type Place,
  programProblem,
  readInstalled,
} from "../installed.ts";
import { operationProblem } from "../manifest.ts";
import type { InstalledTool } from "../record.ts";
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
} from "../refusal.ts";
import {
  closed,
  listOf,
  literal,
  oneOf,
  parseJson,
  text,
  that,
} from "../shape.ts";
import { takeStdout } from "../stdout.ts";
import { now } from "../time.ts";
import { TOOL_IDS, TOOLS, type ToolId } from "../tools.ts";
import { type Admission, unmanagedProblem } from "./admission.ts";
import {
  GITHUB,
  GITHUB_API,
  githubAs,
  githubToken,
  machineTransport,
} from "./github.ts";
import { operatorRegistries } from "./registries.ts";
import { runTargets } from "./run-targets.ts";
import { WORKFLOW_NAMES, type WorkflowName, WORKFLOWS } from "./workflows.ts";

/** What to run and with which tool; the first installed tool when none is named. */
interface LocalRun {
  readonly workflow: WorkflowName;
  readonly args: readonly string[];
  readonly tool?: ToolId;
}

const OPERATION = "local.unmanaged.run";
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

/** The tool to start: the one named, or the first that can run a skill. */
function toolOf(
  { record }: Installed,
  named: ToolId | undefined,
): Outcome<InstalledTool> {
  const tool =
    named === undefined
      ? (record.tools.find(({ id }) => TOOLS[id].skill !== undefined) ??
        record.tools[0])
      : record.tools.find((entry) => entry.id === named);
  if (tool === undefined)
    return incompatible(
      `${named ?? "an agent tool"} is not installed with this harness`,
    );
  return TOOLS[tool.id].skill === undefined
    ? refuse(
        "effect-forbidden",
        `${tool.id} skill runs are refused until a run can be held to the installed plugin`,
      )
    : (programProblem(tool.program, tool.id) ?? ok(tool));
}

/** What the proof reads with: the operator's registries and the person's own credential, for the public API only. */
function admissionFor(
  { record }: Installed,
  place: Place,
  env: Environment,
): Outcome<Admission> {
  const forge = record.forges.find(({ host }) => host === GITHUB);
  if (forge?.apiBase.replace(/\/$/, "") !== GITHUB_API)
    return refuse(
      "authority-unverified",
      `the installation record does not name ${GITHUB_API} for ${GITHUB}, the one address a credential may go to`,
    );
  const registries = operatorRegistries(place);
  if (!registries.ok) return registries;
  const read = githubToken(record.programs, place.caller.cwd, env);
  return "token" in read
    ? ok({
        github: githubAs(read.token, machineTransport()),
        registries: registries.value,
      })
    : refuse(
        "authority-unverified",
        `there is no GitHub credential to ask with: ${read.missing}`,
      );
}

/** Why what the run writes to is not proven unmanaged, or nothing when it is. */
async function targetsProblem(
  run: LocalRun,
  tool: ToolId,
  installed: Installed,
  place: Place,
): Promise<Refusal | undefined> {
  const redirecting = redirectingName(process.env);
  if (redirecting !== undefined)
    return refuse(
      "authority-unverified",
      `${redirecting} is set, which sends the work somewhere else than this checkout says; start the run without it, and take it out of the shell's startup file if it is set there`,
    );
  const env = personEnv(process.env);
  const seen = () =>
    runTargets({
      git: installed.record.programs.git,
      settings: TOOLS[tool].settings,
      args: run.args,
      cwd: place.caller.cwd,
      env,
    });
  const before = seen();
  if (!before.ok) return before;
  const unproven = await unmanagedProblem(before.value, () =>
    admissionFor(installed, place, env),
  );
  if (unproven !== undefined) return unproven;
  // The proof took its time; what it was made for must still be what is there.
  const after = seen();
  if (!after.ok) return after;
  return Bun.deepEquals(after.value, before.value)
    ? undefined
    : refuse(
        "authority-unverified",
        "what this run writes to changed while it was being proven; start it again",
      );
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
  const unproven = await targetsProblem(
    run,
    tool.value.id,
    installed.value,
    place,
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
  const args = TOOLS[tool.id].skill?.({
    skill: WORKFLOWS[run.workflow].skill,
    args: run.args,
    pluginRoot: tool.pluginRoot,
    interactive,
  });
  if (args === undefined)
    return Promise.resolve(
      refuse("internal-defect", `${tool.id} has no way to run a skill`),
    );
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

/** The tool that ran, and its own exit code. */
interface Ended {
  readonly tool: ToolId;
  readonly exitCode: number;
}

const CANCELLED = refuse(
  "dependency-unavailable",
  "a stop signal cancelled the request",
);

/** `work`, or the refusal as soon as a signal asks the harness to stop. */
async function untilStopped<T>(work: Promise<Outcome<T>>): Promise<Outcome<T>> {
  const { promise: stopped, resolve } = Promise.withResolvers<Refusal>();
  const onStop = (): void => resolve(CANCELLED);
  for (const stop of STOPS) process.on(stop, onStop);
  try {
    const first = await Promise.race([work, stopped]);
    if (!first.ok) return first;
    // A signal that came while git was waited for is only heard a turn later.
    const heard = new Promise<typeof first>((settle) =>
      setImmediate(() => settle(first)),
    );
    return await Promise.race([stopped, heard]);
  } finally {
    for (const stop of STOPS) process.off(stop, onStop);
  }
}

/** What became of a run: the tool and its exit code, or a refusal. */
async function outcomeOf(
  run: LocalRun,
  place: Place,
  isRequest: boolean,
): Promise<Outcome<Ended>> {
  const tool = await untilStopped(admitted(run, place, toStderr));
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
  if (after?.on === "stopped") return CANCELLED;
  if (after?.on === "refused") return after.refusal;
  return malformed(
    after === undefined
      ? "the input did not end after the request"
      : "the input holds more than the one request",
  );
}

/** What another program asks for: a run, the directory it is for and the request's own name. */
interface LocalRequest {
  readonly id: string;
  readonly cwd: string;
  readonly run: LocalRun;
}

function requestIn(body: string): Outcome<LocalRequest> {
  const read = parseJson(body, REQUEST, "request");
  if (!read.ok) return malformed(`${read.at} is not valid`);
  const { schema: _, id, cwd, ...asked } = read.value;
  const run = enough(asked);
  return run.ok ? ok({ id, cwd, run: run.value }) : run;
}

/** The one request on standard input, which must end after it. */
async function requested(): Promise<Outcome<LocalRequest>> {
  const inbox = new Inbox(process.stdin, FRAME_BYTES);
  const until = now() + REQUEST_MS;
  try {
    const arrival = await inbox.next(REQUEST_MS);
    if (arrival?.on === "refused") return arrival.refusal;
    if (arrival?.on === "stopped") return CANCELLED;
    if (arrival?.on !== "frame") return malformed("no request came");
    const trailing = await trailingProblem(inbox, until);
    if (trailing !== undefined) return trailing;
    return requestIn(arrival.frame.body);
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

/** Does what a request asks for, in the directory it names. */
async function outcomeIn(
  { run, cwd }: LocalRequest,
  place: Place,
): Promise<Outcome<Ended>> {
  const there = enter(cwd, place);
  return there.ok ? outcomeOf(run, there.value, true) : there;
}

async function answerRequest(place: Place): Promise<number> {
  const write = takeStdout();
  const asked = await requested();
  const outcome = asked.ok ? await outcomeIn(asked.value, place) : asked;
  const answer = {
    schema: "jig-local-result/v1",
    id: asked.ok ? asked.value.id : null,
    ...(outcome.ok ? { ok: true, ...outcome.value } : outcome),
  };
  const sent = await write("jig-local-result/v1", JSON.stringify(answer));
  if (!sent.ok) return refused(sent);
  return outcome.ok
    ? finished(outcome.value.tool, outcome.value.exitCode)
    : refused(outcome);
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
