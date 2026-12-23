import {
  type CiObservedRequest,
  type ForgeObservedRequest,
  type IntakeAcceptedReply,
  isCiObservedRequest,
  isForgeObservedRequest,
  isTrackerObservedRequest,
  type TrackerObservation,
  type TrackerObservedRequest,
} from "@jig/protocol/contract";
import type {
  RecoveredHubStorage,
  SourceObservation,
} from "../storage/index.ts";
import {
  bindingFor,
  bindingScope,
  type ConnectorOptions,
  connectorAnswer,
  type IntegrationIntakeGrant,
  type IntegrationSourceBinding,
  sameSourceScope,
  type SourceBinding,
  visibleBinding,
} from "./connector-grant.ts";
import { RequestRefusal } from "./refusal.ts";
import type { HubHandler, HubRequest } from "./types.ts";

export interface SourceIntakeOptions extends ConnectorOptions {
  readonly storage: ConnectorOptions["storage"] &
    Pick<RecoveredHubStorage, "recordConnectorBatch">;
  /** Called after new observations of a source partition are durable. */
  readonly onRecorded?: (partition: string) => void;
}

type IntakeMessage =
  | TrackerObservedRequest
  | ForgeObservedRequest
  | CiObservedRequest;
function parseMessage(message: unknown): IntakeMessage {
  if (
    isTrackerObservedRequest(message) ||
    isForgeObservedRequest(message) ||
    isCiObservedRequest(message)
  )
    return message;
  throw new RequestRefusal("invalid-request");
}

function hasTrackerLinks({
  epicId,
  parentIssueId,
  parentIssueRef,
  blockedBy,
  deliveryHistory,
}: TrackerObservation): boolean {
  return (
    epicId !== undefined ||
    parentIssueId !== undefined ||
    parentIssueRef !== undefined ||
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

const FAMILY = {
  "tracker.observed": "tracker",
  "forge.observed": "forge",
  "ci.observed": "ci",
} as const;

function bindBatch(message: IntakeMessage, grant: IntegrationIntakeGrant) {
  const members = bindObservations(message, grant);
  const [source, ...others] = members.map(({ binding }) =>
    bindingScope(binding, FAMILY[message.kind]),
  );
  if (
    !source ||
    others.some((other) => !other || !sameSourceScope(source, other))
  )
    throw new RequestRefusal("invalid-request");
  return { source, observations: members.map(({ source }) => source) };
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

/**
 * Mount these handlers on the host listener with an integration grant adapter.
 * Without a shared `quota` they count on their own, so create them once for
 * each Hub.
 */
export function createSourceIntakeHandlers(
  options: SourceIntakeOptions,
): Readonly<Record<string, HubHandler>> {
  const { storage, onRecorded } = options;
  const answer = connectorAnswer(options);
  function intake(request: HubRequest) {
    return answer<IntakeAcceptedReply["payload"]>(request, () => {
      const message = parseMessage(request.message);
      return (grant, nowMs) => {
        const { source, observations } = bindBatch(message, grant);
        for (const observation of observations)
          checkObservationTime(observation, nowMs);
        const { kind, id, payload } = message;
        const { idempotencyKey } = payload;
        const { hostId } = grant;
        return {
          source,
          record: (checkGrant, credentialId) =>
            storage.recordConnectorBatch(
              { hostId, credentialId, kind, id, idempotencyKey, payload },
              observations,
              checkGrant,
            ),
          recorded({ acceptedCount }) {
            if (acceptedCount > 0) onRecorded?.(source.partition);
          },
        };
      };
    });
  }
  return {
    "tracker.observed": intake,
    "forge.observed": intake,
    "ci.observed": intake,
  };
}
