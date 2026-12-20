/**
 * Whether each item's linked pull request merged, for the parent roll-up
 * (SKILL.md Step 5a) where `pr_open` shares its tracker name with
 * `in_review`. See `shared/pickup/linked-pr.ts` for how the pull requests are found
 * and read.
 *
 * Type: Discovery
 * Input: one or more issue keys in the configured tracker's shape.
 * Output: JSON `{ "<KEY>": { pullRequest, pulls, reason } }`, where
 *   `pullRequest` is `merged`, `open`, `none` or `unreadable`.
 *
 * Usage:
 *     jig skill do-item linked-pr "<KEY>" ["<KEY>" ...]
 *
 * Exit codes: 0 read (an item whose read failed is `unreadable`, not an
 * error), 2 usage, 1 the tracker, the repository or its integration branch
 * cannot be read, so no item can be.
 */

import {
  consumerRoot,
  readConfig,
} from "../../../../../plugin/shared/consumer.ts";
import { baseBranch } from "../../../../../plugin/shared/drive/overlay.ts";
import { prPolicy } from "../../../../../plugin/shared/drive/pr-policy.ts";
import { forgeReads } from "../../../../../plugin/shared/pickup/forge-reads.ts";
import {
  type LinkedPr,
  readLinkedPr,
} from "../../../../../plugin/shared/pickup/linked-pr.ts";
import { trackerConfigFrom } from "../../../../../plugin/shared/tracker/config.ts";
import {
  homeRepo,
  remoteUrl,
  repoFromRemote,
  slug,
} from "../../../../../plugin/shared/tracker/github/refs.ts";
import { openTracker } from "../../../../../plugin/shared/tracker/index.ts";
import { issueKeysOrNull } from "../../../../../plugin/shared/tracker/keys.ts";
import type { Tracker } from "../../../../../plugin/shared/tracker/port.ts";

type Keys = NonNullable<ReturnType<typeof issueKeysOrNull>>;

/** The inputs as issue keys, or the first one that is not one. */
function normalizeKeys(
  inputs: string[],
  keys: Keys,
): { items: string[] } | { bad: string } {
  const items: string[] = [];
  for (const input of inputs) {
    const key = keys.normalize(input);
    if (key === null) return { bad: input };
    items.push(key);
  }
  return { items };
}

/** The GitHub tracker's `owner/name`, or undefined for another adapter. */
function githubTrackerRepository(url: string | null): string | undefined {
  const config = trackerConfigFrom(readConfig());
  return config.adapter === "github"
    ? slug(homeRepo(config.github.repository, () => url))
    : undefined;
}

export async function main(argv: string[]): Promise<number> {
  const inputs = argv;
  if (inputs.length === 0 || inputs.some((a) => a.startsWith("-"))) {
    console.error('usage: jig skill do-item linked-pr "<KEY>" ["<KEY>" ...]');
    return 2;
  }
  const keys = issueKeysOrNull();
  if (keys === null) {
    console.error("ERROR: the tracker configuration cannot be read");
    return 1;
  }
  const normalized = normalizeKeys(inputs, keys);
  if ("bad" in normalized) {
    console.error(
      `not an issue key of this tracker: ${normalized.bad} (e.g. ${keys.example})`,
    );
    return 2;
  }
  const { items } = normalized;
  const root = consumerRoot();
  const url = remoteUrl(root);
  const repo = url === null ? null : repoFromRemote(url);
  if (repo === null) {
    console.error(
      `ERROR: the git remote (${url ?? "none"}) is not a github.com repository`,
    );
    return 1;
  }
  const trunk = await baseBranch(root);
  if (trunk === null) {
    console.error(
      "ERROR: the integration branch is unknown: set repository.base_branch in .config/jig.yaml",
    );
    return 1;
  }
  let tracker: Tracker;
  try {
    tracker = openTracker();
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  let trackerRepository: string | undefined;
  try {
    trackerRepository = githubTrackerRepository(url);
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const policy = prPolicy();
  const reads = forgeReads(tracker, root, slug(repo));
  const out: Record<string, LinkedPr> = {};
  for (const key of items)
    out[key] = await readLinkedPr(key, {
      reads,
      repository: slug(repo),
      keySource: keys.source,
      trunk,
      trackerRepository,
      bodyLinkRequired: policy.issueLink !== "none",
    });
  console.log(JSON.stringify(out));
  return 0;
}
