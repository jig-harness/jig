// Scope: what every connector request of the host listener has in common: who
// sent it, the live grant that covers it, the same check again at commit, and
// the refusals of the storage.
import type { HostScope } from "@jig/protocol/contract";
import {
  type ConnectorOutcome,
  type Decision,
  HubStorageError,
  repoPartition,
  trackerPartition,
} from "../storage/index.ts";
import { createIntakeQuota, type IntakeQuota } from "./intake-quota.ts";
import { RequestRefusal } from "./refusal.ts";
import { isNonNegativeInteger } from "./startup.ts";
import type { HubPrincipal, HubReply, HubRequest } from "./types.ts";

export type SourceBinding = NonNullable<HostScope["sourceBindings"]>[number];
export type FactFamily = "tracker" | "forge" | "ci";

export interface IntegrationSourceBinding extends SourceBinding {
  /** Repository grants use the canonical slug as scope and pin a stable ID. */
  readonly repositoryId?: string;
  /** Other source names the grant resolves to the same canonical scope. */
  readonly aliases?: readonly string[];
}

export interface IntegrationIntakeGrant {
  /** The enrolled host. A repeated request is recognised for this host. */
  readonly hostId: string;
  readonly revision: number;
  readonly expiresAtMs: number;
  readonly sourceBindings: readonly IntegrationSourceBinding[];
}

export type IntegrationIdentity = Extract<HubPrincipal, { kind: "host" }> & {
  readonly instanceId: string;
  readonly recoveryEpoch: number;
};

export interface ConnectorOptions {
  readonly storage: {
    addPartition(partition: string): Promise<Decision>;
  };
  /** Read the active grant for this authenticated identity, including at commit. */
  readonly readGrant: (
    identity: IntegrationIdentity,
  ) => IntegrationIntakeGrant | undefined;
  /** What each credential may send, counted over every handler that shares it. */
  readonly quota?: IntakeQuota;
  readonly now?: () => number;
}

/** One source partition as the grant names it. */
export interface SourceScope {
  readonly sourceInstanceId: string;
  readonly scope: string;
  readonly repositoryId?: string | undefined;
  readonly partition: string;
}

/** The partition one binding's facts of a family live in. A repository without
 * a stable ID has none. */
export function bindingScope(
  { sourceInstanceId, scope, repositoryId }: IntegrationSourceBinding,
  family: FactFamily,
): SourceScope | undefined {
  if (family === "tracker")
    return {
      sourceInstanceId,
      scope,
      partition: trackerPartition(sourceInstanceId),
    };
  return repositoryId === undefined
    ? undefined
    : {
        sourceInstanceId,
        scope,
        repositoryId,
        partition: repoPartition(sourceInstanceId, repositoryId),
      };
}

export function sameSourceScope(left: SourceScope, right: SourceScope) {
  return left.scope === right.scope && left.partition === right.partition;
}

/** The one binding that covers a source for a family, or none. */
export function visibleBinding(
  grant: IntegrationIntakeGrant,
  family: FactFamily,
  sourceInstanceId: string,
  scope: string | undefined,
): IntegrationSourceBinding | undefined {
  const [binding, ...ambiguous] = grant.sourceBindings.filter(
    (binding) =>
      binding.sourceInstanceId === sourceInstanceId &&
      binding.factFamilies.includes(family) &&
      (scope === undefined ||
        scope === binding.scope ||
        binding.aliases?.includes(scope)),
  );
  if (ambiguous.length) throw new RequestRefusal("outside-scope");
  return binding;
}

export function bindingFor(
  ...source: Parameters<typeof visibleBinding>
): IntegrationSourceBinding {
  const binding = visibleBinding(...source);
  if (!binding) throw new RequestRefusal("outside-scope");
  return binding;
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

function requestTime(request: HubRequest, now: () => number): number {
  request.signal.throwIfAborted();
  const time = now();
  if (!isNonNegativeInteger(time)) throw new RequestRefusal("internal-defect");
  if (time >= request.deadlineAtMs) throw new RequestRefusal("deadline-passed");
  return time;
}

function storageRefusal(
  failure: Extract<Decision, { ok: false }>,
): RequestRefusal {
  switch (failure.code) {
    case "revision-conflict":
      return new RequestRefusal("stale-revision");
    case "busy":
      return new RequestRefusal("hub-busy", undefined, failure.cause);
    case "not-found":
      return new RequestRefusal("outside-scope");
    case "stale-revision":
    case "scan-boundary-expired":
    case "grant-stale":
    case "key-reused":
      return new RequestRefusal(failure.code);
    default:
      return new RequestRefusal("recovery-paused", undefined, failure);
  }
}

/** A value the storage does not accept is the caller's mistake. */
async function fromStorage<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (error instanceof HubStorageError && error.code === "invalid-input")
      throw new RequestRefusal("invalid-request", undefined, error);
    throw error;
  }
}

/** What a request turns out to be under one grant. */
interface BoundRequest<Payload> {
  readonly source: SourceScope;
  record(
    checkGrant: () => void,
    credentialId: string,
  ): Promise<ConnectorOutcome<Payload>>;
  /** Called once the write is durable. A repeated request does not call it. */
  recorded?(payload: Payload): void;
}

/** Resolve a request under one grant. */
type BindRequest<Payload> = (
  grant: IntegrationIntakeGrant,
  nowMs: number,
) => BoundRequest<Payload>;

/**
 * Answer one connector request. It counts against the credential's quota
 * before `read` parses it. The binding that `read` returns resolves it under
 * the live grant before anything is written and again inside the deciding
 * transaction, so a grant that was narrowed, replaced or ended in between
 * commits nothing.
 */
export function connectorAnswer({
  storage,
  readGrant,
  quota: spend = createIntakeQuota(),
  now = () => Temporal.Now.instant().epochMilliseconds,
}: ConnectorOptions) {
  const opened = new Set<string>();

  /** The first report of an approved source creates its partition. */
  async function openPartition(partition: string): Promise<void> {
    if (opened.has(partition)) return;
    const added = await storage.addPartition(partition);
    if (!added.ok) throw storageRefusal(added);
    opened.add(partition);
  }

  return async function answer<Payload>(
    request: HubRequest,
    read: () => BindRequest<Payload>,
  ): Promise<HubReply> {
    const identity = integrationIdentity(request);
    const { credentialId } = identity;
    spend(credentialId, request.rawBody.byteLength, requestTime(request, now));
    const bind = read();
    const grant = readGrant(identity);
    const receivedAtMs = requestTime(request, now);
    if (!grantIsActive(grant, receivedAtMs))
      throw new RequestRefusal("outside-scope");
    const bound = bind(grant, receivedAtMs);
    await openPartition(bound.source.partition);
    const checkGrant = () => {
      const current = readGrant(identity);
      const nowMs = requestTime(request, now);
      if (
        !grantIsActive(current, nowMs) ||
        current.revision !== grant.revision ||
        !sameSourceScope(bind(current, nowMs).source, bound.source)
      )
        throw new RequestRefusal("grant-stale");
    };
    const outcome = await fromStorage(() =>
      bound.record(checkGrant, credentialId),
    );
    if (!outcome.ok) throw storageRefusal(outcome);
    if (outcome.changed) bound.recorded?.(outcome.reply.payload);
    return { status: 200, message: outcome.reply };
  };
}
