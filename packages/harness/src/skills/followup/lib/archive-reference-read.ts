import type { Tracker } from "../../../../../../plugin/shared/tracker/port.ts";
import {
  ArchiveReferenceError,
  type ArchiveReferenceCheck,
  archivedReferences,
} from "./item-status.ts";
import { type RunFile, writeRun } from "./run.ts";

/** Remove stale archive evidence before a new status scan begins. */
export function clearArchiveReferenceEvidence(dir: string, run: RunFile): void {
  const {
    archivedReferences: _archivedReferences,
    closedAtMergeReferences: _closedAtMergeReferences,
    archiveReferenceFailures: _archiveReferenceFailures,
    ...clearedRun
  } = run;
  writeRun(dir, clearedRun);
}

/** Read every archive status and retain the completed partial scan on failure. */
export async function readArchiveReferences(
  run: RunFile,
  archiveStatus: NonNullable<Tracker["archiveStatus"]>,
  tracker: Tracker,
  timeoutMs: number,
): Promise<{
  read: ArchiveReferenceCheck;
  failure: ArchiveReferenceError | null;
}> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return {
      read: await archivedReferences(run.facts, (key) =>
        archiveStatus.call(tracker, key, signal),
      ),
      failure: null,
    };
  } catch (error) {
    if (!(error instanceof ArchiveReferenceError)) throw error;
    return { read: error.check, failure: error };
  }
}
