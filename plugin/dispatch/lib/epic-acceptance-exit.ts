/** The wrapper settles the same claim the owner tick verified before launch. */
import { currentIso } from "../../shared/time.ts";
import { openTracker } from "../../skills/do-item/scripts/lib/tracker/index.ts";
import { settleEpicRecordClaim } from "./epic-acceptance-claims.ts";
import { defaultBranchConfig } from "./forge.ts";
import { settleEnds, type ReadRecord } from "./launches.ts";
import { readSection, trackerConfigOf } from "./section.ts";
import { failureText } from "./text.ts";

export async function settleEpicAcceptanceAtExit(
  record: ReadRecord,
  host: string,
  root: string,
): Promise<string[]> {
  const { epicAccept, repoPath, repo, id } = record.record;
  if (epicAccept === undefined) return [];
  const { defaultBranch } = epicAccept;
  const signal = AbortSignal.timeout(10_000);
  try {
    const file = await defaultBranchConfig(
      { slug: repo, path: repoPath, defaultBranch },
      signal,
    );
    if (!file.ok) return [file.failure.reason];
    const read = readSection(file.value, `${repo}@${defaultBranch}`);
    if (!read.ok) return [read.failure.reason];
    const config = trackerConfigOf(read.value.values, repo);
    const settled = await settleEpicRecordClaim(
      openTracker(config, repoPath, signal),
      record,
      host,
      signal,
    );
    if (!settled.ok) return [settled.failure.reason];
    settleEnds([id], currentIso(), root);
    return [];
  } catch (error) {
    return [failureText(error)];
  }
}
