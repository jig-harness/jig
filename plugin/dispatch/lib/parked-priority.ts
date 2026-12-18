/** Apply the repository's priorities policy to an automatic conflict re-drive of a parked PR. */
import { openTracker } from "../../skills/do-item/scripts/lib/tracker/index.ts";
import type {
  Issue,
  Tracker,
} from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { classify, type Classified } from "../../shared/priorities/classify.ts";
import type { SnapshotItem } from "../../shared/priorities/snapshot.ts";
import { policyReason } from "../../shared/priorities/start-policy.ts";
import { snapshotItem } from "./priorities-snapshot.ts";
import { heldTo } from "./sources/bounded.ts";
import {
  branchPattern,
  trackerConfigOf,
} from "../../skills/do-item/scripts/lib/dispatch-section.ts";
import { rerunBound, type TickContext } from "./tick-context.ts";
import type { RepoObservation } from "./tick-observe.ts";
import type { PreparedPriorities } from "./tick-priorities.ts";
import { failureText } from "../../shared/failure-text.ts";
import type { DrivenPr } from "./types.ts";
import { workLinks } from "../../skills/followup/scripts/lib/work-links.ts";

function baseOnly(drive: DrivenPr): boolean {
  const { evidence } = drive;
  return (
    drive.class === "stale" &&
    drive.stale?.conflictStop === true &&
    evidence.exit === DRIVE_EXIT.HITL_PARKED &&
    typeof evidence.parkedHead === "string" &&
    evidence.parkedHead === evidence.headSha
  );
}

function fromIssue(issue: Issue, scope: string): SnapshotItem {
  const { parent, children, ...fields } = issue;
  const item = snapshotItem(
    {
      ...fields,
      hasOpenChildren: children.length > 0,
    },
    {
      scope,
      children: children.map((child) => child.identifier),
    },
  );
  return {
    ...item,
    parent: parent?.identifier ?? null,
    gaps: item.gaps.filter((gap) => gap !== "parent"),
  };
}

/** A missing item or incomplete ancestry cannot establish that the work is outside every objective. */
async function lineage(
  key: string,
  scope: string,
  records: PreparedPriorities["records"],
  read: (key: string) => Promise<Issue | null>,
): Promise<Outcome<SnapshotItem[], "unresolved">> {
  const items: SnapshotItem[] = [];
  const seen = new Set<string>();
  let next: string | null = key;
  while (next !== null) {
    if (seen.has(next))
      return failed(
        "unresolved",
        `tracker ancestry forms a cycle through ${next}`,
      );
    if (seen.size === 20)
      return failed(
        "unresolved",
        `tracker ancestry extends past the read limit at ${next}`,
      );
    seen.add(next);
    const issue = await read(next);
    if (issue === null)
      return failed("unresolved", `the tracker did not return ${next}`);
    const item = fromIssue(issue, scope);
    items.push(item);
    next = records.length === 0 ? null : item.parent;
  }
  return ok(items);
}

function readOnce(tracker: Tracker, context: TickContext) {
  const seen = new Map<string, Promise<Issue | null>>();
  const bound = rerunBound(context);
  return (key: string) => {
    const known = seen.get(key);
    if (known !== undefined) return known;
    const read = context.reads.pool.run(() =>
      heldTo(() => tracker.getIssue(key), bound),
    );
    seen.set(key, read);
    return read;
  };
}

function canRedrive(item: Classified): boolean {
  return (
    item.lane === "urgent" ||
    item.lane === "bug-high" ||
    item.placement !== null ||
    Object.keys(item.owners).length > 0 ||
    item.alsoIn.length > 0
  );
}

async function holdReason(
  keys: string[],
  scope: string,
  prepared: PreparedPriorities,
  read: (key: string) => Promise<Issue | null>,
): Promise<Outcome<string | null, "unresolved">> {
  const reasons = [];
  for (const key of keys) {
    const items = await lineage(key, scope, prepared.records, read);
    if (!items.ok) return items;
    const item = classify(
      items.value,
      prepared.records,
      prepared.allocationBlocked,
      prepared.policy.objectiveBugs,
    )[0];
    if (item === undefined || canRedrive(item)) return ok(null);
    const why =
      item.lane === "bug-other" && prepared.policy.holdOtherBugs
        ? "repository policy pauses bug-other"
        : policyReason(prepared.policy.unallocated, item.item);
    if (why === null) return ok(null);
    reasons.push(`${key}: ${why}`);
  }
  return ok(reasons.join("; ") || null);
}

function trackerFor({ opened }: RepoObservation): Tracker | null {
  try {
    return openTracker(
      trackerConfigOf(opened.values, opened.repo.slug),
      opened.repo.path,
    );
  } catch (error) {
    opened.report.records.push({
      record: "tracker",
      source: opened.repo.slug,
      ok: false,
      detail: `the parked re-drive policy could not open the tracker: ${failureText(error)}`,
    });
    return null;
  }
}

/** A new head, explicit re-arm, answered park or objective membership keeps the normal re-drive path. */
export async function parkOffObjective(
  context: TickContext,
  observation: RepoObservation,
  prepared: PreparedPriorities,
): Promise<void> {
  const { opened, tracked, forge } = observation;
  const { keys, issueRepository } = tracked;
  if (
    (prepared.policy.unallocated === "start" &&
      !prepared.policy.holdOtherBugs) ||
    keys === null ||
    !forge.ok ||
    forge.linkTexts === undefined ||
    !observation.drives.some(baseOnly) ||
    !prepared.read.complete ||
    prepared.allocationBlocked !== null
  )
    return;
  const { repo } = opened;
  const links = workLinks(forge.linkTexts, {
    keys,
    branchPattern: branchPattern(opened.values),
    repository: repo.slug,
    issueRepository,
  });
  const tracker = tracked.tracker ?? opened.tracker ?? trackerFor(observation);
  if (tracker === null) return;
  const read = readOnce(tracker, context);
  observation.drives = await Promise.all(
    observation.drives.map(async (drive) => {
      if (!baseOnly(drive) || observation.held.has(drive.number)) return drive;
      const linked = links.itemsOf(drive.number);
      if (linked === null || linked.length === 0) return drive;
      const hold = await holdReason(
        linked,
        issueRepository ?? repo.slug,
        prepared,
        read,
      ).catch((error: unknown) =>
        failed("unresolved", failureText(error), error),
      );
      if (!hold.ok) {
        opened.report.records.push({
          record: "tracker",
          source: `PR #${drive.number}`,
          ok: false,
          detail: `the parked re-drive policy could not establish objective membership: ${hold.failure.reason}`,
        });
        return drive;
      }
      const why = hold.value;
      if (why === null) return drive;
      const { stale: _stale, ...parked } = drive;
      return {
        ...parked,
        class: "parked",
        why: `waiting under the repository's priorities policy (${why}). A new pull request head, an answer, an explicit re-arm, or objective membership can resume it`,
        evidence: { ...parked.evidence, prioritiesPark: true },
      };
    }),
  );
}
