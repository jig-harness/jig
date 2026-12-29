// Scope: what a person reads about a Jira project that a dispatcher's evidence
// stopped: which project, why, the issue that shows it, and the command that
// confirms. `bind-source list`, `doctor` and Health say the same.
import type { ViewerHealthSummary } from "@jig/protocol/contract";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { trackerPartition } from "../storage/index.ts";
import type { FoundEvidence } from "../storage/jira-evidence.ts";
import { canonicalJson } from "../storage/records.ts";
import { jiraInstanceId, type SourcesConfig } from "./sources-config.ts";

export interface StoppedProject {
  readonly projectId: string;
  readonly projectKey: string;
  readonly repositoryId: string;
  readonly evidence: Pick<FoundEvidence, "reason" | "id" | "atMs"> & {
    /** As people see it, or its ID while the Hub has not read it. */
    readonly issue: string;
  };
  /** Everything that a person has to know before they confirm. */
  readonly hint: string;
  /** The same, as short as Health takes it. */
  readonly card: string;
}

/** The most that Health shows of a reason. */
const CARD_LENGTH = 256;
/** How many other stopped projects are named. `list` has all of them. */
const NAMED = 5;

const isoTime = (ms: number) =>
  ms <= 8_640_000_000_000_000
    ? Temporal.Instant.fromEpochMilliseconds(ms).toString()
    : String(ms);

const WHY = {
  "foreign-marker": {
    what: "comment",
    short: "a claim marker of another server",
    long: "a claim marker of another server",
  },
  "unexplained-change": {
    what: "history entry",
    short: "a change by the Hub's own account that it did not make",
    long: "a change by the Hub's own Jira account that no write of this Hub explains, so another server, a person or an automation rule uses that account",
  },
} as const satisfies Record<
  FoundEvidence["reason"],
  { readonly what: string; readonly short: string; readonly long: string }
>;

const alsoStopped = (keys: readonly string[]) => {
  if (!keys.length) return "";
  const more = keys.length - NAMED;
  const names = keys.slice(0, NAMED).join(", ");
  return ` This confirms the whole site. Look first at what else is stopped there: ${names}${more > 0 ? ` and ${more} more` : ""}.`;
};

/** The stopped projects of the configured site. */
export function stoppedProjects(
  { jira }: Pick<SourcesConfig, "jira">,
  storage: Pick<RecoveredHubStorage, "storedSource" | "sourceItem" | "fence">,
): readonly StoppedProject[] {
  if (!jira) return [];
  const site = jiraInstanceId(jira);
  const stopped = jira.projects.flatMap((project) => {
    const [evidence] =
      storage.storedSource(
        {
          kind: "tracker",
          trackerInstanceId: site,
          trackerNamespace: project.projectId,
        },
        storage.fence.recoveryEpoch,
      )?.evidence ?? [];
    return evidence ? [{ project, evidence }] : [];
  });
  const keys = stopped.map(({ project }) => project.key);
  const command = `main.js bind-source <configuration> confirm ${site}`;
  return stopped.map(({ project, evidence }) => {
    const { itemId, reason, id, atMs } = evidence;
    const issue =
      storage.sourceItem(
        trackerPartition(site),
        canonicalJson([project.projectId, itemId]),
      )?.issueKey ?? `the issue with the ID ${itemId}`;
    const { what, short, long } = WHY[reason];
    const place = `${issue} shows ${long} (${what} ${id}, ${isoTime(atMs)})`;
    const seen = `${issue} shows ${short} (${what} ${id}).`;
    const card = `${seen} Nothing new starts. To confirm: ${command}`;
    return {
      projectId: project.projectId,
      projectKey: project.key,
      repositoryId: project.repositoryId,
      evidence: { issue, reason, id, atMs },
      hint: `The Jira project ${project.key} is stopped: ${place}. Nothing new starts there, and work under way goes on.${alsoStopped(keys.filter((key) => key !== project.key))} Once nothing else serves the project, run: ${command}`,
      card:
        card.length <= CARD_LENGTH
          ? card
          : `${seen.slice(0, 180)} To confirm: see main.js doctor.`,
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
