// Scope: read-only Hub store state for the installed `bind-source` Linear offer
// preview. It reads recorded controls, offers, attempts, and takeovers without
// writing to the database, and reports nothing before a Hub has provisioned its
// store.
import type { GithubRepository } from "../intake/github-reader.ts";
import { issueTarget } from "../intake/targets.ts";
import { readStored } from "../storage/connection.ts";
import {
  pickupReadOperations,
  type PickupWorkStates,
} from "../storage/pickups.ts";
import { isProvisioned } from "../storage/program.ts";
import {
  type RepoHoldLabels,
  repoHoldLabels,
} from "../storage/repo-hold-labels.ts";
import {
  BindSourceError,
  type LinearCheckIssue,
} from "./bind-source-client.ts";
import { liveCandidateIssueIds } from "./bind-source-preview.ts";
import type { ProvisionConfig } from "./config.ts";
import { linearIssueNames } from "./pickup-input.ts";
import { GITHUB_FORGE } from "./sources-config.ts";

export interface HubPickupPreview extends PickupWorkStates {
  readonly holdLabels: RepoHoldLabels;
}

export interface HubPickupPreviewOptions {
  readonly storage: ProvisionConfig["storage"];
  readonly organizationId: string;
  readonly teamId: string;
  readonly repository: GithubRepository;
  readonly candidateIssueIds: readonly string[];
  readonly nowMs: () => number;
}

/** Read the Hub's pickup state for live Linear candidates without writing anything. */
export function readHubPickupPreview(
  options: HubPickupPreviewOptions,
): HubPickupPreview | undefined {
  const { databasePath } = options.storage;
  if (!isProvisioned(databasePath)) return undefined;
  const names = linearIssueNames(GITHUB_FORGE, {
    organizationId: options.organizationId,
    teams: [{ teamId: options.teamId, repository: options.repository }],
  });
  const items = options.candidateIssueIds.map((id) =>
    issueTarget(options.teamId, id),
  );
  return readStored(options.storage, (db) => {
    const work = pickupReadOperations(db, options.nowMs).pickupWorkStates({
      partition: names.partition,
      items,
      workIdOf: names.workIdOf,
    });
    return {
      nowMs: work.nowMs,
      states: work.states,
      quarantine: work.quarantine,
      holdLabels: repoHoldLabels(db, options.repository.repositoryId),
    };
  });
}

/** Read Hub preview state for `bind-source check`, reporting unreadable stores
 * as a `databasePath` operator error. */
export function readCheckHubPickupPreview(
  options: Omit<HubPickupPreviewOptions, "candidateIssueIds"> & {
    readonly issues: readonly LinearCheckIssue[];
    readonly teamRepositories: Readonly<Record<string, string>> | undefined;
    readonly pickupLabel: string | undefined;
  },
): HubPickupPreview | undefined {
  const candidateIssueIds = liveCandidateIssueIds(options.issues, {
    checkedTeamIds: new Set([options.teamId]),
    teamRepositories: options.teamRepositories,
    pickupLabel: options.pickupLabel,
  });
  try {
    return readHubPickupPreview({ ...options, candidateIssueIds });
  } catch (error) {
    const detail =
      error instanceof Error && error.message
        ? error.message
        : "unreadable Hub database";
    throw new BindSourceError(
      "databasePath",
      `Could not read Hub store state (${detail}).`,
    );
  }
}
