/**
 * Read an untrusted work-order frame against the protocol's request shape
 * (`orders.ts`). A frame that does not read is `invalid-request` (worker exit
 * 2); a known kind at another version is `version-incompatible` (exit 4).
 */
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { ORDER_KINDS, type OrderKind, type RoundOrder } from "./orders.ts";

export type OrderRead =
  | { ok: true; order: RoundOrder }
  | {
      ok: false;
      code: "invalid-request" | "version-incompatible";
      reason: string;
    };

const SHA40 = /^[a-f0-9]{40}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const SUBJECT = /^[A-Za-z0-9._:/-]{1,128}$/;
const ID_TOKEN = /^[A-Za-z0-9._-]{1,128}$/;
const RELATIVE = /^(?!.*\.\.)[A-Za-z0-9._/-]{1,256}$/;
const REPO = /^[a-z0-9._-]+\/[a-z0-9._-]+$/;

const posSeq = (v: unknown): boolean =>
  Number.isSafeInteger(v) && (v as number) >= 1;
const text = (v: unknown, max: number): boolean =>
  typeof v === "string" && v.length >= 1 && v.length <= max;

type Check = [field: string, ok: (v: unknown) => boolean];

const BASE: Check[] = [
  ["workId", (v) => typeof v === "string" && SUBJECT.test(v)],
  ["attempt", posSeq],
  ["authorityGeneration", posSeq],
  ["repo", (v) => typeof v === "string" && v.length <= 200 && REPO.test(v)],
  ["prNumber", (v) => posSeq(v) && (v as number) <= 99_999_999],
  ["headSha", (v) => typeof v === "string" && SHA40.test(v)],
  ["snapshot", snapshotOk],
  ["execution", executionOk],
  ["publicationMode", (v) => v === "proposal-only"],
];

const BY_KIND: Record<OrderKind, Check[]> = {
  "conflict.resolve": [
    ["branch", (v) => text(v, 255)],
    ["baseSha", (v) => typeof v === "string" && SHA40.test(v)],
  ],
  "review.respond": [["threads", threadsOk]],
  "ci.repair": [
    ["branch", (v) => text(v, 255)],
    [
      "failedChecks",
      (v) =>
        Array.isArray(v) &&
        v.length >= 1 &&
        v.length <= 64 &&
        v.every((c) => text(c, 128)),
    ],
  ],
};

function snapshotOk(v: unknown): boolean {
  return (
    isRecord(v) &&
    (v.mode === "file-ref" || v.mode === "inline-summary") &&
    typeof v.snapshotDigest === "string" &&
    DIGEST.test(v.snapshotDigest) &&
    posSeq(v.evidenceRevision) &&
    text(v.snapshotRef, 256)
  );
}

function executionOk(v: unknown): boolean {
  return (
    isRecord(v) &&
    text(v.workspaceRef, 256) &&
    typeof v.outputDir === "string" &&
    RELATIVE.test(v.outputDir) &&
    !v.outputDir.startsWith("/") &&
    typeof v.procedure === "string" &&
    SUBJECT.test(v.procedure) &&
    text(v.model, 128) &&
    (v.effort === undefined ||
      ["low", "medium", "high", "max"].includes(v.effort as string)) &&
    Number.isSafeInteger(v.deadlineAtMs) &&
    (v.deadlineAtMs as number) >= 0
  );
}

function threadsOk(v: unknown): boolean {
  return (
    Array.isArray(v) &&
    v.length <= 50 &&
    v.every(
      (t) =>
        isRecord(t) &&
        typeof t.threadId === "string" &&
        SUBJECT.test(t.threadId) &&
        posSeq(t.threadRevision),
    )
  );
}

const invalid = (reason: string): OrderRead => ({
  ok: false,
  code: "invalid-request",
  reason,
});

/** Read `frame` as a round-task order. */
export function readOrder(frame: unknown): OrderRead {
  if (!isRecord(frame)) return invalid("the frame is not an object");
  const kind = frame.kind;
  if (!ORDER_KINDS.includes(kind as OrderKind))
    return invalid(`unknown order kind ${JSON.stringify(kind)}`);
  if (frame.v !== 1)
    return {
      ok: false,
      code: "version-incompatible",
      reason: `${String(kind)} v${JSON.stringify(frame.v)} is not v1`,
    };
  if (typeof frame.id !== "string" || !ID_TOKEN.test(frame.id))
    return invalid("the frame id is not an id token");
  const payload = frame.payload;
  if (!isRecord(payload)) return invalid("the payload is not an object");
  const bad = [...BASE, ...BY_KIND[kind as OrderKind]]
    .filter(([field, ok]) => !ok(payload[field]))
    .map(([field]) => field);
  if (bad.length > 0) return invalid(`ill-formed field(s): ${bad.join(", ")}`);
  return { ok: true, order: frame as unknown as RoundOrder };
}
