// Scope: the host admission a launch on a named user's seat is bound to. The
// dispatcher evaluates the repository and stage policy, the host and the
// user's grant, and hands the result of its admission to the one harness
// process it starts for that attempt. The harness starts nothing on the seat
// unless that record names this order and the grant covers the order's whole
// deadline, so enabling the route alone admits no work.
import { ANTIGRAVITY_PROFILE_ENV } from "./antigravity.ts";
import type { Order } from "./protocol.ts";
import { type Refusal, refuse } from "./refusal.ts";
import { closed, literal, parseJson, text, whole } from "./shape.ts";

/** The admission of one attempt, as JSON. Never passed on to the agent. */
export const ANTIGRAVITY_ADMISSION_ENV = "JIG_ANTIGRAVITY_ADMISSION";

const NAMED = text(/\S/);

const ADMISSION = closed({
  schema: literal("jig-antigravity-admission/v1"),
  workId: NAMED,
  attempt: whole(1),
  repo: NAMED,
  stage: NAMED,
  model: NAMED,
  billingRoute: literal("personal-seat"),
  opaqueSeatHandle: NAMED,
  profileDir: NAMED,
  seatGrantRevision: whole(1),
  grantExpiresAtMs: whole(1),
});

/** Why this order may not run on the named seat at `atMs`, or `undefined` when the host admitted it. */
export function admissionProblem(
  order: Order,
  env: Readonly<Record<string, string | undefined>>,
  atMs: number,
): Refusal | undefined {
  const given = env[ANTIGRAVITY_ADMISSION_ENV];
  if (given === undefined || given === "")
    return refuse(
      "authority-unverified",
      `no host admission for this attempt (${ANTIGRAVITY_ADMISSION_ENV}); the dispatcher admits a named-seat workload before it starts the harness`,
    );
  const read = parseJson(given, ADMISSION, "the host admission");
  if (!read.ok)
    return refuse(
      "authority-unverified",
      `the host admission cannot be used: ${read.at}`,
    );
  const admission = read.value;
  const { workId, attempt, repo, execution } = order.payload;
  const asked = {
    workId,
    attempt,
    repo,
    stage: order.kind,
    model: execution.model,
    profileDir: env[ANTIGRAVITY_PROFILE_ENV],
  };
  const other = (Object.keys(asked) as (keyof typeof asked)[]).find(
    (key) => admission[key] !== asked[key],
  );
  if (other !== undefined)
    return refuse(
      "authority-unverified",
      `the host admission is for another ${other} than the order's`,
    );
  if (admission.grantExpiresAtMs <= atMs)
    return refuse(
      "authority-unverified",
      "the named user's seat grant has expired; the workload waits for a new grant",
    );
  // The deadline ends the agent, so a run inside the grant cannot outlast it.
  return admission.grantExpiresAtMs < execution.deadlineAtMs
    ? refuse(
        "authority-unverified",
        "the named user's seat grant ends before the order's deadline",
      )
    : undefined;
}
