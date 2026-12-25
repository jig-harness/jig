// Scope: what an attempt used, as the harness left it in the attempt's own
// directory. It is there however the attempt ended, also when the harness or
// this process was killed. An older harness leaves none.
import { join } from "node:path";
import {
  isWorkResultRequest,
  type WorkResultRequest,
} from "@jig/protocol/contract";
import { readPrivate } from "../private-file.ts";
import type { Grant, ReleaseReason } from "./hub.ts";
import type { Held } from "./slot.ts";

/** Names the file to the harness, which gives the name to no agent. */
const USAGE_FILE = "JIG_ATTEMPT_USAGE";
const SCHEMA = "jig-attempt-usage/v1";

type Result = WorkResultRequest["payload"];
export type Measured = Required<Pick<Result, "usage" | "runEvidence">>;

const fileIn = (root: string) => join(root, "usage.json");

/** What the harness is told besides its sign-in. */
export const usageRequest = (
  root: string,
): Readonly<Record<string, string>> => ({
  [USAGE_FILE]: fileIn(root),
});

/** The run's name follows from the lease, so that every report of the attempt
 * gives the same one and the Hub counts it once. */
const runOf = ({ leaseId }: Pick<Grant, "leaseId">) => `run:${leaseId}`;

function parsed(root: string): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(readPrivate(fileIn(root)) ?? "null");
  } catch {
    // A file that cannot be read measures nothing, and fails no attempt.
  }
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The measured part of the attempt's reports, or undefined when nothing is known. */
export function measuredIn(root: string, grant: Grant): Measured | undefined {
  const file = parsed(root);
  const { workId, attempt, leaseId, evidenceRevision } = grant;
  if (
    file?.schema !== SCHEMA ||
    file.workId !== workId ||
    file.attempt !== attempt
  )
    return undefined;
  const measured = {
    // The harness keeps this count beside the others, for older dispatchers.
    usage:
      file.cacheMisses === undefined
        ? file.usage
        : { ...(file.usage as object), cacheMisses: file.cacheMisses },
    runEvidence: {
      runId: runOf(grant),
      stage: file.stage,
      coverage: file.coverage,
      billingClass: "unknown",
      includesChildren: file.includesChildren,
    },
  };
  const report = {
    kind: "work.result",
    v: 1,
    id: "local-usage",
    payload: {
      idempotencyKey: "usage",
      workId,
      attempt,
      leaseId,
      resultKind: "terminal",
      outcome: "aborted",
      evidenceRevision,
      completedAtMs: 0,
      ...measured,
    },
  };
  return isWorkResultRequest(report) ? (measured as Measured) : undefined;
}

/** What an attempt used that ended before it could report. A completed one said
 * so in its results, and one whose release goes on said so in its slot. */
export function unreported(
  held: Held | undefined,
  root: string,
  grant: Grant,
  reason: ReleaseReason,
): Measured | undefined {
  if (reason === "completed") return undefined;
  const kept = held?.phase === "ending" ? held.measured : undefined;
  return kept ?? measuredIn(root, grant);
}
