// Scope: the evidence an order hands over: one frozen file in the attempt's
// directory, which nobody can write, has the digest the order names, fits its
// closed schema, and is about this work at this revision and generation.
import {
  isWorkerSnapshotFile,
  type WorkerSnapshotFile,
} from "@jig/protocol/worker-files";
import { canonicalJson, digestOf } from "./digest.ts";
import { fileBelow } from "./paths.ts";
import type { Order } from "./protocol.ts";
import {
  errorName,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "./refusal.ts";

export type Snapshot = WorkerSnapshotFile;

type Delivery = Order["payload"]["snapshot"];

const SNAPSHOT_BYTES = 64 << 20;

const stale = (problem: string): Refusal =>
  refuse("stale-revision", `the snapshot ${problem}`);

/** The file's contents when they fit the snapshot's schema. */
function parsed(bytes: Buffer): Outcome<WorkerSnapshotFile> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    return refuse(
      "invalid-request",
      `the snapshot is not JSON in UTF-8 (${errorName(error)})`,
    );
  }
  return isWorkerSnapshotFile(value)
    ? ok(value)
    : refuse("invalid-request", "the snapshot does not fit its schema");
}

/** Why the snapshot is about other work, or another state of it. */
function identityProblem(
  found: WorkerSnapshotFile,
  order: Order,
  revision: number,
): Refusal | undefined {
  const { workId, repo, authorityGeneration } = order.payload;
  const isOtherItem =
    order.kind === "pickup.execute" &&
    found.tracker !== undefined &&
    found.tracker.itemId !== order.payload.itemId;
  if (found.workId !== workId || found.repo !== repo || isOtherItem)
    return refuse("invalid-request", "the snapshot is about other work");
  if (found.evidenceRevision !== revision)
    return stale("is at another evidence revision than the order");
  return found.authorityGeneration === authorityGeneration
    ? undefined
    : stale("is from another authority generation than the order");
}

/** The pull request facts an order fixes; each must be the snapshot's. */
const PULL_FACTS = [
  "prNumber",
  "branch",
  "headSha",
  "baseSha",
  "mergeSha",
] as const;

function pullProblem(
  found: WorkerSnapshotFile,
  order: Order,
): Refusal | undefined {
  // A pickup starts from an item, before there is a pull request. Its base is
  // held to the checkout (checkout.ts).
  if (order.kind === "pickup.execute" && found.pr === undefined)
    return undefined;
  const named: Readonly<Record<string, unknown>> = { ...order.payload };
  const seen: Readonly<Record<string, unknown>> = { ...found.pr };
  const other = PULL_FACTS.find(
    (fact) => named[fact] !== undefined && named[fact] !== seen[fact],
  );
  if (other === undefined) return undefined;
  return seen[other] === undefined
    ? stale(`does not establish the order's ${other}`)
    : stale(`has another ${other} than the order`);
}

/** The snapshot `delivery` names, checked against the order before anything reads it. */
export function readSnapshot(
  root: string,
  delivery: Delivery,
  order: Order,
): Outcome<WorkerSnapshotFile> {
  if (delivery.mode !== "file-ref")
    return refuse("invalid-request", "the snapshot is not delivered as a file");
  const bytes = fileBelow(root, delivery.snapshotRef, "the snapshot", {
    most: SNAPSHOT_BYTES,
    isReadOnly: true,
  });
  if (!bytes.ok) return bytes;
  if (digestOf(bytes.value) !== delivery.snapshotDigest)
    return refuse(
      "invalid-request",
      "the snapshot is not the file the order names",
    );
  const found = parsed(bytes.value);
  if (!found.ok) return found;
  const problem =
    identityProblem(found.value, order, delivery.evidenceRevision) ??
    pullProblem(found.value, order);
  return problem ?? found;
}

/** Everything in a snapshot but when it was taken: what a proposal was built on. */
function prerequisites(snapshot: WorkerSnapshotFile): string {
  const {
    snapshotId: _id,
    evidenceRevision: _revision,
    observedAtMs: _at,
    ...facts
  } = snapshot;
  return canonicalJson(facts);
}

/** Whether work done on `before` still stands on `after`. */
export const stillHolds = (
  before: WorkerSnapshotFile,
  after: WorkerSnapshotFile,
): boolean =>
  after.evidenceRevision >= before.evidenceRevision &&
  prerequisites(before) === prerequisites(after);
