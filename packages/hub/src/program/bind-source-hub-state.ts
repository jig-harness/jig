// Scope: read-only Hub store state for the installed `bind-source` Linear offer
// preview. It reads recorded controls, offers, and attempts without writing to
// the database, and reports nothing before a Hub has provisioned its store.
import { existsSync } from "node:fs";
import type { GithubRepository } from "../intake/github-reader.ts";
import { readStored } from "../storage/connection.ts";
import { type PickupWork, pickupReadOperations } from "../storage/pickups.ts";
import { isProvisioned } from "../storage/program.ts";
import {
  type RepoHoldLabels,
  repoHoldLabels,
} from "../storage/repo-hold-labels.ts";
import type { ProvisionConfig } from "./config.ts";
import { linearIssueNames } from "./pickup-input.ts";
import { GITHUB_FORGE } from "./sources-config.ts";

export interface HubPickupPreview
  extends Pick<PickupWork, "quarantine" | "issues"> {
  readonly holdLabels: RepoHoldLabels;
}

/** Read the Hub's pickup state for one Linear team without writing anything. */
export function readHubPickupPreview(options: {
  readonly storage: ProvisionConfig["storage"];
  readonly organizationId: string;
  readonly teamId: string;
  readonly repository: GithubRepository;
  readonly pickupLabel: string | undefined;
  readonly nowMs: () => number;
}): HubPickupPreview | undefined {
  const { databasePath } = options.storage;
  const label = options.pickupLabel;
  if (label === undefined || !existsSync(databasePath)) return undefined;
  let provisioned = false;
  try {
    provisioned = isProvisioned(databasePath);
  } catch {
    provisioned = false;
  }
  if (!provisioned) return undefined;
  const names = linearIssueNames(GITHUB_FORGE, {
    organizationId: options.organizationId,
    teams: [{ teamId: options.teamId, repository: options.repository }],
  });
  return readStored(options.storage, (db) => {
    const work = pickupReadOperations(db, options.nowMs).pickupWork({
      partition: names.partition,
      repositoryIds: [options.teamId],
      label,
      workIdOf: names.workIdOf,
    });
    return {
      issues: work.issues,
      quarantine: work.quarantine,
      holdLabels: repoHoldLabels(db, options.repository.repositoryId),
    };
  });
}
