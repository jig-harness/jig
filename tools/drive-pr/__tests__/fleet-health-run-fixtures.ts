/** Stub dependencies for runs of the fleet-health sensor that only exercise how it reads. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import type { RunDeps } from "../../../packages/harness/src/skills/drive-pr/fleet-health.ts";
import { parseConfig } from "../../../packages/harness/src/skills/drive-pr/lib/fleet-health-config.ts";
import type { PrListing } from "../../../packages/harness/src/skills/drive-pr/lib/fleet-health-sources.ts";

const AT = "2026-09-05T00:00:00Z";
const UNTIL = Date.parse("2026-09-15T00:00:00Z");
export const OPTS = {
  until: "2026-09-15",
  days: 14,
  limit: 600,
  concurrency: 1,
};

const raw = yaml.load(
  readFileSync(join(import.meta.dir, "fixtures/fleet-health.yaml"), "utf8"),
);

export function listing(number: number, updatedAt = AT): PrListing {
  return {
    number,
    title: `pr ${number}`,
    body: "",
    state: "OPEN",
    createdAt: AT,
    mergedAt: null,
    closedAt: null,
    updatedAt,
  };
}

/** Deps whose reads all succeed with nothing to sample; `over` replaces any of them. */
export function runDeps(
  prs: PrListing[],
  over: Partial<RunDeps> = {},
): RunDeps {
  return {
    cfg: parseConfig(raw),
    nowMs: () => UNTIL,
    cadenceMs: () => UNTIL,
    budget: async () => ({ remaining: 5000, resetAt: AT }),
    listCandidates: async () => ({ prs, capped: false, floorStopped: false }),
    reviewedHeads: async () => 0,
    samplePr: async () => {
      throw new Error("no sample needed");
    },
    driveRearms: async () => [],
    prFiles: async () => [],
    prBody: async () => "",
    classifier: null,
    classifierError: "no catalog",
    tracker: null,
    trackerError: "no tracker",
    fetchIssues: async () => new Map(),
    fetchWindowIssues: async () => ({
      followups: [],
      sdlcIssues: [],
      completed: [],
    }),
    fetchEpicActivity: async () => [],
    fetchAcceptedEpics: async () => new Set(),
    fetchEpicComments: async () => ({ uuid: "epic", comments: [] }),
    note: () => undefined,
    ...over,
  };
}
