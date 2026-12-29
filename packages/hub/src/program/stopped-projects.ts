// Scope: what a person reads about a Jira project that a dispatcher's evidence
// stopped: which project, why, the issue that shows it, and the command that
// confirms. `bind-source list`, `doctor` and Health say the same.
import type { ViewerHealthSummary } from "@jig/protocol/contract";
import {
  type EvidenceOf,
  type RecoveredHubStorage,
  trackerPartition,
} from "../storage/index.ts";
import { type FoundEvidence, MAX_KEPT } from "../storage/jira-evidence.ts";
import { canonicalJson } from "../storage/records.ts";
import { jiraInstanceId, type SourcesConfig } from "./sources-config.ts";

/** One piece of evidence, as people see it. */
export interface ShownEvidence
  extends Pick<FoundEvidence, "reason" | "id" | "atMs"> {
  /** The key of the issue, or its ID while the Hub has not read it. */
  readonly issue: string;
}

export interface StoppedProject {
  readonly projectId: string;
  readonly projectKey: string;
  readonly repositoryId: string;
  /** All that the Hub keeps. */
  readonly evidence: readonly ShownEvidence[];
  /** Says that more came than the Hub keeps, and up to when a confirmation
   * covers it. */
  readonly notListed?: string;
  /** Everything that a person has to know before they confirm. */
  readonly hint: string;
  /** The first piece and how many more there are, as short as Health takes it. */
  readonly card: string;
}

/** The most that Health shows of a reason. */
const CARD_LENGTH = 256;

const isoTime = (ms: number) =>
  ms <= 8_640_000_000_000_000
    ? Temporal.Instant.fromEpochMilliseconds(ms).toString()
    : String(ms);

const WHY = {
  "foreign-marker": {
    what: "comment",
    short: "a claim marker of another server",
    brief: "another server's comment",
    long: "a claim marker of another server",
    so: "",
  },
  "unexplained-change": {
    what: "history entry",
    short: "a change by the Hub's own account that it did not make",
    brief: "unexplained history entry",
    long: "a change by the Hub's own Jira account that no write of this Hub explains",
    so: " Another server, a person or an automation rule uses that account.",
  },
} as const satisfies Record<
  FoundEvidence["reason"],
  Readonly<Record<"what" | "short" | "brief" | "long" | "so", string>>
>;

/** Every piece, under what it shows. */
function shownBy(evidence: readonly ShownEvidence[]) {
  const reasons = [...new Set(evidence.map(({ reason }) => reason))];
  const places = (of: FoundEvidence["reason"]) =>
    evidence
      .filter(({ reason }) => reason === of)
      .map(
        ({ issue, id, atMs }) =>
          `${issue} (${WHY[of].what} ${id}, ${isoTime(atMs)})`,
      )
      .join(", ");
  const said = reasons.map((of) => `${WHY[of].long} in ${places(of)}`);
  return `${said.join("; ")}.${reasons.map((of) => WHY[of].so).join("")}`;
}

const NOT_LISTED = `More evidence than these ${MAX_KEPT} pieces came. The rest is not listed. The confirmation covers it too, up to five minutes before the confirmation.`;

/** The first piece and how many more there are, with all that a person needs to
 * find and confirm it. A long key leaves less room, and the last form always
 * fits. */
function cardOf(
  { itemId, id, reason }: FoundEvidence,
  issue: string,
  { more, hasUnlisted }: { more: number; hasUnlisted: boolean },
  command: string,
) {
  const { what, short, brief } = WHY[reason];
  const rest = more ? ` and ${more} more (see doctor)` : "";
  const unlisted = hasUnlisted
    ? " More came, not listed. The confirmation covers it up to five minutes before."
    : "";
  const last = hasUnlisted
    ? `Issue ID ${itemId}, ${brief} ${id}${rest}, plus unlisted. Confirms all to 5 min ago: ${command}`
    : `Issue ID ${itemId}, ${brief} ${id}${rest}. To confirm: ${command}`;
  return (
    [
      `${issue} shows ${short} (${what} ${id})${rest}.${unlisted} Nothing new starts. To confirm: ${command}`,
      `${issue}, ${brief} ${id}${rest}.${unlisted} To confirm: ${command}`,
    ].find((text) => text.length <= CARD_LENGTH) ?? last
  );
}

/** Every other project that the same word starts again. */
const alsoStopped = (keys: readonly string[]) =>
  keys.length
    ? ` This confirms every configured project of the site. Look first at what else is stopped there: ${keys.join(", ")}.`
    : "";

/** The stopped projects of the configured site. `evidenceOf` is what the store
 * keeps now, or what a confirmation settled. */
export function stoppedProjects(
  { jira }: Pick<SourcesConfig, "jira">,
  storage: Pick<RecoveredHubStorage, "storedSource" | "sourceItem" | "fence">,
  evidenceOf: EvidenceOf = (subject) =>
    storage.storedSource(subject, storage.fence.recoveryEpoch),
): readonly StoppedProject[] {
  if (!jira) return [];
  const site = jiraInstanceId(jira);
  const stopped = jira.projects.flatMap((project) => {
    const { evidence: kept, hasUnlisted = false } =
      evidenceOf({
        kind: "tracker",
        trackerInstanceId: site,
        trackerNamespace: project.projectId,
      }) ?? {};
    const [first] = kept ?? [];
    return kept && first ? [{ project, kept, first, hasUnlisted }] : [];
  });
  const keys = stopped.map(({ project }) => project.key);
  const command = `main.js bind-source <configuration> confirm ${site}`;
  return stopped.map(({ project, kept, first, hasUnlisted }) => {
    const issueOf = (item: string) =>
      storage.sourceItem(
        trackerPartition(site),
        canonicalJson([project.projectId, item]),
      )?.issueKey ?? `the issue with the ID ${item}`;
    const shown = ({ itemId, reason, id, atMs }: FoundEvidence) => ({
      issue: issueOf(itemId),
      reason,
      id,
      atMs,
    });
    const evidence = kept.map(shown);
    const more = kept.length - 1;
    return {
      projectId: project.projectId,
      projectKey: project.key,
      repositoryId: project.repositoryId,
      evidence,
      ...(hasUnlisted ? { notListed: NOT_LISTED } : {}),
      hint: `The Jira project ${project.key} is stopped: ${shownBy(evidence)}${hasUnlisted ? ` ${NOT_LISTED}` : ""} Nothing new starts there, and work under way goes on.${alsoStopped(keys.filter((key) => key !== project.key))} Once nothing else serves the project, run: ${command}`,
      card: cardOf(
        first,
        issueOf(first.itemId),
        { more, hasUnlisted },
        command,
      ),
    };
  });
}

/** How Health names the entry of a stopped project. */
const STOPPED = "stopped-project";

/** One entry for each stopped project whose repository the viewer may see. */
export const stoppedProjectCards = (
  projects: readonly StoppedProject[],
  seen: ReadonlySet<string>,
): NonNullable<ViewerHealthSummary["sourceReads"]> =>
  projects
    .filter(({ repositoryId }) => seen.has(repositoryId))
    .map(({ projectKey, card }) => ({
      source: "jira",
      name: `${STOPPED} ${projectKey}`,
      state: "refused",
      readAtMs: null,
      reason: card,
    }));
