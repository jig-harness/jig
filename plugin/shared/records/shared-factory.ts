/**
 * Factory for `SharedRecords` (`shared.ts`), selected by the machine file's
 * `records.shared` value. Every caller opens shared records here rather than
 * instantiating a medium implementation directly, so the hub plugs in behind
 * the same configuration key: `hub` fronts the forge's records with the hub's
 * grant (`plugin/hub/host/shared-records.ts`) in a process that holds a hub
 * claim session (the dispatcher's tick), and is the forge's records alone in
 * any other process, so the host credential never reaches an agent session.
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
import type { HubClaims } from "../../hub/host/claim-session.ts";
import { hubFronted } from "../../hub/host/shared-records.ts";

/** A process's hub claim session, for the `hub` medium. */
export interface SharedHubSession {
  claims: HubClaims;
  /** The dispatcher's state root, where the host keeps the leases it holds. */
  root: string;
  /** The hub this host enrolled with (the pinned fingerprint), which keys its lease book. */
  fingerprint: string;
  /** Whether the hub serves `repo` for this host. */
  serves?: (repo: string) => boolean;
  /** The claims a listing the caller already read holds, for the attempt a drive asks the hub for; the forge's own read when absent. */
  list?: SharedRecords["list"];
}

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
  /** For the `hub` medium: the process's hub claim session; the forge's records alone without one. */
  hub?: SharedHubSession;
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
    case "hub": {
      const forge = forgeShared(options);
      if (options.hub === undefined) return { ...forge, medium: "hub" };
      return hubFronted(forge, {
        hub: options.hub.claims,
        root: options.hub.root,
        fingerprint: options.hub.fingerprint,
        ...(options.record === undefined ? {} : { record: options.record }),
        ...(options.hub.serves === undefined
          ? {}
          : { serves: options.hub.serves }),
        ...(options.hub.list === undefined ? {} : { list: options.hub.list }),
      });
    }
  }
}
