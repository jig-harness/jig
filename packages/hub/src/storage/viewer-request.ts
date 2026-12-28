// Scope: a viewer's stored work request, and what makes one readable.
import { isJsonObject } from "@jig/protocol/bindings/cli";
import { validDigest } from "../recovery-log/integrity.ts";
import { HubStorageError, isIdentifier, storedInteger } from "./connection.ts";
import { parseStoredJson } from "./records.ts";

export type ViewerWorkAction = "retry" | "hold" | "release" | "stop";

const actions = new Set<string>([
  "retry",
  "hold",
  "release",
  "stop",
] satisfies ViewerWorkAction[]);
const dispositions = new Set(["applied", "superseded", "rejected", "expired"]);

export interface StoredWorkAttribution {
  readonly via: "chat";
  readonly bridgeIdentity: string;
  readonly workspaceId: string;
  readonly enterpriseId: string | null;
  readonly chatUserId: string;
  readonly forgeLogin: string;
  readonly principalId: string;
  readonly interactionId: string;
}

export interface StoredViewerRequest {
  readonly requestId: string;
  readonly action: ViewerWorkAction;
  readonly workId: string;
  readonly requestRevision: number;
  readonly state:
    | "recorded"
    | "applied"
    | "superseded"
    | "rejected"
    | "expired";
  readonly repoId: string;
  readonly recordedAtMs: number;
  readonly updatedAtMs: number;
  readonly reasonDigest: string | null;
  readonly attribution?: StoredWorkAttribution;
}

export function invalid(message: string): never {
  throw new HubStorageError("invalid-database", message);
}

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** A reason's text is never stored here, only its digest or null for none. */
function isArguments(value: unknown): value is Record<string, unknown> {
  return isJsonObject(value) && !("reason" in value);
}

function isReasonDigest(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && validDigest(value));
}

export function isStoredAttribution(
  value: unknown,
): value is StoredWorkAttribution {
  if (!isJsonObject(value) || value.via !== "chat") return false;
  const required = [
    value.bridgeIdentity,
    value.workspaceId,
    value.chatUserId,
    value.forgeLogin,
    value.principalId,
    value.interactionId,
  ];
  const enterpriseOk =
    value.enterpriseId === null ||
    (typeof value.enterpriseId === "string" &&
      isIdentifier(value.enterpriseId));
  return (
    enterpriseOk &&
    required.every((item) => typeof item === "string" && isIdentifier(item))
  );
}

export interface StoredControl {
  request_id: string;
  target: string;
  action: string;
  revision: bigint;
  disposition: string | null;
  arguments: string;
}

/** When a hold that is still in force as recorded reached its deadline. */
function passedDeadline(
  row: StoredControl,
  deadline: unknown,
  nowMs: number,
): number | undefined {
  return row.action === "hold" &&
    row.disposition === null &&
    typeof deadline === "number" &&
    Number.isSafeInteger(deadline) &&
    deadline <= nowMs
    ? deadline
    : undefined;
}

/** Read a stored request, or throw when it is not as this Hub writes one. */
export function decodeRequest(
  row: StoredControl,
  nowMs: number,
): StoredViewerRequest | undefined {
  const body = parseStoredJson(row.arguments);
  if (!isJsonObject(body)) invalid("invalid stored viewer request");
  // An administrator's hold or stop carries an empty body, not a viewer request.
  if (
    Object.keys(body).length === 0 &&
    (row.action === "hold" || row.action === "stop")
  )
    return undefined;
  const { args, attribution, reasonDigest, repoId, recordedAtMs, updatedAtMs } =
    body;
  if (
    !actions.has(row.action) ||
    !isArguments(args) ||
    (attribution !== undefined && !isStoredAttribution(attribution)) ||
    !isReasonDigest(reasonDigest) ||
    typeof repoId !== "string" ||
    !isIdentifier(repoId) ||
    (row.disposition !== null && !dispositions.has(row.disposition)) ||
    !isTime(recordedAtMs) ||
    !isTime(updatedAtMs)
  )
    invalid("invalid stored viewer request");
  const expiredAtMs = passedDeadline(row, args.holdUntilAtMs, nowMs);
  return {
    requestId: row.request_id,
    action: row.action as ViewerWorkAction,
    workId: row.target,
    requestRevision: storedInteger(row.revision, "control_request.revision", 1),
    state:
      expiredAtMs === undefined
        ? ((row.disposition ?? "recorded") as StoredViewerRequest["state"])
        : "expired",
    repoId,
    recordedAtMs,
    updatedAtMs: expiredAtMs ?? updatedAtMs,
    reasonDigest,
    ...(attribution === undefined ? {} : { attribution }),
  };
}
