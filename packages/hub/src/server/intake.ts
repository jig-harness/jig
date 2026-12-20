import { randomUUID } from "node:crypto";
import {
  type CiObservedRequest,
  type ForgeObservedRequest,
  type HostScope,
  type IntakeAcceptedReply,
  isCiObservedRequest,
  isForgeObservedRequest,
  isTrackerObservedRequest,
  type TrackerObservation,
  type TrackerObservedRequest,
} from "@jig/protocol/contract";
import type { HubStorage } from "../storage/index.ts";
import type { SourceObservation } from "../storage/source.ts";
import { createIntakeQuota } from "./intake-quota.ts";
import { RequestRefusal } from "./refusal.ts";
import { isNonNegativeInteger } from "./startup.ts";
import type { HubHandler, HubPrincipal, HubRequest } from "./types.ts";

type SourceBinding = NonNullable<HostScope["sourceBindings"]>[number];

export interface IntegrationSourceBinding extends SourceBinding {
  /** Repository grants use the canonical slug as scope and pin a stable ID. */
  readonly repositoryId?: string;
  /** Other source names the grant resolves to the same canonical scope. */
  readonly aliases?: readonly string[];
}

export interface IntegrationIntakeGrant {
  readonly revision: number;
  readonly expiresAtMs: number;
  readonly sourceBindings: readonly IntegrationSourceBinding[];
}

export type IntegrationIdentity = Extract<HubPrincipal, { kind: "host" }> & {
  readonly instanceId: string;
  readonly recoveryEpoch: number;
};

export interface SourceIntakeOptions {
  readonly storage: Pick<HubStorage, "recordConnectorBatch">;
  /** Read the active grant for this authenticated identity, including at commit. */
  readonly readGrant: (
    identity: IntegrationIdentity,
  ) => IntegrationIntakeGrant | undefined;
  readonly now?: () => number;
}

type IntakeMessage =
  | TrackerObservedRequest
  | ForgeObservedRequest
  | CiObservedRequest;
type FactFamily = SourceObservation["kind"];
type StorageResult = ReturnType<HubStorage["recordConnectorBatch"]>;
type StorageFailure = Extract<StorageResult, { ok: false }>;

function parseMessage(message: unknown): IntakeMessage {
  if (
    isTrackerObservedRequest(message) ||
    isForgeObservedRequest(message) ||
    isCiObservedRequest(message)
  )
    return message;
  throw new RequestRefusal("invalid-request");
}

function grantIsActive(
  grant: IntegrationIntakeGrant | undefined,
  now: number,
): grant is IntegrationIntakeGrant {
  return (
    grant !== undefined &&
    isNonNegativeInteger(grant.revision) &&
    grant.revision > 0 &&
    isNonNegativeInteger(grant.expiresAtMs) &&
    grant.expiresAtMs > now
  );
}

function bindingFor(
  grant: IntegrationIntakeGrant,
  kind: FactFamily,
  sourceInstanceId: string,
  scope: string | undefined,
): IntegrationSourceBinding {
  const binding = visibleBinding(grant, kind, sourceInstanceId, scope);
  if (!binding) throw new RequestRefusal("outside-scope");
  return binding;
}

function visibleBinding(
  grant: IntegrationIntakeGrant,
  kind: FactFamily,
  sourceInstanceId: string,
  scope: string | undefined,
): IntegrationSourceBinding | undefined {
  const [binding, ...ambiguous] = grant.sourceBindings.filter(
    (binding) =>
      binding.sourceInstanceId === sourceInstanceId &&
      binding.factFamilies.includes(kind) &&
      (scope === undefined ||
        scope === binding.scope ||
        binding.aliases?.includes(scope)),
  );
  if (ambiguous.length) throw new RequestRefusal("outside-scope");
  return binding;
}

function hasTrackerLinks({
  epicId,
  parentIssueId,
  blockedBy,
  deliveryHistory,
}: TrackerObservation): boolean {
  return (
    epicId !== undefined ||
    parentIssueId !== undefined ||
    blockedBy !== undefined ||
    (deliveryHistory?.events.some((event) => event.eventKind === "scope") ??
      false)
  );
}

function checkTrackerFamilies(
  { trackerFactFamilies: families = [] }: IntegrationSourceBinding,
  observation: TrackerObservation,
): void {
  const required: NonNullable<SourceBinding["trackerFactFamilies"]> = [
    "issue-state",
  ];
  if (observation.assignee !== undefined) required.push("assignee");
  if (observation.issueLabels !== undefined) required.push("labels");
  if (hasTrackerLinks(observation)) required.push("links");
  if (required.some((family) => !families.includes(family)))
    throw new RequestRefusal("outside-scope");
}

// Resolve only relationships visible through both grants. Leave the tracker
// claim intact, including references the credential cannot resolve.
function checkScopePulls(
  grant: IntegrationIntakeGrant,
  observation: TrackerObservation,
) {
  for (const event of observation.deliveryHistory?.events ?? []) {
    if (event.eventKind !== "scope") continue;
    const seen = new Set<string>();
    for (const { forgeId, repo, prNumber } of event.requiredPulls) {
      const id = visibleBinding(grant, "forge", forgeId, repo)?.repositoryId;
      const key = JSON.stringify([
        forgeId,
        id ? "id" : "slug",
        id ?? repo,
        prNumber,
      ]);
      if (seen.has(key)) throw new RequestRefusal("invalid-request");
      seen.add(key);
    }
  }
}

interface BoundObservation {
  readonly source: SourceObservation;
  readonly binding: IntegrationSourceBinding;
}

interface SourceScope {
  readonly sourceInstanceId: string;
  readonly scope: string;
  readonly repositoryId?: string | undefined;
}

function bindObservations(
  message: IntakeMessage,
  grant: IntegrationIntakeGrant,
): BoundObservation[] {
  const trust = "connector" as const;
  switch (message.kind) {
    case "tracker.observed":
      return message.payload.observations.map((observation) => {
        const { sourceInstanceId, namespace } = observation;
        const binding = bindingFor(
          grant,
          "tracker",
          sourceInstanceId,
          namespace,
        );
        checkTrackerFamilies(binding, observation);
        checkScopePulls(grant, observation);
        return {
          binding,
          source: {
            kind: "tracker",
            trust,
            coverage: observation.deliveryHistory?.coverage ?? "unknown",
            observation: { ...observation, namespace: binding.scope },
          },
        };
      });
    case "forge.observed":
    case "ci.observed": {
      const { kind } = message;
      const observations =
        kind === "forge.observed"
          ? message.payload.observations.map((observation) => ({
              kind: "forge" as const,
              observation,
            }))
          : message.payload.observations.map((observation) => ({
              kind: "ci" as const,
              observation,
            }));
      return observations.map((report) => {
        const { sourceInstanceId, repo } = report.observation;
        const binding = bindingFor(grant, report.kind, sourceInstanceId, repo);
        const { repositoryId, scope, ciProviders } = binding;
        if (
          !repositoryId ||
          (report.kind === "ci" &&
            !ciProviders?.includes(report.observation.provider))
        )
          throw new RequestRefusal("outside-scope");
        const source =
          report.kind === "forge"
            ? ({
                kind: report.kind,
                trust,
                coverage:
                  report.observation.approvalEvidence?.coverage ?? "unknown",
                repositoryId,
                observation: { ...report.observation, repo: scope },
              } satisfies SourceObservation)
            : ({
                kind: report.kind,
                trust,
                coverage: "unknown",
                repositoryId,
                observation: { ...report.observation, repo: scope },
              } satisfies SourceObservation);
        return { binding, source };
      });
    }
  }
}

function sameSourceScope(left: SourceScope, right: SourceScope): boolean {
  return (
    left.sourceInstanceId === right.sourceInstanceId &&
    left.scope === right.scope &&
    left.repositoryId === right.repositoryId
  );
}

function bindBatch(message: IntakeMessage, grant: IntegrationIntakeGrant) {
  const members = bindObservations(message, grant);
  const first = members[0];
  if (
    !first ||
    members.some(({ binding }) => !sameSourceScope(first.binding, binding))
  )
    throw new RequestRefusal("invalid-request");
  const { sourceInstanceId, scope, repositoryId } = first.binding;
  return {
    scope: { sourceInstanceId, scope, repositoryId },
    observations: members.map(({ source }) => source),
  };
}

function intakeTime(request: HubRequest, now: () => number): number {
  request.signal.throwIfAborted();
  const time = now();
  if (!isNonNegativeInteger(time)) throw new RequestRefusal("internal-defect");
  if (time >= request.deadlineAtMs) throw new RequestRefusal("deadline-passed");
  return time;
}

function checkObservationTime(source: SourceObservation, now: number): void {
  if (source.observation.observedAtMs - now > 30_000)
    throw new RequestRefusal("invalid-request");
  if (source.kind === "forge") {
    const { state, landed, observedAtMs } = source.observation;
    if (landed && (state !== "merged" || landed.occurredAtMs > observedAtMs))
      throw new RequestRefusal("invalid-request");
  }
}

function integrationIdentity({
  principal,
  instanceId,
  recoveryEpoch,
  listener,
}: HubRequest): IntegrationIdentity {
  if (
    listener !== "host" ||
    principal.kind !== "host" ||
    principal.audience !== "integration"
  )
    throw new RequestRefusal("outside-scope");
  return { ...principal, instanceId, recoveryEpoch };
}

function refuseStorageOutcome(failure: StorageFailure): never {
  switch (failure.code) {
    case "invalid-input":
      throw new RequestRefusal("invalid-request", undefined, failure.cause);
    case "revision-conflict":
      throw new RequestRefusal("stale-revision");
    case "busy":
      throw new RequestRefusal("hub-busy", undefined, failure.cause);
    default:
      throw new RequestRefusal("recovery-paused", undefined, failure);
  }
}

/**
 * Mount these handlers on the host listener with an integration grant adapter.
 * They share one quota per credential, so create them once for each Hub.
 */
export function createSourceIntakeHandlers(
  options: SourceIntakeOptions,
): Readonly<Record<string, HubHandler>> {
  const {
    storage,
    readGrant,
    now = () => Temporal.Now.instant().epochMilliseconds,
  } = options;
  const spend = createIntakeQuota();
  function intake(request: HubRequest) {
    const identity = integrationIdentity(request);
    let recordedAtMs = intakeTime(request, now);
    spend(identity.credentialId, request.rawBody.byteLength, recordedAtMs);
    const message = parseMessage(request.message);
    const grant = readGrant(identity);
    recordedAtMs = intakeTime(request, now);
    if (!grantIsActive(grant, recordedAtMs))
      throw new RequestRefusal("outside-scope");
    const revision = grant.revision;

    const batch = bindBatch(message, grant);
    for (const observation of batch.observations)
      checkObservationTime(observation, recordedAtMs);
    request.signal.throwIfAborted();
    const checkGrant = () => {
      const current = readGrant(identity);
      recordedAtMs = intakeTime(request, now);
      if (
        !grantIsActive(current, recordedAtMs) ||
        current.revision !== revision
      )
        throw new RequestRefusal("grant-stale");
      const live = bindBatch(message, current);
      if (!sameSourceScope(live.scope, batch.scope))
        throw new RequestRefusal("grant-stale");
    };
    const outcome = storage.recordConnectorBatch(
      batch.observations,
      checkGrant,
      { credentialId: identity.credentialId, recordedAtMs },
    );
    if (!outcome.ok) refuseStorageOutcome(outcome);
    const reply: IntakeAcceptedReply = {
      kind: "intake.accepted",
      v: 1,
      id: randomUUID(),
      replyTo: message.id,
      payload: { ...outcome.payload, recordedAtMs },
    };
    return { status: 200, message: reply };
  }
  return {
    "tracker.observed": intake,
    "forge.observed": intake,
    "ci.observed": intake,
  };
}
