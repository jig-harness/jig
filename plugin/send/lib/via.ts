/**
 * What carried a send to `jig send`, from `JIG_SEND_VIA`: `hub` when the
 * dashboard's act route ran it (`dispatch/lib/dashboard-acts.ts`), which
 * marks the answer record it writes (`shared/decisions/answer-record.ts`).
 * Any other value, or none, marks nothing.
 */

/** The variable the act route sets on the `jig send` it runs. */
export const VIA_VARIABLE = "JIG_SEND_VIA";

/** `hub` when the act route ran this send; `undefined` otherwise. */
export function sendVia(): "hub" | undefined {
  return process.env[VIA_VARIABLE] === "hub" ? "hub" : undefined;
}
