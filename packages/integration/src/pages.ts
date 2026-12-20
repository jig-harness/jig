import {
  type Cursor,
  type Pending,
  type Scan,
  validCursor,
} from "./checkpoint.ts";
import {
  type InventoryBoundary,
  type InventoryPayload,
  type ObservationRequest,
  PollStopped,
} from "./intake.ts";

export interface PollTarget {
  hubInstanceId: string;
  credentialId: string;
  sourceInstanceId: string;
  scope: string;
  factFamily: "tracker" | "forge" | "ci";
}

export interface ReadContext {
  cursor: Cursor;
  pageItems: number;
  signal: AbortSignal;
  /** Set when the page is read to repair a recorded gap. Read no further than
   * `until`, or the source's end when it is null, and answer `done` once the
   * range is read through. */
  repair?: { until: Cursor };
}

type Observations = {
  [K in ObservationRequest["kind"]]: {
    kind: K;
    observations: Extract<
      ObservationRequest,
      { kind: K }
    >["payload"]["observations"];
  };
}[ObservationRequest["kind"]];

export type ObservationPage = Observations & {
  nextCursor: Cursor;
  done: boolean;
  gap?: boolean;
};

type InventoryEvidence =
  | Pick<
      Extract<InventoryPayload, { consistencyMode: "individually-confirmed" }>,
      "consistencyMode" | "candidateDeletions"
    >
  | Pick<
      Extract<InventoryPayload, { consistencyMode: "consistent-snapshot" }>,
      "consistencyMode" | "providerSnapshotAttestation"
    >;

export type InventoryPage = InventoryEvidence & {
  nextCursor: Cursor;
  presentIds: string[];
  snapshotToken: string;
  complete: boolean;
};

export type PollSource = {
  /** The configured upper cost of one attempted read in the source's units. */
  readCost: number;
} & (
  | {
      kind: "observations";
      readPage: (context: ReadContext) => Promise<ObservationPage>;
    }
  | {
      kind: "inventory";
      readPage: (
        context: ReadContext & { boundary: InventoryBoundary; pageSeq: number },
      ) => Promise<InventoryPage>;
    }
);

const observationPageItems = { tracker: 100, forge: 50, ci: 100 };

export function readContext(
  target: PollTarget,
  cursor: Cursor,
  requestedItems: number,
  signal: AbortSignal,
  scan: Scan | undefined,
): ReadContext {
  return {
    cursor,
    signal,
    pageItems: Math.min(
      requestedItems,
      scan?.boundary.maxPageItems ?? observationPageItems[target.factFamily],
    ),
  };
}

function checkCursor(cursor: Cursor, next: Cursor, done: boolean): void {
  if (!validCursor(next) || (!done && (next === null || next === cursor)))
    throw new PollStopped("invalid-request");
}

export function matchesScope(
  request: ObservationRequest,
  target: PollTarget,
): boolean {
  return (
    request.kind === `${target.factFamily}.observed` &&
    request.payload.observations.every(
      (observation) =>
        observation.sourceInstanceId === target.sourceInstanceId &&
        ("repo" in observation ? observation.repo : observation.namespace) ===
          target.scope,
    )
  );
}

function checkObservationPage(
  page: ObservationPage,
  context: ReadContext,
  target: PollTarget,
): void {
  checkCursor(context.cursor, page.nextCursor, page.done);
  if (
    page.kind !== `${target.factFamily}.observed` ||
    !Array.isArray(page.observations) ||
    page.observations.length > context.pageItems ||
    typeof page.done !== "boolean" ||
    (page.gap !== undefined && typeof page.gap !== "boolean")
  )
    throw new PollStopped("invalid-request");
}

function observationRequest(
  page: Observations,
  target: PollTarget,
): ObservationRequest {
  const id = crypto.randomUUID();
  const common = { v: 1 as const, id };
  const key = { idempotencyKey: id };
  switch (page.kind) {
    case "tracker.observed":
      return {
        ...common,
        kind: page.kind,
        payload: {
          ...key,
          observations: page.observations.map((observation) => ({
            ...observation,
            namespace:
              observation.namespace === undefined
                ? target.scope
                : observation.namespace,
          })),
        },
      };
    case "forge.observed":
      return {
        ...common,
        kind: page.kind,
        payload: { ...key, observations: page.observations },
      };
    case "ci.observed":
      return {
        ...common,
        kind: page.kind,
        payload: { ...key, observations: page.observations },
      };
  }
}

export function observationPage(
  page: ObservationPage,
  context: ReadContext,
  target: PollTarget,
): Pending | undefined {
  checkObservationPage(page, context, target);
  if (page.observations.length === 0) {
    if (!page.done) throw new PollStopped("invalid-request");
    return undefined;
  }
  if (page.nextCursor === context.cursor || page.nextCursor === null)
    throw new PollStopped("invalid-request");
  const request = observationRequest(page, target);
  if (!matchesScope(request, target)) throw new PollStopped("invalid-request");
  return {
    request,
    nextCursor: page.nextCursor,
    done: page.done,
    gap: page.gap ?? false,
  };
}

function checkInventoryPage(
  page: InventoryPage,
  context: ReadContext,
  scan: Scan,
  done: boolean,
): void {
  checkCursor(context.cursor, page.nextCursor, done);
  if (
    !Array.isArray(page.presentIds) ||
    page.presentIds.length > context.pageItems ||
    (page.complete && !done) ||
    (scan.snapshotToken !== undefined &&
      page.snapshotToken !== scan.snapshotToken) ||
    (scan.consistencyMode !== undefined &&
      page.consistencyMode !== scan.consistencyMode)
  )
    throw new PollStopped("invalid-request");
}

type SnapshotEvidence = NonNullable<
  Extract<
    InventoryEvidence,
    { consistencyMode: "consistent-snapshot" }
  >["providerSnapshotAttestation"]
>;

function snapshotMatches(
  evidence: SnapshotEvidence,
  { boundary, pageSeq }: Scan,
): boolean {
  return (
    evidence.scanBoundaryId === boundary.scanBoundaryId &&
    evidence.sourceInstanceId === boundary.sourceInstanceId &&
    evidence.scope === boundary.scope &&
    evidence.baselineEvidenceRevision === boundary.baselineEvidenceRevision &&
    evidence.totalPages === pageSeq
  );
}

function inventoryEvidence(
  page: InventoryPage,
  scan: Scan,
  complete: boolean,
): InventoryEvidence {
  if (page.consistencyMode === "individually-confirmed") {
    const { candidateDeletions, consistencyMode } = page;
    if (
      candidateDeletions?.some(
        (candidate) =>
          candidate.scanBoundaryId !== scan.boundary.scanBoundaryId,
      )
    )
      throw new PollStopped("invalid-request");
    return candidateDeletions
      ? { consistencyMode, candidateDeletions }
      : { consistencyMode };
  }

  const { providerSnapshotAttestation, consistencyMode } = page;
  if (providerSnapshotAttestation === undefined) return { consistencyMode };
  if (
    !providerSnapshotAttestation ||
    !complete ||
    !snapshotMatches(providerSnapshotAttestation, scan)
  )
    throw new PollStopped("invalid-request");
  return { consistencyMode, providerSnapshotAttestation };
}

export function inventoryPage(
  page: InventoryPage,
  context: ReadContext,
  scan: Scan,
): Pending {
  const done = page.nextCursor === null;
  checkInventoryPage(page, context, scan, done);
  const { scanBoundaryId, grantRevision } = scan.boundary;
  const id = crypto.randomUUID();
  const hasEvidence =
    page.consistencyMode === "individually-confirmed" ||
    page.providerSnapshotAttestation !== undefined;
  const complete = page.complete && hasEvidence;
  const payload: InventoryPayload = {
    idempotencyKey: id,
    scanBoundaryId,
    grantRevision,
    pageSeq: scan.pageSeq,
    ...(complete ? { totalPages: scan.pageSeq } : {}),
    complete,
    presentIds: page.presentIds,
    snapshotToken: page.snapshotToken,
    ...inventoryEvidence(page, scan, complete),
  };
  return {
    request: { kind: "intake.inventory.submit", v: 1, id, payload },
    nextCursor: page.nextCursor,
    done,
    gap: done && !complete,
  };
}
