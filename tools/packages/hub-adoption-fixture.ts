// Scope: a Hub whose configuration lists pull request authors, with the look
// that takes their pull requests over.
import { effectDigest } from "../../packages/protocol/src/effect-journal.ts";
import type { LogInput } from "../../packages/hub/src/core/log-record.ts";
import {
  createAdoptions,
  logAdoption,
} from "../../packages/hub/src/program/adoptions.ts";
import { trackerKeysFor } from "../../packages/hub/src/program/awaited-issues.ts";
import type { TrackerKeys } from "../../packages/hub/src/storage/awaited-issue.ts";
import { createTakeOver } from "../../packages/hub/src/program/take-over.ts";
import {
  FOREIGN_REPO_ID,
  OWNER_ID,
  REPO_ID,
  TEAM,
  WORKSPACE,
} from "./hub-intake-fixture.ts";
import {
  list,
  PULL,
  pullAnswer,
  pullsAnswer,
  REPOSITORY,
  success,
} from "./hub-read-fixture.ts";
import {
  merged,
  openTakeover,
  PULL_WORK,
  REPO,
  show,
  type Shown,
} from "./hub-takeover-fixture.ts";

export const BOT = {
  author: { __typename: "Bot", login: "dependency-bot", databaseId: 77 },
};
export const AUTHORS = ["dependency-bot[bot]", "Person-501"];
export const never = new AbortController().signal;
export const OTHER = {
  ...REPOSITORY,
  repositoryId: String(FOREIGN_REPO_ID),
  name: "ungranted",
};
export const OTHER_REPO = "example-owner/ungranted";

export async function openAdoption(
  takeOverAuthors: readonly string[] = AUTHORS,
  secondRepository = false,
  /** The repository of the issues of a Linear team that serves this one. */
  linearRepository?: string,
) {
  const teamRepositories =
    linearRepository === undefined
      ? undefined
      : new Map([[TEAM, linearRepository]]);
  const teamKeys = new Map<string, TrackerKeys>();
  const trackerKeys = () => trackerKeysFor(source, String(REPO_ID), teamKeys);
  const on = await openTakeover({
    takeOverAuthors,
    ...(teamRepositories ? { teamRepositories } : {}),
    repositories: [
      {
        repositoryId: String(REPO_ID),
        repoId: REPO,
        workPartition: PULL.partition,
        trackerWork: true,
        trackerKeys,
      },
      ...(secondRepository
        ? [{ repositoryId: OTHER.repositoryId, repoId: OTHER_REPO }]
        : []),
    ],
  });
  const told: string[] = [];
  const entries: LogInput[] = [];
  const log = logAdoption({ log: (entry) => void entries.push(entry) });
  const clock = {
    wallMs: on.scratch.clock.now,
    sleep: () => Promise.resolve("elapsed" as const),
  };
  const linear = teamRepositories && {
    organizationId: WORKSPACE,
    teams: [
      {
        teamId: TEAM,
        repository:
          linearRepository === OTHER.repositoryId ? OTHER : REPOSITORY,
      },
    ],
    issueNumbered: on.reads.linear.issueNumbered,
  };
  const source = {
    ...on.source,
    ...(linear ? { linear } : {}),
    ...(secondRepository
      ? { repositories: [...on.source.repositories, OTHER] }
      : {}),
  };
  on.reads.answer("JigMergedPulls", () => pullsAnswer([]));
  function adoptions() {
    const storage = on.store();
    return createAdoptions({
      storage,
      clock,
      source,
      teamKeys,
      takeOver: createTakeOver({ storage, clock, source }),
      onAnswer: (workId, refused, holders) => {
        log(workId, refused, holders);
        told.push(
          `${workId} ${refused?.code ?? "taken"}${holders?.length ? ` by ${holders.join(" ")}` : ""}`,
        );
      },
    });
  }
  let look = adoptions();
  return Object.assign(on, {
    told,
    entries,
    look: () => look(never),
    async restart() {
      await on.hub.restart();
      teamKeys.clear();
      look = adoptions();
    },
    /** The first read shows who opened it, and the next one reads it whole. */
    async sees(shown: Shown) {
      on.reads.answer("JigPull", () => pullAnswer({ ...shown.more }));
      await on.reads.refresher.refresh(PULL);
      await on.read(shown);
      await look(never);
    },
    /** The labels of the team's issues send them to this repository now. */
    routesTo: (repositoryId: string) =>
      teamRepositories?.set(TEAM, repositoryId),
    isTaken: () => on.store().isTakenOver(PULL_WORK),
    /** The host asks to launch the follow-up it claimed. */
    reserveLaunch(
      lease: Exclude<Awaited<ReturnType<typeof on.claim>>, string>,
    ) {
      const nowMs = on.scratch.clock.now();
      const launch = {
        workId: lease.workId,
        attempt: lease.attempt,
        effectKind: "launch",
        target: {
          workflow: "followup.execute",
          model: "local",
          workspaceDigest: `sha256:${"e".repeat(64)}`,
          bindingAuthorityGeneration: 1,
        },
      } as const;
      return on.store().reserveEffect({
        ...on.host(),
        ...launch,
        id: "reserve-followup",
        reservationId: "d".repeat(32),
        leaseId: lease.leaseId,
        authorityGeneration: 1,
        expectedEvidenceRevision: lease.evidenceRevision,
        nowMs,
        evidenceDeadlineAtMs: nowMs + 30_000,
        effectDigest: effectDigest(launch),
      });
    },
  });
}

export type Adoption = Awaited<ReturnType<typeof openAdoption>>;

/** A listed author's pull request, merged at this time. */
export function botMerge(mergedAt: string) {
  return {
    ...BOT,
    ...merged,
    mergedAt,
    mergeCommit: {
      ...merged.mergeCommit,
      parents: list([{ oid: "d".repeat(40) }]),
    },
  };
}

/** The merged listing answers with this one merge from now on. */
export function listsMerge(on: Adoption, more: Record<string, unknown>) {
  on.reads.answer("JigMergedPulls", () =>
    success({
      repository: {
        databaseId: REPO_ID,
        owner: { databaseId: OWNER_ID },
        pullRequests: list([{ number: 7, ...more }]),
      },
    }),
  );
  on.reads.answer("JigPull", () => pullAnswer(more));
  show(on.reads, { more });
}
