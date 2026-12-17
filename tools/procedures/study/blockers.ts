/**
 * What keeps a study from being sealed. Each is found on its own, so that one
 * look at a host says everything that is lacking and not the first thing only.
 */
import type { Examination } from "../examination.ts";
import {
  type Authority,
  currentAuthority,
  type GrantSources,
} from "../grants.ts";
import type { ResolvedProcedure } from "../resolve/types.ts";
import { worstCharge } from "../spend.ts";
import type { Study } from "./study-file.ts";

export interface Blocker {
  kind:
    | "isolation"
    | "inference"
    | "budget"
    | "grader"
    | "procedure"
    | "evidence";
  /** The procedure it keeps from running; `null` when it is the whole study. */
  instance: string | null;
  reason: string;
}

/** Why not even one request fits what the host lets the procedure spend; `null` when one does. */
function budgetProblem({
  limits,
  route: { price, cap },
}: Authority): string | null {
  // The account's cap for one launch bounds a request and does not rule it out.
  const uncapped = { price, cap: { ...cap, perRun: null } };
  const worst = worstCharge(limits.inputTokens, uncapped, limits);
  if (!worst.ok) return worst.failure.reason;
  const most = Math.min(worst.value, cap.perRun ?? worst.value);
  const room = Math.min(limits.procedureMicros, cap.daily);
  return most <= room
    ? null
    : `one request can cost ${most} micro-dollars, and the host allows ${room} for the procedure or the account's day`;
}

/** What a procedure asks for that no grant gives: a reader, an output or a higher ceiling. */
const ungiven = ({ capabilities }: ResolvedProcedure): string[] =>
  capabilities.missing.filter((one) =>
    /^(?:context|output|ceiling):/.test(one),
  );

/** What the host gives a procedure now. */
export function authorityFor(
  { id: instance, repository, capabilities }: ResolvedProcedure,
  grants: GrantSources,
): ReturnType<typeof currentAuthority> {
  const { access, agentProfile, limits } = capabilities.requested;
  return currentAuthority(
    {
      repository,
      instance,
      access,
      limits,
      ...(agentProfile === null ? {} : { profile: agentProfile }),
    },
    grants,
  );
}

function procedureBlockers(
  resolved: ResolvedProcedure,
  grants: GrantSources,
): Blocker[] {
  const { id: instance } = resolved;
  const missing = ungiven(resolved);
  const own: Blocker[] =
    missing.length === 0
      ? []
      : [
          {
            kind: "procedure",
            instance,
            reason: `the host does not allow ${missing.join(", ")}`,
          },
        ];
  const authority = authorityFor(resolved, grants);
  if (!authority.ok)
    return [
      ...own,
      { kind: "inference", instance, reason: authority.failure.reason },
    ];
  const reason = budgetProblem(authority.value);
  return reason === null ? own : [...own, { kind: "budget", instance, reason }];
}

/** Everything that keeps `study` from running over `procedures` on the examined host. */
export function blockersOf(
  { grader }: Study,
  procedures: readonly ResolvedProcedure[],
  { runner }: Examination,
  grants: GrantSources,
): Blocker[] {
  return [
    ...(runner.ok
      ? []
      : [
          {
            kind: "isolation" as const,
            instance: null,
            reason: runner.failure.reason,
          },
        ]),
    ...(grader !== null
      ? []
      : [
          {
            kind: "grader" as const,
            instance: null,
            reason: "study.grader names nobody who will grade the findings",
          },
        ]),
    ...procedures.flatMap((resolved) => procedureBlockers(resolved, grants)),
  ];
}
