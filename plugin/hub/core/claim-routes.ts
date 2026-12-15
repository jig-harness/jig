/**
 * The claim calls of the host protocol: `claim`, `check`, `renew` and
 * `end`, and what `hello` does for claims
 * ([design/control-plane.md § The host protocol](../../../design/control-plane.md#the-host-protocol)).
 * `host-routes.ts` serves each behind the host credential alone (a watch
 * credential is answered 401) and the request bounds every host call
 * keeps; each call here is held to the repositories the host's approved
 * scope names.
 */
import { ok, type Outcome } from "../../shared/outcome.ts";
import {
  check,
  declare,
  end,
  grant,
  type GrantAnswer,
  renewAll,
  replay,
} from "./claims.ts";
import {
  type ClaimTarget,
  named,
  readAttemptTarget,
  readClaimRequest,
  readEndRequest,
  readHelloClaims,
  readLeases,
} from "./claim-wire.ts";
import { hostJson } from "./host-enrollment.ts";
import { MAX_ATTEMPT } from "./claim-operations.ts";
import type { Authorized } from "./host-operations.ts";
import { readScope, scopeCovers } from "./host-wire.ts";
import { ownerAnswers } from "./owner-routes.ts";
import { repositoryPartition } from "./partitions.ts";
import type { HubPorts } from "./ports.ts";
import { codedResponse } from "./routes.ts";
import type { HubRequest, HubResponse } from "./serving.ts";
import { METRIC } from "./signals.ts";
import type { UnitContext } from "./unit.ts";

type Answer = Promise<Outcome<HubResponse>>;

/** One authenticated host call, as `host-routes.ts` hands it over. */
export interface ClaimCall {
  readonly ports: Pick<HubPorts, "storage" | "observability"> &
    Partial<Pick<HubPorts, "disableRecords">>;
  readonly context: UnitContext;
  readonly request: HubRequest;
  readonly auth: Authorized;
  readonly body: Record<string, unknown>;
}

/** Whether the host's approved scope covers `repository`. */
function covers(auth: Authorized, repository: string): boolean {
  return scopeCovers(auth.scope, repositoryPartition(repository), undefined);
}

/** A refusal with fields beside its code and reason. */
function refusal(
  status: number,
  code: string,
  reason: string,
  fields: Record<string, unknown> = {},
): HubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ error: { code, reason, ...fields } }),
  };
}

const OUTSIDE_SCOPE = () =>
  ok(
    codedResponse(
      403,
      "outside-scope",
      "the claim names a repository outside the approved scope",
    ),
  );

function invalid(call: string, shape: string) {
  return ok(codedResponse(400, `invalid-${call}`, `${call} requires ${shape}`));
}

const TARGET_SHAPE =
  "a repository, a stage (drive, followup or pickup) and its pull request or item";

function countGrant(
  { ports, context, request }: ClaimCall,
  target: ClaimTarget,
  outcome: string,
): void {
  ports.observability.metric(context, {
    name: METRIC.claimGrants,
    value: 1,
    at: request.receivedAt,
    labels: { stage: target.stage, outcome },
  });
}

function grantResponse(
  answer: GrantAnswer,
  target: ClaimTarget,
  now: number,
): HubResponse {
  if (answer.granted)
    return hostJson({
      ...named(target),
      granted: true,
      attempt: answer.attempt,
      leaseUntil: answer.leaseUntil,
    });
  if (answer.code === "quarantine")
    return refusal(
      503,
      "quarantine",
      "the hub grants no new claim until its start-up quarantine ends",
      { until: answer.until, retryMs: Math.max(answer.until - now, 0) },
    );
  if (answer.code === "slots-full")
    return refusal(
      409,
      "slots-full",
      "the host holds as many claims as the free slots its latest hello declared",
    );
  if (answer.code === "attempt-limit")
    return refusal(
      409,
      "attempt-limit",
      `the target's latest attempt is the highest a claim takes (${MAX_ATTEMPT})`,
    );
  return refusal(409, "held", "another claim holds the target", {
    holder: answer.holder,
  });
}

/** `POST /v1/claim`: grants the host the claim on a target. */
export async function claimCall(call: ClaimCall): Answer {
  const { ports, context, request, auth, body } = call;
  const asked = readClaimRequest(body);
  if (asked === null) return invalid("claim", TARGET_SHAPE);
  if (!covers(auth, asked.target.repository)) return OUTSIDE_SCOPE();
  const answer = await grant(ports.storage, context, {
    host: auth.host,
    target: asked.target,
    claim: asked.claim,
    ...(asked.attempt === undefined ? {} : { attempt: asked.attempt }),
    now: request.receivedAt,
  });
  if (!answer.ok) return answer;
  countGrant(
    call,
    asked.target,
    answer.value.granted ? "granted" : answer.value.code,
  );
  return ok(grantResponse(answer.value, asked.target, request.receivedAt));
}

/** `POST /v1/check`: whether the host still holds its claim at an attempt. */
export async function checkCall({
  ports,
  context,
  request,
  auth,
  body,
}: ClaimCall): Answer {
  const target = readAttemptTarget(body);
  if (target === null)
    return invalid("check", `${TARGET_SHAPE}, and an attempt`);
  if (!covers(auth, target.repository)) return OUTSIDE_SCOPE();
  const answer = await check(ports.storage, context, {
    host: auth.host,
    target,
    now: request.receivedAt,
  });
  if (!answer.ok) return answer;
  return ok(
    hostJson({ ...named(target), attempt: target.attempt, ...answer.value }),
  );
}

/**
 * `POST /v1/renew`: renews every lease the host names, one atomic batch per
 * repository partition, and answers each lease's outcome; a lease outside
 * the approved scope is answered `outside-scope` and touches nothing.
 */
export async function renewCall({
  ports,
  context,
  request,
  auth,
  body,
}: ClaimCall): Answer {
  const leases = readLeases(body);
  if (leases === null)
    return invalid(
      "renew",
      "a list of at most 500 leases, each a claim and its attempt",
    );
  const wantsOwners = body.ownerRepositories !== undefined;
  const ownerScope = wantsOwners
    ? readScope({ repositories: body.ownerRepositories, queues: [] })
    : null;
  if (wantsOwners && ownerScope === null)
    return invalid(
      "renew",
      "ownerRepositories to be a list of at most 500 repositories",
    );
  const ownerFields = await renewOwners(
    ports,
    context,
    auth,
    ownerScope?.repositories,
    request.receivedAt,
  );
  if (!ownerFields.ok) return ownerFields;
  const inScope = leases.filter((lease) => covers(auth, lease.repository));
  const renewed = await renewAll(ports.storage, context, {
    host: auth.host,
    leases: inScope,
    now: request.receivedAt,
  });
  let next = 0;
  const counts = new Map<string, number>();
  const answers = leases.map((lease) => {
    const outcome = covers(auth, lease.repository)
      ? (renewed[next++] ?? { outcome: "lost" as const })
      : { outcome: "outside-scope" as const };
    counts.set(outcome.outcome, (counts.get(outcome.outcome) ?? 0) + 1);
    return { ...named(lease), attempt: lease.attempt, ...outcome };
  });
  // One sample per outcome a call met, counting its leases.
  for (const [outcome, value] of counts)
    ports.observability.metric(context, {
      name: METRIC.claimRenewals,
      value,
      at: request.receivedAt,
      labels: { outcome },
    });
  return ok(hostJson({ leases: answers, ...ownerFields.value }));
}

async function renewOwners(
  ports: ClaimCall["ports"],
  context: UnitContext,
  auth: Authorized,
  repositories: readonly string[] | undefined,
  now: number,
): Promise<Outcome<Record<string, unknown>>> {
  if (repositories === undefined || ports.disableRecords === undefined)
    return ok({});
  const renewed = await ownerAnswers(
    { ...ports, disableRecords: ports.disableRecords },
    context,
    auth,
    repositories.filter((repository) => covers(auth, repository)),
    new Set(),
    now,
    "renew",
  );
  return renewed.ok
    ? ok({ ownerLeases: renewed.value, ownerAt: now })
    : renewed;
}

/** `POST /v1/end`: writes the stage's end onto the host's claim. */
export async function endCall({
  ports,
  context,
  request,
  auth,
  body,
}: ClaimCall): Answer {
  const asked = readEndRequest(body);
  if (asked === null)
    return invalid("end", `${TARGET_SHAPE}, an attempt and an end`);
  if (!covers(auth, asked.target.repository)) return OUTSIDE_SCOPE();
  const ended = await end(ports.storage, context, {
    host: auth.host,
    target: asked.target,
    end: asked.end,
    now: request.receivedAt,
  });
  if (!ended.ok) return ended;
  return ended.value
    ? ok(
        hostJson({
          ...named(asked.target),
          attempt: asked.target.attempt,
          ended: true,
        }),
      )
    : ok(
        codedResponse(
          409,
          "not-held",
          "the host holds no claim at that attempt with no end",
        ),
      );
}

/**
 * What a `hello` does for claims, before it answers: sets the free slots
 * the host declares, and restores the claims it replays where the world
 * view backs them. Answers the fields the `hello` answer adds (`claims`,
 * each replayed claim's outcome), a 400 answer where a field does not
 * read, or the storage's failure to set the slots.
 */
export async function helloClaims(
  { ports, context, request, auth, body }: ClaimCall,
  incarnation: string,
): Promise<
  Outcome<{ fields: Record<string, unknown> } | { refused: HubResponse }>
> {
  const asked = readHelloClaims(body);
  if (asked === null)
    return ok({
      refused: codedResponse(
        400,
        "invalid-hello",
        "hello's slots must be a count up to 1000 and its claims at most 100 claims, each with its attempt",
      ),
    });
  if (asked.slots !== null) {
    const declared = await declare(
      ports.storage,
      context,
      auth.host,
      asked.slots,
      request.receivedAt,
    );
    if (!declared.ok) return declared;
  }
  if (asked.replayed.length === 0) return ok({ fields: {} });
  const outcomes = await replay(ports.storage, context, {
    host: auth.host,
    incarnation,
    claims: asked.replayed,
    covers: (repository) => covers(auth, repository),
    now: request.receivedAt,
  });
  const claims = asked.replayed.map((target, index) => {
    const outcome = outcomes[index] ?? "unbacked";
    ports.observability.metric(context, {
      name: METRIC.claimReplays,
      value: 1,
      at: request.receivedAt,
      labels: { stage: target.stage, outcome },
    });
    return { ...named(target), attempt: target.attempt, outcome };
  });
  return ok({ fields: { claims } });
}
