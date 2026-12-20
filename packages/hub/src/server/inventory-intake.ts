// Scope: a connector's inventory scan (OP-SRC-08): the boundary the Hub issues
// and the pages the connector files under it. Nothing the connector says can
// remove a row by itself: the Hub reads the item directly, or a provider whose
// key the operator pinned has signed the whole snapshot.
import { type KeyObject, randomBytes, verify } from "node:crypto";
import {
  type IntakeAcceptedReply,
  type IntakeInventoryBoundaryReply,
  type IntakeInventoryStartRequest,
  type IntakeInventorySubmitRequest,
  isIntakeInventoryStartRequest,
  isIntakeInventorySubmitRequest,
} from "@jig/protocol/contract";
import type { InventoryScope, RecoveredHubStorage } from "../storage/index.ts";
import { canonicalJson } from "../storage/records.ts";
import {
  bindingFor,
  bindingScope,
  type ConnectorOptions,
  connectorAnswer,
  type FactFamily,
  type IntegrationIntakeGrant,
} from "./connector-grant.ts";
import { RequestRefusal } from "./refusal.ts";
import type { HubHandler } from "./types.ts";

/** A scope a connector has listed to its end. */
export interface ConnectorEnumeration {
  /** A signed snapshot settled it, so no row is left to ask about. */
  readonly attested: boolean;
  readonly partition: string;
  readonly scope: InventoryScope;
  readonly scanBoundaryId: string;
  readonly grantRevision: number;
  readonly pages: number;
}

export interface InventoryIntakeOptions extends ConnectorOptions {
  readonly storage: ConnectorOptions["storage"] &
    Pick<
      RecoveredHubStorage,
      "inventoryScan" | "startConnectorScan" | "recordConnectorPage"
    >;
  /** The pinned key of a provider that signs snapshots of this source. */
  readonly snapshotKey?: (
    providerId: string,
    sourceInstanceId: string,
  ) => KeyObject | undefined;
  /** Called after the last page of a scan is durable. */
  readonly onEnumerated?: (enumeration: ConnectorEnumeration) => void;
}

const CLOCK_SKEW_MS = 30_000;

type SubmitPayload = IntakeInventorySubmitRequest["payload"];
type Attestation = NonNullable<
  Extract<
    SubmitPayload,
    { consistencyMode: "consistent-snapshot" }
  >["providerSnapshotAttestation"]
>;

const inventoryScope = (
  family: FactFamily,
  namespace: string,
): InventoryScope =>
  family === "tracker" ? { kind: "issues", namespace } : { kind: "pulls" };

function bindStart(
  { payload }: IntakeInventoryStartRequest,
  grant: IntegrationIntakeGrant,
) {
  const { sourceInstanceId, scope, factFamily } = payload;
  // A check belongs to a commit and is never listed on its own.
  if (factFamily === "ci") throw new RequestRefusal("invalid-request");
  const binding = bindingFor(grant, factFamily, sourceInstanceId, scope);
  const source = bindingScope(binding, factFamily);
  if (!source || !binding.factFamilies.includes("inventory"))
    throw new RequestRefusal("outside-scope");
  return { source, scope: inventoryScope(factFamily, source.scope) };
}

/** The granted source the boundary was issued for. A page names only its
 * boundary, so every granted partition is asked. */
function bindPage(
  { payload }: IntakeInventorySubmitRequest,
  grant: IntegrationIntakeGrant,
  storage: InventoryIntakeOptions["storage"],
) {
  for (const binding of grant.sourceBindings) {
    if (!binding.factFamilies.includes("inventory")) continue;
    for (const family of ["tracker", "forge"] as const) {
      const source = binding.factFamilies.includes(family)
        ? bindingScope(binding, family)
        : undefined;
      const scan =
        source &&
        storage.inventoryScan(source.partition, payload.scanBoundaryId);
      if (
        source &&
        scan?.issuedTo === grant.hostId &&
        canonicalJson(scan.scope) ===
          canonicalJson(inventoryScope(family, source.scope))
      )
        return { source, scan };
    }
  }
  throw new RequestRefusal("outside-scope");
}

/** What a provider says about the whole scope, once its pinned key proves it.
 * A snapshot from before the scan began knows nothing of rows the Hub learned
 * in between, which the scan's baseline covers. It signs the scan's own ID, so
 * one that names an earlier time is old or its clock is behind: neither may
 * remove a row. */
function checkSnapshot(
  attestation: Attestation,
  { source, scan }: ReturnType<typeof bindPage>,
  payload: SubmitPayload,
  nowMs: number,
  snapshotKey: InventoryIntakeOptions["snapshotKey"],
) {
  const { providerSignature, ...signed } = attestation;
  const key = snapshotKey?.(signed.providerId, signed.sourceInstanceId);
  if (
    signed.sourceInstanceId !== source.sourceInstanceId ||
    signed.scope !== source.scope ||
    signed.scanBoundaryId !== payload.scanBoundaryId ||
    signed.totalPages !== payload.pageSeq ||
    signed.generatedAtMs - nowMs > CLOCK_SKEW_MS ||
    signed.generatedAtMs < scan.issuedAtMs ||
    !key ||
    !verify(
      null,
      Buffer.from(canonicalJson(signed)),
      key,
      Buffer.from(providerSignature, "base64url"),
    )
  )
    throw new RequestRefusal("invalid-request");
  const { baselineEvidenceRevision, pageChainDigest } = signed;
  return { baselineEvidenceRevision, pageChainDigest };
}

/** The signed snapshot of the last page. A consistent snapshot without one
 * would leave the Hub nothing to check. */
function snapshotOf(
  payload: SubmitPayload,
  bound: ReturnType<typeof bindPage>,
  nowMs: number,
  snapshotKey: InventoryIntakeOptions["snapshotKey"],
) {
  if (payload.consistencyMode === "individually-confirmed") {
    if (
      payload.candidateDeletions?.some(
        ({ scanBoundaryId }) => scanBoundaryId !== payload.scanBoundaryId,
      )
    )
      throw new RequestRefusal("invalid-request");
    return undefined;
  }
  const { providerSnapshotAttestation, complete } = payload;
  if ((providerSnapshotAttestation !== undefined) !== complete)
    throw new RequestRefusal("invalid-request");
  return (
    providerSnapshotAttestation &&
    checkSnapshot(
      providerSnapshotAttestation,
      bound,
      payload,
      nowMs,
      snapshotKey,
    )
  );
}

/** Mount these handlers beside the ones that take observations. */
export function createInventoryIntakeHandlers(
  options: InventoryIntakeOptions,
): Readonly<Record<string, HubHandler>> {
  const { storage, snapshotKey, onEnumerated } = options;
  const answer = connectorAnswer(options);
  return {
    "intake.inventory.start"(request) {
      return answer<IntakeInventoryBoundaryReply["payload"]>(request, () => {
        const { message } = request;
        if (!isIntakeInventoryStartRequest(message))
          throw new RequestRefusal("invalid-request");
        const scanBoundaryId = randomBytes(16).toString("hex");
        return (grant) => {
          const { source, scope } = bindStart(message, grant);
          const { sourceInstanceId, partition } = source;
          const { idempotencyKey } = message.payload;
          return {
            source,
            record: (checkGrant) =>
              storage.startConnectorScan(
                { ...message, idempotencyKey, hostId: grant.hostId },
                {
                  partition,
                  scope,
                  scanBoundaryId,
                  grantRevision: grant.revision,
                  source: { sourceInstanceId, scope: source.scope },
                },
                checkGrant,
              ),
          };
        };
      });
    },

    "intake.inventory.submit"(request) {
      return answer<IntakeAcceptedReply["payload"]>(request, () => {
        const { message } = request;
        if (!isIntakeInventorySubmitRequest(message))
          throw new RequestRefusal("invalid-request");
        const { payload } = message;
        return (grant, nowMs) => {
          const bound = bindPage(message, grant, storage);
          const { source, scan } = bound;
          const { partition } = source;
          const { scanBoundaryId, grantRevision, pageSeq, totalPages } =
            payload;
          const { idempotencyKey, complete, presentIds } = payload;
          const snapshot = snapshotOf(payload, bound, nowMs, snapshotKey);
          return {
            source,
            record: (checkGrant) =>
              storage.recordConnectorPage(
                { ...message, idempotencyKey, hostId: grant.hostId },
                {
                  partition,
                  scanBoundaryId,
                  grantRevision,
                  pageSeq,
                  complete,
                  presentIds,
                  ...(totalPages === undefined ? {} : { totalPages }),
                  ...(snapshot === undefined ? {} : { snapshot }),
                },
                checkGrant,
              ),
            recorded() {
              if (complete)
                onEnumerated?.({
                  attested: snapshot !== undefined,
                  partition,
                  scope: scan.scope,
                  scanBoundaryId,
                  grantRevision,
                  pages: pageSeq,
                });
            },
          };
        };
      });
    },
  };
}
