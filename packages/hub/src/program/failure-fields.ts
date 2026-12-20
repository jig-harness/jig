import { addedPartitionKind } from "../recovery-log/integrity.ts";
import type { RecoveryFailureCode } from "../recovery-log/port.ts";
import type { FailureContext } from "../storage/recover.ts";

/** Everything the coordinator can report as a pause or stop, as a closed set.
 * Nothing else crosses into the Hub's log: not a message, a reason, a token or
 * a connection string. */
export const FAILURE_CODES = [
  "invalid-input",
  "stale-fence",
  "checkpoint-mismatch",
  "unknown-head",
  "invalid-anchor-evidence",
  "tail-limit-exceeded",
  "local-ahead",
  "history-gap",
  "restore-required",
  "entry-digest-mismatch",
  "payload-missing",
  "payload-digest-mismatch",
  "evidence-purged",
  "unsupported-version",
  "duplicate-operation",
  "unavailable",
  "unverified-append",
  "recovery-paused",
  "storage-error",
  "unknown",
] as const satisfies readonly (
  | RecoveryFailureCode
  | "unverified-append"
  | "recovery-paused"
  | "storage-error"
  | "unknown"
)[];

const known: ReadonlySet<string> = new Set(FAILURE_CODES);

/** The partition kinds the log may name. A host, repository or tracker
 * partition's own name embeds identifiers, so only its kind is logged. */
export const PARTITION_KINDS = [
  "directory",
  "work",
  "host",
  "repo",
  "tracker",
  "other",
] as const;

function partitionKind(partition: string): (typeof PARTITION_KINDS)[number] {
  if (partition === "directory" || partition === "work") return partition;
  const added = addedPartitionKind(partition);
  return added !== undefined && PARTITION_KINDS.includes(added as never)
    ? (added as (typeof PARTITION_KINDS)[number])
    : "other";
}

/** The code of a failure and the partition and entry it concerns. An error
 * object carries its code only when that code is in the closed set; its
 * message is never read. */
export function failureFields(error: unknown, context?: FailureContext) {
  const named =
    typeof error === "string"
      ? error
      : error instanceof Error && "code" in error
        ? error.code
        : undefined;
  const code =
    typeof named === "string" && known.has(named)
      ? named
      : error instanceof Error
        ? "storage-error"
        : "unknown";
  return {
    code,
    ...(context?.partition === undefined
      ? {}
      : { partition: partitionKind(context.partition) }),
    ...(context?.seq === undefined ? {} : { seq: context.seq }),
  };
}
