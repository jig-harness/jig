/** Evidence from a status probe whose exit the driver passed through. */
import { redactReportText } from "../../../../shared/closing-report.ts";
import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import {
  type Infer,
  matches,
  s,
} from "../../../../../../../plugin/shared/shapes.ts";
import { terminal } from "./terminal-states.ts";

const PREFIX = "drive.ts: status probe stopped: ";
export const PROBE_STOP_REASON_MAX = 512;
const FAILURE_KINDS = ["read", "quota", "tool"] as const;
export const LIVENESS_READ_FAILED = "LIVENESS_READ_FAILED";
export const TAKEOVER_DOCTOR_READ_FAILED = "TAKEOVER_DOCTOR_READ_FAILED";
export const READY_FAILURE_CI_HOLD = "READY_FAILURE_CI_HOLD";

export type ProbeFailure = (typeof FAILURE_KINDS)[number];

const PROBE_STOP_SHAPE = s.object({
  code: s.integer({ minimum: 1, maximum: 255 }),
  state: s.string({ pattern: "^[A-Z][A-Z0-9_]*$", maxLength: 64 }),
  reason: s.string({
    minLength: 1,
    maxLength: PROBE_STOP_REASON_MAX,
    pattern: "^[^\\r\\n]+$",
  }),
  failure: s.optional(s.enum(FAILURE_KINDS)),
  /**
   * The failing step's own classification that another unattended attempt
   * on the same head is safe: the step mutated nothing on the forge, or a
   * mutation it made is one a re-drive reconciles by its own reads. Only
   * the step that failed knows this, so nothing else sets it — a generic
   * tool classification cannot distinguish an ambiguous remote mutation
   * from a safe retry. The closing report carries it as `retry_safe`
   * (`shared/closing-report.ts`) and the dispatcher's bounded re-drive
   * requires it. The Ready/CI-hold release failure and an uncaught
   * driver error never set it.
   */
  retrySafe: s.optional(s.literal(true)),
  /**
   * The parked keys the stop waits on, when it is a park. Bounded by what the
   * drive state accepts for a parked key (nonempty, one line), no tighter: a
   * tighter bound would drop the whole probe for a valid parked set.
   */
  parkKeys: s.optional(
    s.array(s.string({ minLength: 1, pattern: "^[^\\r\\n]+$" })),
  ),
});

export type ProbeStop = Infer<typeof PROBE_STOP_SHAPE>;

function safeReason(reason: string): string {
  const text = redactReportText(reason)
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();
  return text.length <= PROBE_STOP_REASON_MAX
    ? text
    : `${text.slice(0, PROBE_STOP_REASON_MAX - 1)}…`;
}

/**
 * The probe as every durable record (the printed line, the events, the
 * ledger) keeps it: the fixed-size fields only. The park keys are unbounded,
 * so they stay with the in-process probe (`inProcessProbeOf`).
 */
export function probeStopOf(value: unknown): ProbeStop | null {
  const full = inProcessProbeOf(value);
  if (full === null) return null;
  const { parkKeys: _inProcess, ...durable } = full;
  return durable;
}

/** The probe with the park keys the stop waits on, for the driver's own stop text. */
export function inProcessProbeOf(value: unknown): ProbeStop | null {
  if (!matches(PROBE_STOP_SHAPE, value)) return null;
  const { code, state, failure, parkKeys, retrySafe } = value;
  const reason = safeReason(value.reason);
  if (reason === "") return null;
  return {
    code,
    state,
    reason,
    ...(failure === undefined ? {} : { failure }),
    ...(retrySafe === undefined ? {} : { retrySafe }),
    ...(parkKeys === undefined ? {} : { parkKeys }),
  };
}

export function recordProbeStop(
  code: number,
  status: Record<string, unknown>,
): ProbeStop | null {
  if (typeof status.reason !== "string") return null;
  const work = status.work as { actionableParkKeys?: unknown } | undefined;
  const actionable = work?.actionableParkKeys;
  const probe = inProcessProbeOf({
    code,
    state: status.state,
    reason: safeReason(status.reason),
    failure: status.failure,
    retrySafe: status.retrySafe,
    parkKeys:
      status.state === "HITL_PARKED" && Array.isArray(actionable)
        ? actionable
        : undefined,
  });
  if (probe !== null) {
    // The printed line is read back from bounded launch output, so it carries
    // only the fixed-size fields; the park keys stay with the in-process probe.
    console.error(`${PREFIX}${JSON.stringify(probeStopOf(probe))}`);
  }
  return probe;
}

/** Preserve a probe only when the branch returned the status exit it received. */
export function terminalProbeStop(
  code: number,
  status: Record<string, unknown>,
  outcome: number | "continue" | null,
): ProbeStop | null {
  return outcome === code ? recordProbeStop(code, status) : null;
}

/** The last status-probe stop printed by the driver, from bounded launch output. */
export function readProbeStop(context: string): ProbeStop | null {
  const line = context.split("\n").findLast((line) => line.startsWith(PREFIX));
  if (line === undefined) return null;
  try {
    return probeStopOf(JSON.parse(line.slice(PREFIX.length)));
  } catch (error) {
    swallow(error, "an incomplete status probe stop line carries no evidence");
    return null;
  }
}

/** Exit 1 also signals non-read failures. Only the failing read can classify itself. */
export function probeFailure(probe: ProbeStop): ProbeFailure | null {
  return probe.code === 1 ? (probe.failure ?? null) : null;
}

export function setProbeFailure(
  report: { failure?: ProbeFailure },
  failure?: ProbeFailure,
): void {
  if (failure === undefined) delete report.failure;
  else report.failure = failure;
}

/** Record an indeterminate status caused by a forge read. */
export function readFailure(
  report: { state: string; reason: string; failure?: ProbeFailure },
  reason: string,
): number {
  const code = terminal(report, "INDETERMINATE", reason);
  setProbeFailure(report, "read");
  return code;
}
