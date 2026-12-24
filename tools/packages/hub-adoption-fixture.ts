// Scope: a Hub whose configuration lists pull request authors, with the look
// that takes their pull requests over.
import type { LogInput } from "../../packages/hub/src/core/log-record.ts";
import {
  createAdoptions,
  logAdoption,
} from "../../packages/hub/src/program/adoptions.ts";
import { createTakeOver } from "../../packages/hub/src/program/take-over.ts";
import { FOREIGN_REPO_ID, REPO_ID } from "./hub-intake-fixture.ts";
import {
  PULL,
  pullAnswer,
  pullsAnswer,
  REPOSITORY,
} from "./hub-read-fixture.ts";
import {
  openTakeover,
  PULL_WORK,
  REPO,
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
) {
  const on = await openTakeover({
    takeOverAuthors,
    ...(secondRepository
      ? {
          repositories: [
            { repositoryId: String(REPO_ID), repoId: REPO },
            { repositoryId: OTHER.repositoryId, repoId: OTHER_REPO },
          ],
        }
      : {}),
  });
  const told: string[] = [];
  const entries: LogInput[] = [];
  const log = logAdoption({ log: (entry) => void entries.push(entry) });
  const clock = {
    wallMs: on.scratch.clock.now,
    sleep: () => Promise.resolve("elapsed" as const),
  };
  const source = secondRepository
    ? { ...on.source, repositories: [...on.source.repositories, OTHER] }
    : on.source;
  on.reads.answer("JigMergedPulls", () => pullsAnswer([]));
  function adoptions() {
    const storage = on.store();
    return createAdoptions({
      storage,
      clock,
      source,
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
      look = adoptions();
    },
    /** The first read shows who opened it, and the next one reads it whole. */
    async sees(shown: Shown) {
      on.reads.answer("JigPull", () => pullAnswer({ ...shown.more }));
      await on.reads.refresher.refresh(PULL);
      await on.read(shown);
      await look(never);
    },
    isTaken: () => on.store().isTakenOver(PULL_WORK),
  });
}

export type Adoption = Awaited<ReturnType<typeof openAdoption>>;
