import { shapeOfKey } from "../skills/do-item/scripts/lib/tracker/keys.ts";
import { layeredConfig } from "../shared/consumer.ts";
import { attempt } from "../shared/outcome.ts";
import { isRecordId, readRecord } from "./lib/launches.ts";
import {
  delegateRelease,
  bareVersionOf,
  hasReleaseNeed,
  prefixedTag,
  reserveRelease,
  tagPrefixOf,
  type OwedPlanState,
} from "./lib/release-needs.ts";
import { releaseTag } from "../shared/records/release-tags.ts";
import { sameToken } from "./result.ts";

/** The prefix of the release tags of the repository at `path`: its `changelog.tag_prefix`, else `v`; `null`, with the reason on stderr, when its configuration does not read. */
function tagPrefixAt(path: string): string | null {
  const values = attempt(
    "unreadable",
    "the repository's configuration does not read",
    () => layeredConfig(path).values,
  );
  if (values.ok) return tagPrefixOf(values.value);
  console.error(
    `jig dispatch release-owed: ${values.failure.reason}; the release is recorded as named, and the tick matches a bare version against its prefixed tag`,
  );
  return null;
}

/** The tag `named` is recorded as: itself when it is already recorded, else the tag the repository's prefix makes of a bare version, unless that version is already recorded bare. */
function recordedTag(repo: string, repoPath: string, named: string): string {
  // A version already recorded, bare or prefixed, keeps its row: tag observation matches a bare row against the prefixed tag.
  const prefix = hasReleaseNeed(repo, named) ? null : tagPrefixAt(repoPath);
  if (prefix === null) return named;
  const bare = bareVersionOf(named, prefix);
  return bare !== null && hasReleaseNeed(repo, bare)
    ? bare
    : prefixedTag(named, prefix);
}

/** Reserve the release's filing, then attach the tracker item before completing the follow-up; `state`, the version's state in the tag plan, is kept for the release decision. A bare version is recorded as the tag the repository's prefix makes of it, unless it is already recorded bare. */
export function releaseOwedMain(
  id: string,
  token: string,
  named: string,
  item?: string,
  state?: OwedPlanState,
): number {
  const record = isRecordId(id) ? readRecord(id) : null;
  if (record?.action !== "followup" || !sameToken(record.token, token)) {
    console.error(
      "jig dispatch release-owed: expected a follow-up record and its token",
    );
    return 2;
  }
  const tag = recordedTag(record.repo, record.repoPath, named);
  if (!releaseTag(tag) || (item !== undefined && shapeOfKey(item) === null)) {
    console.error(
      "jig dispatch release-owed: expected a release tag and, when supplied, a canonical tracker item",
    );
    return 2;
  }
  if (record.followupOwner === false && item !== undefined) {
    console.error(
      "jig dispatch release-owed: the repository owner files the delegated release",
    );
    return 2;
  }
  const written =
    record.followupOwner === false
      ? delegateRelease(record.repo, tag, id)
      : reserveRelease(record.repo, tag, id, item, undefined, state);
  if (!written.ok) {
    console.error(`jig dispatch release-owed: ${written.failure.reason}`);
    return 2;
  }
  console.log(JSON.stringify(written.value));
  return 0;
}
