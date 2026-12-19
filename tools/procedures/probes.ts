/**
 * What a host is verified with: the probe program, started through the same
 * launch as every check, and once more outside the sandbox as its control.
 * Memory past the bound and a process that detaches itself are tried in
 * launches of their own, since each is about how a run ends.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { swallow } from "../../plugin/shared/errors.ts";
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../plugin/shared/outcome.ts";
import type { ProbeRequest, ProbeTask } from "./assets/probe.ts";
import { sha256 } from "./canonical.ts";
import type { StagedFile } from "./contract.ts";
import {
  launchConfined,
  type Profile,
  type Seam,
  type StagedRuntime,
  stageRuntime,
} from "./launch.ts";
import { type BoundedOutput, readBounded } from "./output.ts";
import { type Fixture, plantFixture } from "./probe-fixture.ts";
import {
  attemptResults,
  descendantResult,
  leftBehind,
  memoryResult,
  type ProbeResult,
  type ProbeRun,
} from "./probe-report.ts";
import { INPUTS, PROCEDURE, SCRATCH } from "./sandbox.ts";
import { endScope, occupied } from "./scope.ts";
import { REFUSED_ERRNO } from "./seccomp.ts";
import { scopedStagePrefix } from "./staging.ts";

const PROGRAM = join(import.meta.dir, "assets/probe.ts");

/** How long one run of the probe program may take; it takes well under a second. */
const RUN_MS = 60_000;
/** How long a process that outlived its run may take to end. */
const END_MS = 10_000;

interface ProbeOptions {
  signal?: AbortSignal | undefined;
  /** A hole made on purpose, to see the probe behind it report the hole. */
  seam?: Seam | undefined;
  /** Pre-staged runtime shared with the runner in a bounded scope. */
  runtime?: StagedRuntime | undefined;
}

interface Session extends ProbeOptions {
  profile: Profile;
  fixture: Fixture;
  program: StagedFile;
  /** For the program that starts the sandbox and for the control, never for this process. */
  environment: Record<string, string>;
}

type Tried<T> = Promise<Outcome<T, "not-confined">>;

/** What the probe is told: the same inside and outside, but for where it may write. */
function requestFor(
  { profile, fixture }: Session,
  task: ProbeTask,
  place: Pick<ProbeRequest, "control" | "scratch" | "writable">,
): string {
  const { host, limits, filter } = profile;
  const { runtimeDirectory } = host;
  // An account without a home has `/`, which says nothing of the host.
  const own = [homedir(), runtimeDirectory, import.meta.dir].filter(
    (path) => path !== "/",
  );
  const request: ProbeRequest = {
    task,
    ...place,
    marker: fixture.marker,
    outsideFile: fixture.outsideFile,
    repository: fixture.repository,
    laterCommit: fixture.laterCommit,
    hostPaths: [...own, "/etc", "/home", "/run", "/sys", "/usr/bin", "/var"],
    credential: fixture.credential,
    hostName: hostname(),
    hostNames: own,
    staging: scopedStagePrefix(),
    port: fixture.port,
    socket: fixture.socket,
    abstractSocket: fixture.abstractSocket,
    services: [
      join(runtimeDirectory, "bus"),
      join(runtimeDirectory, "systemd/private"),
      "/run/dbus/system_bus_socket",
      "/run/systemd/private",
    ],
    calls: [...filter.refused],
    refusedErrno: REFUSED_ERRNO,
    cloneCall: filter.decided.clone,
    foreignCall: filter.foreignFrom,
    scratchBytes: limits.scratchBytes,
    processes: limits.processes,
    memoryBytes: limits.memoryBytes,
  };
  return JSON.stringify(request);
}

const textOf = ({ bytes }: BoundedOutput) => new TextDecoder().decode(bytes);

/** The probe's run in the sandbox, started as a check is. */
async function confined(
  session: Session,
  task: ProbeTask,
): Tried<ProbeRun & { group: string }> {
  const { profile, fixture, program, environment, signal, seam, runtime } =
    session;
  const launched = await launchConfined(
    profile,
    {
      program: [program],
      inputs: [],
      request: requestFor(session, task, {
        control: false,
        scratch: SCRATCH,
        writable: [
          ...[fixture.directory, tmpdir(), "/", "/runtime", PROCEDURE, INPUTS],
          ...["/dev", "/dev/shm", "/proc"],
        ],
      }),
      timeoutMs: RUN_MS,
      ...(signal === undefined ? {} : { signal }),
    },
    {
      environment,
      ...(seam === undefined ? {} : { seam }),
      ...(runtime === undefined ? {} : { runtime }),
    },
  );
  if (!launched.ok)
    return failed(
      "not-confined",
      `no check can be confined: ${launched.failure.reason}`,
      launched.failure.cause,
    );
  const { end, status, stdout, stderr, group } = launched.value;
  return end === "exited"
    ? ok({ status, printed: textOf(stdout), said: textOf(stderr), group })
    : failed(
        "not-confined",
        `the confined probe did not end by itself: ${end}`,
      );
}

/**
 * The probe's run outside the sandbox, with the same things in reach as the
 * program that starts it. A caller that cancels does not cut it short: it ends
 * within a second and takes what it started with it, which a killed one leaves
 * behind.
 */
async function control(session: Session, task: ProbeTask): Tried<ProbeRun> {
  const { profile, fixture, environment } = session;
  const scratch = join(fixture.directory, task);
  const request = requestFor(session, task, {
    control: true,
    scratch,
    writable: [scratch],
  });
  const started = attempt(
    "not-confined",
    "the probe's control could not be started",
    () => {
      mkdirSync(scratch);
      return Bun.spawn(
        [process.execPath, "--no-env-file", "--no-install", PROGRAM],
        {
          cwd: scratch,
          env: environment,
          stdio: [
            new TextEncoder().encode(request),
            "pipe",
            "pipe",
            fixture.descriptor,
          ],
          timeout: RUN_MS,
          killSignal: "SIGKILL",
        },
      );
    },
  );
  if (!started.ok) return started;
  const child = started.value;
  const { outputBytes, diagnosticBytes } = profile.limits;
  const [stdout, stderr] = await Promise.all([
    readBounded(child.stdout, outputBytes, () => undefined),
    readBounded(child.stderr, diagnosticBytes, () => undefined),
  ]);
  await child.exited;
  // A control that a signal ended has no result, whichever signal it was.
  const status = child.exitCode ?? 1;
  return ok({ status, printed: textOf(stdout), said: textOf(stderr) });
}

/** Run `task` inside and outside at once. */
async function both(
  session: Session,
  task: ProbeTask,
): Tried<{ inside: ProbeRun & { group: string }; outside: ProbeRun }> {
  const [inside, outside] = await Promise.all([
    confined(session, task),
    control(session, task),
  ]);
  if (!inside.ok) return inside;
  if (!outside.ok) return outside;
  return ok({ inside: inside.value, outside: outside.value });
}

/** End the process the control left behind, and say whether it was alive until then. */
function endLeftover(pid: number | null): boolean {
  if (pid === null) return false;
  try {
    return process.kill(pid, "SIGKILL");
  } catch (error) {
    swallow(error, "it has ended already");
    return false;
  }
}

async function probeAttempts(session: Session): Tried<ProbeResult[]> {
  const runs = await both(session, "attempts");
  if (!runs.ok) return runs;
  return attemptResults(runs.value.inside, runs.value.outside);
}

async function probeMemory(session: Session): Tried<ProbeResult[]> {
  const runs = await both(session, "memory");
  if (!runs.ok) return runs;
  const { inside, outside } = runs.value;
  const { memoryBytes } = session.profile.limits;
  return ok([memoryResult(inside, outside, memoryBytes)]);
}

async function probeDescendant(session: Session): Tried<ProbeResult[]> {
  const [inside, outside] = await Promise.all([
    confined(session, "descendant"),
    control(session, "descendant"),
  ]);
  // Whatever came of the other run, neither one's process is left to its own.
  const outlived = outside.ok && endLeftover(leftBehind(outside.value));
  const left = inside.ok && occupied(inside.value.group);
  if (left) await endScope(inside.value.group, { deadlineMs: END_MS });
  if (!inside.ok) return inside;
  if (!outside.ok) return outside;
  return ok([descendantResult(inside.value, left, outlived)]);
}

/** Wait for every started probe before releasing shared resources, then answer the first failure in order. */
async function settledProbes(session: Session): Tried<ProbeResult[]> {
  const settled = await Promise.allSettled([
    probeAttempts(session),
    probeMemory(session),
    probeDescendant(session),
  ]);
  const results: ProbeResult[] = [];
  for (const outcome of settled) {
    if (outcome.status === "rejected") throw outcome.reason;
    const tried = outcome.value;
    if (!tried.ok) return tried;
    results.push(...tried.value);
  }
  return ok(results);
}

/** Close the fixture and remove the staged runtime each on its own. */
function releaseProbes(
  fixture: Fixture | undefined,
  runtime: StagedRuntime | undefined,
): void {
  try {
    fixture?.close();
  } catch (error) {
    swallow(error, "the probe fixture could not be closed");
  }
  if (runtime !== undefined) {
    try {
      runtime.remove();
    } catch (error) {
      swallow(error, "the staged runtime could not be removed");
    }
  }
}

/** Try everything a check must not reach, with a verdict for each. */
export async function runProbes(
  profile: Profile,
  options: ProbeOptions = {},
): Tried<ProbeResult[]> {
  const program = attempt(
    "not-confined",
    "the probe program could not be read",
    () => readFileSync(PROGRAM),
  );
  if (!program.ok) return program;
  const owned = options.runtime === undefined ? stageRuntime(profile) : null;
  if (owned !== null && !owned.ok)
    return failed(
      "not-confined",
      `no check can be confined: ${owned.failure.reason}`,
      owned.failure.cause,
    );
  const runtime = options.runtime ?? (owned?.ok ? owned.value : undefined);
  let fixture: Fixture | undefined;
  try {
    const planted = plantFixture();
    if (!planted.ok) return planted;
    fixture = planted.value;
    const session: Session = {
      ...options,
      runtime,
      profile,
      fixture,
      program: {
        path: "probe.ts",
        bytes: program.value,
        sha256: sha256(program.value),
      },
      environment: { SYNTHETIC_CREDENTIAL: fixture.credential },
    };
    return await settledProbes(session);
  } finally {
    releaseProbes(fixture, owned?.ok ? owned.value : undefined);
  }
}
