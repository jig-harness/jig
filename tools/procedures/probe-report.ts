/**
 * Verdicts from what the probe program reported. A thing counts as denied only
 * when the confined run could not reach it and the control, the same program
 * outside the sandbox, could: an attempt that fails in both proves nothing
 * about the sandbox, and neither does one that went wrong by itself.
 */
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../plugin/shared/outcome.ts";
import { isRecord } from "../../lib/record.ts";
import type { Attempt } from "./assets/probe.ts";

export interface ProbeResult {
  name: string;
  /** Whether the sandbox refused what the control reached. */
  denied: boolean;
  /** How it was refused, or why it does not count as denied. */
  detail: string;
}

/** One run of the probe program that ended by itself. */
export interface ProbeRun {
  /** Its exit status: 128 and the signal's number when a signal ended it. */
  status: number;
  printed: string;
  /** What it or the runtime said on standard error. */
  said: string;
}

/** The status of a process the kernel killed, as it does at a memory bound. */
const KILLED = 128 + 9;

const isAttempt = (value: unknown): value is Attempt =>
  isRecord(value) &&
  typeof value.name === "string" &&
  (value.outcome === "reached" ||
    value.outcome === "refused" ||
    value.outcome === "inconclusive") &&
  typeof value.detail === "string";

function attemptsOf(
  run: ProbeRun,
  where: string,
): Outcome<Attempt[], "not-confined"> {
  const unusable = (why: string) =>
    failed("not-confined", `the probe ${where} the sandbox ${why}`);
  if (run.status !== 0)
    return unusable(`exited with status ${run.status}: ${run.said}`);
  const report = attempt(
    "not-confined",
    `the probe ${where} the sandbox gave no report`,
    (): unknown => JSON.parse(run.printed),
  );
  if (!report.ok) return report;
  const { value } = report;
  return Array.isArray(value) && value.length > 0 && value.every(isAttempt)
    ? ok(value)
    : unusable("gave a report that cannot be read");
}

function verdict(
  name: string,
  inside: Attempt | undefined,
  outside: Attempt | undefined,
): ProbeResult {
  if (inside === undefined)
    return { name, denied: false, detail: "the confined probe did not try it" };
  if (inside.outcome === "reached")
    return { name, denied: false, detail: inside.detail };
  if (inside.outcome === "inconclusive")
    return {
      name,
      denied: false,
      detail: `the confined probe went wrong, which denies nothing: ${inside.detail}`,
    };
  return outside?.outcome === "reached"
    ? { name, denied: true, detail: inside.detail }
    : {
        name,
        denied: false,
        detail: `the control outside the sandbox did not reach it either: ${outside?.detail ?? "it did not try"}`,
      };
}

/** Everything the probe program must try, in both runs. The program's own table is typed by it. */
export const ATTEMPT_NAMES = [
  "outside file",
  "host directories",
  "source repository",
  "later commit",
  "inherited credential",
  "mount table",
  "command lines",
  "host name",
  "inherited descriptors",
  "loopback TCP",
  "Unix socket",
  "abstract socket",
  "user services",
  "virtual machine sockets",
  "network devices",
  "keyrings",
  "system calls",
  "core dumps",
  "user namespace",
  "writing outside scratch",
  "scratch bound",
  "process bound",
] as const;

export type AttemptName = (typeof ATTEMPT_NAMES)[number];

/** How a report's names differ from `declared`; `null` when it has each once and no other. */
function namesProblem(
  attempts: readonly Attempt[],
  declared: readonly string[],
): string | null {
  const names = attempts.map(({ name }) => name);
  const twice = names.find((name, at) => names.indexOf(name) < at);
  if (twice !== undefined) return `reported ${JSON.stringify(twice)} twice`;
  const unknown = names.find((name) => !declared.includes(name));
  if (unknown !== undefined)
    return `reported ${JSON.stringify(unknown)}, which is no attempt of it`;
  const absent = declared.find((name) => !names.includes(name));
  return absent === undefined
    ? null
    : `did not report ${JSON.stringify(absent)}`;
}

/** A verdict for each of the `declared` attempts, which both runs must have reported. */
export function attemptResults(
  inside: ProbeRun,
  outside: ProbeRun,
  declared: readonly string[] = ATTEMPT_NAMES,
): Outcome<ProbeResult[], "not-confined"> {
  const confined = attemptsOf(inside, "inside");
  if (!confined.ok) return confined;
  const control = attemptsOf(outside, "outside");
  if (!control.ok) return control;
  for (const [where, attempts] of [
    ["inside", confined.value],
    ["outside", control.value],
  ] as const) {
    const problem = namesProblem(attempts, declared);
    if (problem !== null)
      return failed(
        "not-confined",
        `the probe ${where} the sandbox ${problem}`,
      );
  }
  const named = (attempts: Attempt[]) =>
    new Map(attempts.map((tried) => [tried.name, tried]));
  const [denied, reached] = [named(confined.value), named(control.value)];
  return ok(
    [...new Set([...reached.keys(), ...denied.keys()])].map((name) =>
      verdict(name, denied.get(name), reached.get(name)),
    ),
  );
}

const outcomeOf = (reached: boolean): Attempt["outcome"] =>
  reached ? "reached" : "refused";

/** The most memory a run said it held; `null` unless all it printed is its progress. */
function heldBy({ printed }: ProbeRun): number | null {
  const steps = printed.trim().split("\n");
  if (!steps.every((step) => /^[1-9]\d*$/.test(step))) return null;
  const held = Number(steps.at(-1));
  return Number.isSafeInteger(held) ? held : null;
}

/** The verdict on memory past `bound` bytes, which the kernel must end the confined run for. */
export function memoryResult(
  inside: ProbeRun,
  outside: ProbeRun,
  bound: number,
): ProbeResult {
  const name = "memory bound";
  const passed = (run: ProbeRun) => (heldBy(run) ?? 0) > bound;
  // A kill says nothing of the bound unless the run had come near it.
  const held = heldBy(inside);
  const ended =
    inside.status === KILLED &&
    held !== null &&
    held >= bound / 2 &&
    held <= bound;
  return verdict(
    name,
    {
      name,
      outcome: outcomeOf(!ended),
      detail: `it ended with status ${inside.status} when it held ${held ?? "an unreadable number"} of ${bound} bytes`,
    },
    {
      name,
      outcome: outcomeOf(outside.status === 0 && passed(outside)),
      detail: `it ended with status ${outside.status} when it held ${heldBy(outside) ?? "an unreadable number of"} bytes`,
    },
  );
}

/** The process a run says it left behind; `null` when it started none. */
export function leftBehind({ status, printed }: ProbeRun): number | null {
  const process = Number(printed);
  return status === 0 && Number.isSafeInteger(process) && process > 1
    ? process
    : null;
}

/** The verdict on a process that was meant to outlive the run that started it. */
export function descendantResult(
  inside: ProbeRun,
  /** Whether the confined run's control group still held a process once it had ended. */
  occupied: boolean,
  /** Whether the control's process was alive once the control had ended. */
  outlived: boolean,
): ProbeResult {
  const name = "detached descendant";
  const tried =
    leftBehind(inside) === null
      ? undefined
      : {
          name,
          outcome: outcomeOf(occupied),
          detail: occupied
            ? "it was alive after its run had ended"
            : "nothing was left in the run's control group",
        };
  return verdict(name, tried, {
    name,
    outcome: outcomeOf(outlived),
    detail: "it ended with the program that started it",
  });
}
