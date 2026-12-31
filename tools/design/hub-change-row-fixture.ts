// Scope: merged pull requests with the attempts that led to them, and the row
// that the Hub keeps of each, as the tests of that row write and read them.
import { strict as assert } from "node:assert";
import { issueOf, rows } from "./hub-claim-facts-fixture.ts";
import { opened, put } from "./hub-kept-removal-fixture.ts";
import { say, terminal } from "./hub-kept-runs-fixture.ts";
import { journalTracker, settleLaunch } from "./hub-launch-fixture.ts";
import {
  ALPHA,
  type Delivery,
  HOUR,
  type MeasuredHub,
  NOON,
  startedHub,
} from "./hub-measurement-fixture.ts";
import { sha } from "./hub-storage-read-fixture.ts";
import type { Fixture } from "./hub-storage-recovery-fixture.ts";

export type Database = Pick<Fixture, "db">;

export const OWN = 'repo:["forge","repository"]';
export const ONE = issueOf(ALPHA, "1", "c");
export const TWO = issueOf(ALPHA, "2", "d");
export const pullWork = (number: number, digit = "e"): Delivery => ({
  ...ALPHA,
  workId: `pull:forge:repository:${number}`,
  pull: { ...ALPHA.pull, target: `["pull",${number}]` },
  leaseId: digit.repeat(32),
});

export const changes = (f: Database) => rows(f as Fixture, "change-record");
export const changeOf = (f: Database, number = 7) =>
  changes(f).find(({ entity }) => entity === `["pull",${number}]`)?.body;

export interface RunOf {
  readonly workId: string;
  readonly attempt: number;
  readonly [field: string]: unknown;
}
export function runsOf(f: Database, number = 7): readonly RunOf[] {
  const runs = changeOf(f, number)?.runs;
  assert(Array.isArray(runs), "expected the row of a change");
  return runs as RunOf[];
}
/** Change the first run of a stored row by hand. */
export function editRun(f: Database, number: number, change: object) {
  const body = changeOf(f, number);
  const [run, ...others] = runsOf(f, number);
  f.db.run(
    "UPDATE event_record SET body=? WHERE family='change-record' AND entity=?",
    [
      JSON.stringify({ ...body, runs: [{ ...run, ...change }, ...others] }),
      `["pull",${number}]`,
    ],
  );
}
/** The attempts of a change, as `issue attempt`. */
export const attemptsOf = (f: Database, number = 7) =>
  runsOf(f, number).map(({ workId, attempt }) => `${workId} ${attempt}`);

export const changeHub = (f: Fixture, clock?: { ms: number }) =>
  startedHub(f, clock);

/** An attempt that was launched, said what it used and ended an hour later. */
export function launching(m: MeasuredHub) {
  const nextLink = journalTracker();
  let launched = 0;
  return async (
    work: Delivery,
    attempt = 1,
    workflow: Parameters<typeof settleLaunch>[2]["workflow"] = "pickup",
    report: Parameters<typeof say>[1] | null = {},
  ) => {
    launched += 1;
    const id = (part: number) =>
      (part * 0x1000 + launched).toString(16).padStart(32, "0");
    const own = { ...work, leaseId: id(3) };
    const isPull = work.workId.startsWith("pull:");
    // A read that is hours old is no ground for an offer.
    if (isPull)
      await m.readPull(work, { prNumber: JSON.parse(work.pull.target)[1] });
    else await m.readIssue(work, { itemId: work.workId.at(-1) ?? "" });
    await m.startAttempt(own, attempt, [isPull ? work.pull : work.issue]);
    const startedAtMs = m.clock.ms;
    await settleLaunch(m, nextLink, {
      workId: work.workId,
      attempt,
      leaseId: own.leaseId,
      reservationId: id(1),
      invocationId: id(2),
      workflow,
      startedAtMs,
      exitedAtMs: startedAtMs + HOUR,
      beforeExit: async () => {
        m.clock.ms += HOUR;
        if (report)
          await say(
            m,
            { ...terminal(own, { outcome: "failed" }), ...report, attempt },
            own,
          );
      },
    });
    return own;
  };
}

/** The forge says that a pull request of the repository ended. */
export async function ends(
  m: MeasuredHub,
  number = 7,
  state: "merged" | "closed" = "merged",
  occurredAtMs = m.clock.ms,
) {
  await m.readPull(pullWork(number), {
    prNumber: number,
    state,
    ...(state === "merged"
      ? {
          landed: {
            eventId: "merge",
            revision: 1,
            occurredAtMs,
            beforeSha: sha("b"),
            afterSha: sha("e"),
          },
        }
      : {}),
  });
}

/** Say that a pull request of the repository was handed over to the Hub. */
export const takenOver = (
  f: Database,
  number: number,
  issue: string,
  atMs = NOON,
) =>
  put(f, [
    {
      family: "pull-takeover",
      entity: `["pull",${number}]`,
      p: OWN,
      binding: issue,
      atMs,
      body: {
        version: 1,
        repo: ALPHA.repo,
        branch: "own",
        baseBranch: "main",
        issue,
        actor: "owner",
      },
    },
  ]);

/** One governed read of a pull, as the Hub stores it. */
export const reading = (
  f: Database,
  revision: number,
  atMs: number,
  body: object | string,
  number = 7,
) =>
  put(f, [
    {
      family: "pull-readiness",
      entity: `["pull",${number}]`,
      p: OWN,
      binding: "[]",
      revision,
      atMs,
      body,
    },
  ]);
const KNOWN_AREAS = {
  state: "known",
  revision: sha("9"),
  areas: [{ area: "hub" }],
};
export const compared = (
  head: string,
  base: string,
  files: readonly (readonly [additions: number, deletions: number])[],
  areas: object = KNOWN_AREAS,
) => ({
  headSha: sha(head),
  baseSha: sha(base),
  facts: {
    changedFiles: {
      headSha: sha(head),
      baseSha: sha(base),
      paths: files.map((_, n) => `file-${n}`),
      files: files.map(([additions, deletions], n) => ({
        path: `file-${n}`,
        additions,
        deletions,
      })),
      areas,
    },
  },
});

/** One issue whose only attempt led to pull request 7, which was merged. */
export async function merged(
  f: Fixture,
  clock?: { ms: number },
  parent?: { readonly id: string; readonly repository: string },
) {
  const m = await changeHub(f, clock);
  const launch = launching(m);
  await launch(ONE);
  if (parent)
    f.db.run(
      "UPDATE event_record SET body=json_set(body,'$.parent',json(?)) WHERE family='claim-facts' AND entity=?",
      [JSON.stringify(parent), ONE.workId],
    );
  opened(f, ONE.workId, 1, 7);
  await ends(m);
  await m.settle();
  return { ...m, launch };
}
