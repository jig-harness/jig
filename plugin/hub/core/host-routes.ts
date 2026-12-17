import { dropped } from "../../shared/dropped.ts";
import { attempt, ok, type Outcome } from "../../shared/outcome.ts";
import {
  BUDGET_COUNTS_CAPABILITY,
  type BudgetCounts,
  budgetCounts,
} from "./budget-counts.ts";
import {
  checkCall,
  type ClaimCall,
  claimCall,
  endCall,
  helloClaims,
  renewCall,
} from "./claim-routes.ts";
import { CLAIMS_CAPABILITY } from "./claim-wire.ts";
import { hashText, type HostIdentity } from "./host-crypto.ts";
import { PROJECTION_KINDS } from "./feed-fold.ts";
import { rebuildHostProjections } from "./feed-operations.ts";
import {
  directory,
  hostJson,
  pollJoin,
  startJoin,
  useJoin,
} from "./host-enrollment.ts";
import {
  authenticateHost,
  type Authorized,
  listHosts,
  offerRotation,
  promoteHostCredential,
  readCheckpoint,
  writeReport,
} from "./host-operations.ts";
import {
  asObject,
  CREDENTIAL_MS,
  DRIVE_POLLS_CAPABILITY,
  DRIVE_POLLS_KIND,
  LINE_PART_CAPABILITY,
  LINEAR_QUEUES_CAPABILITY,
  OWNER_LEASES_CAPABILITY,
  linearTeamOf,
  linearTeams,
  readHello,
  readReport,
  type ReportRecord,
  REPORT_BUSY_CODE,
  REPORT_BYTES,
  ROTATE_MS,
  VERSION_SKEW_MS,
} from "./host-wire.ts";
import { ownerAnswers, ownerHello } from "./owner-routes.ts";
import { hostPartition } from "./partitions.ts";
import type { HubPorts } from "./ports.ts";
import { codedResponse } from "./routes.ts";
import { METRIC } from "./signals.ts";
import type { HubRequest, HubResponse, RequestHandler } from "./serving.ts";
import type { UnitContext } from "./unit.ts";

type HostPorts = Pick<HubPorts, "storage" | "observability"> &
  Partial<Pick<HubPorts, "clock" | "disableRecords" | "changes">>;
type Answer = Promise<Outcome<HubResponse>>;
const AUTH_FAILURE = "a live host credential is required";
const REPORT_RETRY_MS = 250;

function bodyOf(request: HubRequest): Record<string, unknown> | null {
  const value = attempt(
    "invalid-body",
    "expected a JSON object request",
    (): unknown =>
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(request.body),
      ),
  );
  return value.ok ? asObject(value.value) : null;
}

interface HostOptions {
  readonly ports: HostPorts;
  /** Ports for authenticating `read`, when they should not wait on a busy write lock the way `ports` may. */
  readonly readAuthPorts?: HostPorts;
  readonly identity: HostIdentity;
  readonly releaseAt: number;
  /** The world view's `read` (`world-host-read.ts`), which the watch credential may call too, for pull requests only. */
  readonly readWorld?: HostCall;
  /** Whether `read` answers Linear queue rows and teams: the hub serves a Linear queue. */
  readonly linearQueues?: boolean;
  /** The change feed (`changes.ts`), which the watch credential may call too. */
  readonly changes?: HostCall;
  /** The hub's `health` (`health.ts`), which the watch credential may call too. */
  readonly health?: (context: UnitContext) => Answer;
}

type HostCall = (
  context: UnitContext,
  auth: Authorized,
  body: Record<string, unknown>,
) => Answer;

interface AuthContext extends HostOptions {
  readonly context: UnitContext;
  readonly request: HubRequest;
  readonly auth: Authorized;
  readonly bearer: string;
  readonly body: Record<string, unknown>;
}

/**
 * How many enrolled hosts share each budget `auth`'s host reads, from the
 * approved scopes alone; `null` when the directory does not read, so the
 * answer leaves the counts out and the host reads as a host of a hub
 * without them does.
 */
async function budgetsFor(
  ports: HostPorts,
  context: UnitContext,
  auth: Authorized,
  at: number,
): Promise<BudgetCounts | null> {
  const hosts = await directory(ports.storage, context)(listHosts, null);
  if (hosts.ok) return budgetCounts(auth.host, auth.scope, hosts.value);
  ports.observability.event(context, {
    name: "hub.hello.budgets-unread",
    at,
    code: hosts.failure.code,
    fields: { host: auth.host },
  });
  return null;
}

/** Capabilities a hub's `hello` answer advertises beside base reports. */
function capabilitiesOf(
  budgets: BudgetCounts | null,
  readWorld: HostCall | undefined,
  linearQueues: boolean | undefined,
  changes: HostCall | undefined,
  owners: boolean,
): string[] {
  return [
    "report-v1",
    DRIVE_POLLS_CAPABILITY,
    LINE_PART_CAPABILITY,
    CLAIMS_CAPABILITY,
    ...(owners ? [OWNER_LEASES_CAPABILITY] : []),
    ...(budgets ? [BUDGET_COUNTS_CAPABILITY] : []),
    ...(readWorld ? ["read-v1"] : []),
    ...(readWorld && linearQueues === true ? [LINEAR_QUEUES_CAPABILITY] : []),
    ...(changes ? ["changes-v1"] : []),
  ];
}

async function hello({
  ports,
  identity,
  releaseAt,
  context,
  request,
  auth,
  bearer,
  body,
  readWorld,
  linearQueues,
  changes,
}: AuthContext): Answer {
  const value = readHello(body);
  if (!value)
    return ok(
      codedResponse(
        400,
        "invalid-hello",
        "hello requires an incarnation, version and scope",
      ),
    );
  if (Math.abs(releaseAt - value.releaseAt) > VERSION_SKEW_MS)
    return ok(
      codedResponse(
        409,
        "incompatible-version",
        "the host and hub releases are more than 60 days apart",
      ),
    );
  const claims = await helloClaims(
    { ports, context, request, auth, body },
    value.incarnation,
  );
  if (!claims.ok) return claims;
  if ("refused" in claims.value) return ok(claims.value.refused);
  const checkpoint = await ports.storage.run(
    context,
    hostPartition(auth.host),
    readCheckpoint,
    { incarnation: value.incarnation },
  );
  if (!checkpoint.ok) return checkpoint;
  const budgets = await budgetsFor(ports, context, auth, request.receivedAt);
  const repositories = value.repositories.filter((repo) =>
    auth.scope.repositories.includes(repo),
  );
  const ownership = await helloOwnership(
    ports,
    context,
    auth,
    repositories,
    value.ownerClaims,
    request.receivedAt,
  );
  if (!ownership.ok) return ownership;
  const approvedTeams = new Set(linearTeams(auth.scope));
  const result = {
    host: auth.host,
    capabilities: capabilitiesOf(
      budgets,
      readWorld,
      linearQueues,
      changes,
      ports.disableRecords !== undefined,
    ),
    repositories,
    queues: value.queues.filter((queue) => {
      if (auth.scope.queues.includes(queue)) return true;
      const team = linearTeamOf(queue);
      return team !== null && approvedTeams.has(team);
    }),
    knownIncarnation: checkpoint.value !== null,
    acknowledgement: checkpoint.value ?? 0,
    ...(budgets ? { budgets } : {}),
    ...claims.value.fields,
    ...ownership.value,
  };
  if (auth.expiresAt - request.receivedAt > ROTATE_MS)
    return ok(hostJson(result));
  const credential = await identity.rotate(bearer);
  const expiresAt = await directory(ports.storage, context)(offerRotation, {
    host: auth.host,
    currentHash: await hashText(bearer),
    nextHash: await hashText(credential),
    expiresAt: request.receivedAt + CREDENTIAL_MS,
    now: request.receivedAt,
  });
  if (!expiresAt.ok) return expiresAt;
  return expiresAt.value !== null
    ? ok(hostJson({ ...result, credential, expiresAt: expiresAt.value }))
    : ok(codedResponse(401, "invalid-credential", AUTH_FAILURE));
}

async function helloOwnership(
  ports: HostPorts,
  context: UnitContext,
  auth: Authorized,
  repositories: readonly string[],
  ownerClaims: NonNullable<ReturnType<typeof readHello>>["ownerClaims"],
  now: number,
): Promise<Outcome<Record<string, unknown>>> {
  if (ports.disableRecords === undefined) return ok({});
  const ownerPorts = { ...ports, disableRecords: ports.disableRecords };
  const challenges = await ownerHello(
    ownerPorts,
    context,
    auth,
    ownerClaims,
    now,
  );
  if (!challenges.ok) return challenges;
  const candidates = new Set(
    ownerClaims?.repositories
      .filter((row) => row.local)
      .map((row) => row.repository),
  );
  const leases = await ownerAnswers(
    ownerPorts,
    context,
    auth,
    repositories,
    candidates,
    now,
    "hello",
    ownerClaims !== undefined,
  );
  if (!leases.ok) return leases;
  return ok({
    ownerLeases: leases.value,
    ownerAt: now,
    ownerChallenges: challenges.value,
  });
}

async function report({
  ports,
  context,
  request,
  auth,
  body,
}: AuthContext): Answer {
  const page = readReport(body);
  if (!page)
    return ok(
      codedResponse(
        400,
        "invalid-report",
        "report needs an incarnation and an ordered, bounded page",
      ),
    );
  if (
    page.records.some(
      (record) => !auth.scope.repositories.includes(record.repository),
    )
  )
    return ok(
      codedResponse(
        403,
        "outside-scope",
        "the report includes a repository outside the approved scope",
      ),
    );
  const saved = await ports.storage.run(
    context,
    hostPartition(auth.host),
    writeReport,
    {
      ...page,
      now: request.receivedAt,
    },
  );
  if (!saved.ok) return saved;
  if (!saved.value.stale) countSavedPolls(ports, context, auth.host, page);
  if (saved.value.stale)
    return ok(
      codedResponse(409, "stale-report", "a newer revision is already stored"),
    );
  for (const line of saved.value.skipped ?? [])
    ports.observability.event(context, {
      name: "hub.report.line-skipped",
      at: request.receivedAt,
      code: "line-too-large",
      fields: { host: auth.host, ...line },
    });
  const { acknowledgement, refused = [] } = saved.value;
  for (const { reason, ...line } of refused)
    ports.observability.event(context, {
      name: "hub.report.line-refused",
      at: request.receivedAt,
      code: reason,
      fields: { host: auth.host, ...line },
    });
  // Refresh per-repository projections for the records this report changed.
  // Projections are a rebuildable cache, so a busy store never fails the report.
  const projectionRepos = [
    ...new Set(
      page.records
        .filter((record) => PROJECTION_KINDS.has(record.kind))
        .map((record) => record.repository),
    ),
  ];
  if (projectionRepos.length > 0) {
    const rebuilt = await ports.storage.run(
      context,
      hostPartition(auth.host),
      rebuildHostProjections,
      {
        host: auth.host,
        incarnation: page.incarnation,
        repositories: projectionRepos,
        now: request.receivedAt,
      },
    );
    if (!rebuilt.ok)
      dropped(
        rebuilt.failure.cause ?? rebuilt.failure,
        `hub feed projection refresh skipped after report (${rebuilt.failure.code}: ${rebuilt.failure.reason})`,
      );
  }
  if (page.records.length > 0) ports.changes?.moved([hostPartition(auth.host)]);
  // A host stages a refused generation's line again; an older one ignores the list.
  return ok(
    hostJson(
      refused.length > 0 ? { acknowledgement, refused } : { acknowledgement },
    ),
  );
}

/**
 * The polls a host's drive passes did not make while the change feed held
 * their wait, as the host reported them: one sample per repository and day.
 */
function countSavedPolls(
  ports: HostPorts,
  context: UnitContext,
  host: string,
  page: { readonly records: readonly ReportRecord[] },
): void {
  const { observability, clock } = ports;
  if (clock === undefined) return;
  for (const record of page.records) {
    if (record.kind !== DRIVE_POLLS_KIND) continue;
    const polls = asObject(record.body)?.polls;
    if (typeof polls !== "number" || !Number.isFinite(polls)) continue;
    observability.metric(context, {
      name: METRIC.changesPollsSaved,
      value: polls,
      at: clock.now(),
      labels: { host, repository: record.repository, day: record.key },
    });
  }
}

async function authenticate(
  ports: HostPorts,
  context: UnitContext,
  bearer: string,
  now: number,
  pendingOnBusy = false,
) {
  const run = directory(ports.storage, context);
  const input = { hash: await hashText(bearer), now };
  const presented = await run(authenticateHost, input);
  if (!presented.ok || presented.value?.kind !== "pending") return presented;
  const promoted = await run(promoteHostCredential, input);
  return pendingOnBusy && !promoted.ok && promoted.failure.code === "busy"
    ? presented
    : promoted;
}

/**
 * A host call behind the host credential; `watch` lets the watch
 * credential call it too, which every call but `changes`, `read` and
 * `health` refuses.
 * `pendingOnBusy` lets only that call use an authenticated pending credential
 * when its promotion cannot write; the other calls still require promotion.
 */
function wrapHost(
  options: HostOptions,
  handler: (input: AuthContext) => Answer,
  watch = false,
  pendingOnBusy = false,
): RequestHandler {
  return async (context, request) => {
    if (request.method !== "POST")
      return ok(
        codedResponse(405, "method-not-allowed", "the host protocol uses POST"),
      );
    if (request.body.byteLength > REPORT_BYTES)
      return ok(
        codedResponse(413, "body-too-large", "the request exceeds 1 MiB"),
      );
    const bearer = request.credential;
    if (!bearer || !/^[A-Za-z0-9_-]{43}$/u.test(bearer))
      return ok(codedResponse(401, "invalid-credential", AUTH_FAILURE));
    const auth = await authenticate(
      pendingOnBusy ? (options.readAuthPorts ?? options.ports) : options.ports,
      context,
      bearer,
      request.receivedAt,
      pendingOnBusy,
    );
    if (!auth.ok) return auth;
    const kind = auth.value?.kind;
    if (
      !auth.value ||
      !(
        kind === "host" ||
        (watch && kind === "watch") ||
        (pendingOnBusy && kind === "pending")
      )
    )
      return ok(codedResponse(401, "invalid-credential", AUTH_FAILURE));
    const body = bodyOf(request);
    if (!body)
      return ok(
        codedResponse(
          400,
          "invalid-body",
          "the host call requires a JSON object",
        ),
      );
    return handler({
      ...options,
      context,
      request,
      auth: auth.value,
      bearer,
      body,
    });
  };
}

function wrapJoin(
  { ports, identity, releaseAt }: HostOptions,
  handler: typeof startJoin,
): RequestHandler {
  return (context, request) =>
    request.method === "POST"
      ? handler({
          run: directory(ports.storage, context),
          identity,
          releaseAt,
          request,
          body: bodyOf(request),
        })
      : Promise.resolve(
          ok(
            codedResponse(
              405,
              "method-not-allowed",
              "the host protocol uses POST",
            ),
          ),
        );
}

export function hostRoutes(
  options: HostOptions,
): ReadonlyMap<string, RequestHandler> {
  const reportRoute = wrapHost(options, report);
  const routes = new Map([
    ["join", wrapJoin(options, startJoin)],
    ["join-status", wrapJoin(options, pollJoin)],
    ["join-redeem", wrapJoin(options, useJoin)],
    ["hello", wrapHost(options, hello)],
    [
      "report",
      async (context, request) => {
        const answer = await reportRoute(context, request);
        // A write conflict calls for a report retry and leaves other host calls available.
        return !answer.ok && answer.failure.code === "busy"
          ? ok(
              codedResponse(
                409,
                REPORT_BUSY_CODE,
                "the hub could not acquire the database write lock",
                REPORT_RETRY_MS,
              ),
            )
          : answer;
      },
    ],
  ]);
  const claimRoute = (
    handler: (call: ClaimCall) => Promise<Outcome<HubResponse>>,
  ) => wrapHost(options, handler);
  routes.set("claim", claimRoute(claimCall));
  routes.set("check", claimRoute(checkCall));
  routes.set("renew", claimRoute(renewCall));
  routes.set("end", claimRoute(endCall));
  const { readWorld, changes, health } = options;
  if (health)
    routes.set(
      "health",
      wrapHost(options, ({ context }) => health(context), true),
    );
  if (readWorld)
    routes.set(
      "read",
      wrapHost(
        options,
        ({ context, auth, body }) => readWorld(context, auth, body),
        true,
        true,
      ),
    );
  if (changes)
    routes.set(
      "changes",
      wrapHost(
        options,
        ({ context, auth, body }) => changes(context, auth, body),
        true,
      ),
    );
  return routes;
}
