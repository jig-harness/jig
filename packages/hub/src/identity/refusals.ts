// Scope: what an identity decision's refusal becomes on the wire.
import { RequestRefusal } from "../server/refusal.ts";
import type { Decision } from "../storage/connection.ts";

type Refused = Extract<Decision, { ok: false }>;

/** The refusals a host can act on keep their code. Everything else means this
 * Hub could not finish the change, so the host must not take it as made. */
export function requestRefusal({ code }: Refused): RequestRefusal {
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
      return new RequestRefusal(code);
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
