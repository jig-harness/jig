import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { currentMs } from "../../../plugin/shared/time.ts";
import { runRooted } from "../../packages/child.ts";
import { sha256 } from "./catalog-ops.ts";
import type { HubModelIndex, Rule } from "./index-types.ts";

/** What one Apalache run must show. */
export type Expectation = "holds" | "violation";
export type CheckKind = "safety" | "fault" | "witness";

export interface CheckSpec {
  readonly rule: string;
  readonly id: string;
  readonly kind: CheckKind;
  readonly model: string;
  readonly modelSha256: string;
  readonly step: string;
  readonly invariant: string;
  readonly maxSteps: number;
  readonly expect: Expectation;
  /** The deliberate fault in words, for a fault check. */
  readonly fault?: string;
}

export interface CheckResult extends CheckSpec {
  readonly outcome: "pass" | "fail";
  readonly reason: string;
  readonly exitCode: number | null;
  readonly ms: number;
  /** How to reproduce this check by hand, relative to the repository root. */
  readonly reproduce: string;
  /** Repository-relative path of the counterexample trace, when one exists. */
  readonly trace?: string;
  readonly traceSha256?: string;
}

/** The checks one rule needs: each safety property holds under the safe driver,
    each seeded fault violates its property, and the witness is violated by a run
    that completes useful work. */
export function planRule(rule: Rule): CheckSpec[] {
  const base = {
    rule: rule.id,
    model: rule.model.path,
    modelSha256: rule.model.sha256,
  };
  const checks: CheckSpec[] = rule.safety.map((property) => ({
    ...base,
    id: `safe-${property}`,
    kind: "safety",
    step: "step",
    invariant: property,
    maxSteps: rule.bounds.maxSteps,
    expect: "holds",
  }));
  for (const fault of rule.faults)
    checks.push({
      ...base,
      id: `fault-${fault.id}`,
      kind: "fault",
      step: fault.step,
      invariant: fault.invariant,
      maxSteps: fault.maxSteps ?? rule.bounds.maxSteps,
      expect: "violation",
      fault: fault.fault,
    });
  checks.push({
    ...base,
    id: "witness-completion",
    kind: "witness",
    step: "step",
    invariant: rule.witness,
    maxSteps: rule.bounds.maxSteps,
    expect: "violation",
  });
  return checks;
}

export function planIndex(
  index: HubModelIndex,
  rules?: ReadonlySet<string>,
): CheckSpec[] {
  return index.rules
    .filter((rule) => rules === undefined || rules.has(rule.id))
    .flatMap(planRule);
}

export interface RunContext {
  readonly root: string;
  readonly index: HubModelIndex;
  /** Directory under the repository root that holds traces and the record. */
  readonly outDir: string;
  readonly env: Record<string, string | undefined>;
  /** `host:port` of a running Apalache server shared by every check. */
  readonly endpoint?: string;
}

export function quintCommand(
  spec: CheckSpec,
  ctx: RunContext,
  trace: string,
): string[] {
  return [
    "bunx",
    "--package",
    `@informalsystems/quint@${ctx.index.tools.quint}`,
    "quint",
    "verify",
    join(ctx.root, spec.model),
    "--backend=apalache",
    `--apalache-version=${ctx.index.tools.apalache}`,
    `--max-steps=${spec.maxSteps}`,
    `--invariant=${spec.invariant}`,
    `--step=${spec.step}`,
    `--out-itf=${trace}`,
    "--verbosity=1",
    ...(ctx.endpoint === undefined
      ? []
      : [`--server-endpoint=${ctx.endpoint}`]),
  ];
}

/** The Quint command a developer runs to reproduce a check by hand, with the
    trace written beside it. */
export function reproduceCommand(
  spec: CheckSpec,
  index: HubModelIndex,
): string {
  return [
    `bunx --package @informalsystems/quint@${index.tools.quint} quint verify ${spec.model}`,
    `--backend=apalache --apalache-version=${index.tools.apalache}`,
    `--max-steps=${spec.maxSteps} --invariant=${spec.invariant} --step=${spec.step}`,
    `--out-itf=${spec.rule}-${spec.id}.itf.json`,
  ].join(" ");
}

interface Verdict {
  readonly outcome: "pass" | "fail";
  readonly reason: string;
}

/** A trace is usable when it parses as ITF and holds at least an initial and one more state. */
export function traceProblem(path: string): string | undefined {
  if (!existsSync(path) || statSync(path).size === 0)
    return "the checker reported a violation but wrote no counterexample trace";
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    const states =
      typeof parsed === "object" && parsed !== null && "states" in parsed
        ? (parsed as { states: unknown }).states
        : undefined;
    if (!Array.isArray(states) || states.length < 2)
      return "the counterexample trace holds fewer than two states";
  } catch {
    return "the counterexample trace is not JSON";
  }
  return undefined;
}

interface Run {
  readonly code: number | null;
  readonly output: string;
  readonly timedOut: boolean;
  readonly reported: boolean;
}

const fail = (reason: string): Verdict => ({ outcome: "fail", reason });

/** Why a run says nothing either way: a timeout, no reported status, a deadlock. */
function inconclusive(run: Run, timeoutMs: number): Verdict | undefined {
  if (run.timedOut)
    return fail(`timed out after ${timeoutMs} ms with no answer`);
  if (!run.reported)
    return fail(
      "the checker ended without a reported status; the run is inconclusive",
    );
  if (/reached a deadlock/.test(run.output))
    return fail(
      "the model reached a deadlock within the bound, so the run is inconclusive",
    );
  return undefined;
}

function judgeHolds(spec: CheckSpec, run: Run, violated: boolean): Verdict {
  if (run.code === 0 && /No violation found/.test(run.output))
    return { outcome: "pass", reason: `holds within ${spec.maxSteps} steps` };
  if (violated)
    return fail(
      `${spec.invariant} is violated by the safe driver; see the trace`,
    );
  return fail(`inconclusive: exit ${run.code}`);
}

function judgeViolation(
  spec: CheckSpec,
  run: Run,
  violated: boolean,
  trace: string,
): Verdict {
  if (run.code === 0 && /No violation found/.test(run.output))
    return fail(
      spec.kind === "witness"
        ? `no run completes useful work within ${spec.maxSteps} steps`
        : `seeded fault not caught: ${spec.invariant} holds within ${spec.maxSteps} steps`,
    );
  if (!violated)
    return fail(
      `inconclusive: exit ${run.code}, no counterexample for ${spec.invariant}`,
    );
  const problem = traceProblem(trace);
  if (problem !== undefined) return fail(problem);
  return {
    outcome: "pass",
    reason:
      spec.kind === "witness"
        ? "a run completes useful work"
        : `${spec.invariant} is violated, as seeded`,
  };
}

/** Judge one run from what Apalache said. An empty or missing trace, a
    deadlock, a timeout or any other end is inconclusive, never a pass. */
export function judge(
  spec: CheckSpec,
  run: Run,
  trace: string,
  timeoutMs: number,
): Verdict {
  const unclear = inconclusive(run, timeoutMs);
  if (unclear !== undefined) return unclear;
  const violated =
    /found a counterexample/.test(run.output) &&
    run.output.includes(`❌ ${spec.invariant}`);
  return spec.expect === "holds"
    ? judgeHolds(spec, run, violated)
    : judgeViolation(spec, run, violated, trace);
}

/** Run one check. The trace lands under `outDir/traces`. */
export async function runCheck(
  spec: CheckSpec,
  ctx: RunContext,
  timeoutMs: number,
): Promise<CheckResult> {
  const traceRel = `${ctx.outDir}/traces/${spec.rule}-${spec.id}.itf.json`;
  const trace = join(ctx.root, traceRel);
  const work = join(ctx.root, ctx.outDir, "work", `${spec.rule}-${spec.id}`);
  mkdirSync(dirname(trace), { recursive: true });
  mkdirSync(work, { recursive: true });
  rmSync(trace, { force: true });
  const command = quintCommand(spec, ctx, trace);
  const started = currentMs();
  const run = await runRooted(command, {
    cwd: work,
    env: ctx.env,
    timeoutSec: Math.ceil(timeoutMs / 1000),
  });
  const ms = currentMs() - started;
  rmSync(work, { recursive: true, force: true });
  const verdict = judge(spec, run, trace, timeoutMs);
  const haveTrace = existsSync(trace) && statSync(trace).size > 0;
  return {
    ...spec,
    ...verdict,
    exitCode: run.reported ? run.code : null,
    ms,
    reproduce: reproduceCommand(spec, ctx.index),
    ...(haveTrace
      ? { trace: traceRel, traceSha256: sha256(readFileSync(trace)) }
      : {}),
  };
}
