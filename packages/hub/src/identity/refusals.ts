// Scope: what an identity decision's refusal becomes on the wire.
import type { ViewerFailure, ViewerResult } from "../core/viewer/ports.ts";
import { isRefusalCode, RequestRefusal } from "../server/refusal.ts";
import type { Decision } from "../storage/connection.ts";

type Refused = Extract<Decision, { ok: false }>;

/** The refusals a host can act on keep their code. Everything else means this
 * Hub could not finish the change, so the host must not take it as made. */
function requestRefusal({ code }: Refused): RequestRefusal {
  switch (code) {
    case "busy":
      return new RequestRefusal("hub-busy", 1_000);
    case "rate-limited":
      return new RequestRefusal("rate-limited", 60_000);
    case "not-found":
    case "outside-scope":
    case "host-conflict":
    case "credential-revoked":
    case "incarnation-fenced":
    case "key-reused":
    case "reconciliation-proof-invalid":
      return new RequestRefusal(code);
    case "combination-refused":
      return new RequestRefusal("version-incompatible");
    default:
      return new RequestRefusal("recovery-paused", 2_000);
  }
}

export function accepted<Result extends Decision>(
  result: Result,
): Extract<Result, { ok: true }> {
  if (!result.ok) throw requestRefusal(result);
  return result as Extract<Result, { ok: true }>;
}

/** A viewer decision's refusal as the listener answers it. */
export function viewerRefusal({
  code,
  reason,
  retryMs,
  choices,
}: ViewerFailure) {
  if (!isRefusalCode(code)) return new RequestRefusal("internal-defect");
  return new RequestRefusal(
    code,
    code === "hub-busy" ? 1_000 : retryMs,
    undefined,
    code === "budget-exhausted" ||
      code === "work-stopped" ||
      code === "hub-busy" ||
      code === "payload-too-large" ||
      choices
      ? reason
      : undefined,
  );
}

export function viewerValue<T>(result: ViewerResult<T>): T {
  if (!result.ok) throw viewerRefusal(result);
  return result.value;
}
