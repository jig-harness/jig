/**
 * Factory for `SharedRecords` (`shared.ts`), selected by the machine file's
 * `records.shared` value. Every caller opens shared records here rather than
 * instantiating a medium implementation directly, so a second medium (such as
 * the hub) plugs in behind the same configuration key.
 *
 * Returns an `Outcome` ([ADR-0012](../../../docs/adr/ADR-0012-failures-as-values.md))
 * refusing any medium this version does not know.
 */
import { failed, ok, type Outcome } from "../outcome.ts";
import {
  isSharedMedium,
  type PullSharedTarget,
  SHARED_MEDIA,
  type SharedMedium,
  type SharedOp,
  type SharedRecords,
} from "./shared.ts";
import { forgeShared } from "./shared-forge.ts";

/** Options accepted by the `records.shared` factory. */
export interface SharedRecordsOptions {
  /** The caller's own forge login, whose claims it trusts; `null` when unknown. */
  login: string | null;
  /** Told of each read and write, for the caller's receipt. */
  record?: (op: SharedOp) => void;
  /** Each medium call's deadline in seconds, where shorter than the default. */
  timeoutSec?: number;
  /**
   * Optional cached pull-request comment listing reader for callers that
   * already fetched and verified a pull request's comments in the same pass.
   * Used by the `forge` medium to avoid duplicate forge reads.
   */
  readComments?: (
    target: PullSharedTarget,
  ) => Promise<Outcome<readonly unknown[], "unreadable">>;
}

/** Failure code when `records.shared` names a medium this version does not know. */
export type OpenSharedRecordsCode = "unknown-medium";

/**
 * Construct a `SharedRecords` implementation for `medium` (`records.shared`,
 * defaulting to `"forge"` when omitted). Refuses unknown values as an `Outcome`.
 */
export function openSharedRecords(
  medium: unknown,
  options: SharedRecordsOptions,
): Outcome<SharedRecords, OpenSharedRecordsCode> {
  const chosen: unknown =
    medium === undefined || medium === null ? "forge" : medium;
  if (!isSharedMedium(chosen)) {
    return failed(
      "unknown-medium",
      `records.shared must be one of ${SHARED_MEDIA.join(", ")}: ${String(chosen)}`,
    );
  }
  return ok(buildSharedRecords(chosen, options));
}

function buildSharedRecords(
  medium: SharedMedium,
  options: SharedRecordsOptions,
): SharedRecords {
  switch (medium) {
    case "forge":
      return forgeShared(options);
  }
}
