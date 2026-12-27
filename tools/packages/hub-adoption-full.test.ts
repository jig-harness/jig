// Scope: the look that takes over listed authors' pull requests, while all
// repair places stay full: which waiting ones it tells, and when.
import { expect, test } from "bun:test";
import type { GithubRepository } from "../../packages/hub/src/intake/index.ts";
import {
  type AdoptionOptions,
  createAdoptions,
} from "../../packages/hub/src/program/adoptions.ts";
import type { IssueSource } from "../../packages/hub/src/program/issue-offers.ts";
import { unchanged } from "../../packages/hub/src/storage/connection.ts";
import { FOREIGN_REPO_ID, FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import { REPOSITORY } from "./hub-read-fixture.ts";

const AUTHORS = ["dependency-bot[bot]"];
const never = new AbortController().signal;
const OTHER = { ...REPOSITORY, repositoryId: String(FOREIGN_REPO_ID) };
const workOf = (number: number) => `pull:${FORGE}:${REPO_ID}:${number}`;

/** Storage whose repair places stay full, for looks that never take one over. */
function fullStorage(due: (repositoryId: string) => readonly number[]) {
  const holders = [1, 2, 3].map((number) => ({
    workId: workOf(number),
    place: "round" as const,
  }));
  return {
    decisions: () => 0,
    hostsAnnounced: () => 0,
    quarantine: () => ({ active: false, endsAtMs: null }),
    observeRepairPlaces: async () => holders,
    pullsHoldingPlaces: () => holders,
    pullsToAdopt: (_forgeId: string, repositoryId: string) => due(repositoryId),
    configureMergeAuthors: async () => unchanged,
    mergeAuthors: () => ({}),
    listedMergeNeedsRead: () => false,
    mergedPullsToAdopt: () => [],
    mergesAwaitingIssue: () => [],
    issuesOnceKeyed: () => [],
    recordAwaitedIssue: async () => unchanged,
    endAwaitedIssues: async () => undefined,
    adoptMergedPull: async () => unchanged,
  } satisfies AdoptionOptions["storage"];
}

function fullLook(
  due: (repositoryId: string) => readonly number[],
  repositories: readonly GithubRepository[] = [
    { ...REPOSITORY, takeOverAuthors: AUTHORS },
  ],
) {
  const told: string[] = [];
  const look = createAdoptions({
    storage: fullStorage(due),
    clock: { wallMs: () => 0, sleep: () => Promise.resolve("elapsed") },
    source: { forgeId: FORGE, repositories } as unknown as IssueSource,
    takeOver: () => Promise.reject(new Error("no place to take over")),
    onAnswer: (workId, refused) => told.push(`${workId} ${refused?.code}`),
  });
  return { told, look: () => look(never) };
}

test("a later repository that cannot be read does not hide the pulls already blocked", async () => {
  let failing = false;
  const { told, look } = fullLook(
    (repositoryId) => {
      if (repositoryId !== OTHER.repositoryId) return [4, 5];
      if (failing) throw new Error("the read failed");
      return [6];
    },
    [
      { ...REPOSITORY, takeOverAuthors: AUTHORS },
      { ...OTHER, takeOverAuthors: AUTHORS },
    ],
  );
  failing = true;
  await expect(look()).rejects.toThrow("the read failed");
  const blocked = [`${workOf(4)} repair-full`, `${workOf(5)} repair-full`];
  expect(told).toEqual(blocked);
  failing = false;
  await look();
  const sixth = `pull:${FORGE}:${OTHER.repositoryId}:6 repair-full`;
  expect(told).toEqual([...blocked, sixth]);
  // A look cut short forgets none it did not reach, so nothing is told twice.
  failing = true;
  await expect(look()).rejects.toThrow("the read failed");
  failing = false;
  await look();
  expect(told).toEqual([...blocked, sixth]);
});

test("a burst of blocked pulls is told over several looks, never more than the log can queue at once", async () => {
  const due = Array.from({ length: 250 }, (_, index) => index + 10);
  const { told, look } = fullLook(() => due);
  const counts: number[] = [];
  for (let index = 0; index < 4; index += 1) {
    const before = told.length;
    await look();
    counts.push(told.length - before);
  }
  expect(counts).toEqual([100, 100, 50, 0]);
  expect(new Set(told).size).toBe(due.length);
});

test("a look that fails before it blocks any pull forgets none told before", async () => {
  let failing = false;
  const { told, look } = fullLook(
    (repositoryId) => {
      if (repositoryId !== OTHER.repositoryId) return [4, 5];
      if (failing) throw new Error("the read failed");
      return [6];
    },
    [
      { ...OTHER, takeOverAuthors: AUTHORS },
      { ...REPOSITORY, takeOverAuthors: AUTHORS },
    ],
  );
  await look();
  const blocked = [
    `pull:${FORGE}:${OTHER.repositoryId}:6 repair-full`,
    `${workOf(4)} repair-full`,
    `${workOf(5)} repair-full`,
  ];
  expect(told).toEqual(blocked);
  failing = true;
  await expect(look()).rejects.toThrow("the read failed");
  failing = false;
  await look();
  expect(told).toEqual(blocked);
});
