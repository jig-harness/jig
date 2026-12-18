import { parseMs } from "../../shared/time.ts";
import { readFramedResult } from "./framed-result.ts";
import type { LaunchRow } from "./launches.ts";
import { readWaitFor } from "../../shared/pickup-wait-for.ts";

/** A pickup's or follow-up's stored answer, before a reader interprets it. */
export type RecordedResult = "done" | "failed" | "waits";

/** A stored answer as readers interpret it, including a framed human decision. */
export type SessionResult = RecordedResult | "parked";

/**
 * A row's answer as every reader takes it. Storage knows only `done` and
 * `failed`: a `waits` result is kept as `failed` with the time in
 * `result_until`, and a `parked` one, a pass that stopped on the decision it
 * framed for a person, as `failed` with that decision in `result_decision`.
 * A copy of the plugin that knows neither reads a failed pass, which it
 * holds until a person settles it rather than starting it again; this one
 * reads each apart from a failure, launch records written before it knew
 * them included. `failed` stays for a pass that recorded it with no wait and no
 * framed decision, and for a row whose `result_until` is not a time or
 * whose `result_decision` is not a readable decision.
 */
export function asResult(
  value: string | null,
  until: string | null = null,
  decision: string | null = null,
  wait: string | null = null,
): SessionResult | null {
  if (
    value === "failed" &&
    ((until !== null && !Number.isNaN(parseMs(until))) ||
      readWaitFor(wait).condition !== undefined)
  )
    return "waits";
  if (value === "failed" && readFramedResult(decision) !== null)
    return "parked";
  return value === "done" || value === "failed" ? value : null;
}

export function rowResult(
  row: Pick<
    LaunchRow,
    "result" | "result_until" | "result_decision" | "result_wait"
  >,
): SessionResult | null {
  return asResult(
    row.result,
    row.result_until,
    row.result_decision,
    row.result_wait,
  );
}
