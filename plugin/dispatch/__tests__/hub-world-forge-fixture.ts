/**
 * The fixture an enrolled tick's forge part is tested over
 * (`hub-world-forge.test.ts`): a world with a drive running, a drive
 * stopped, a merge with no follow-up marker, a merge whose follow-up is done
 * and an assigned item; a hub answering from its copy; a tick run in a child
 * with its own home (fixtures.ts); and the readings of the forge calls and
 * the receipt the tests compare.
 */
import { expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { forgeComment } from "../../skills/drive-pr/__tests__/ledger-forge-fixtures.ts";
import { PULL_READ_INCOMPLETE } from "../../hub/core/world-operations.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import { manualMarker } from "../lib/followup-marker.ts";
import type { TickReceipt } from "../receipts.ts";
import {
  assignedIssue,
  ledgerComment,
  openPr,
  runningLedger,
  stoppedLedger,
  TICK_CONFIG,
  TICK_STAGES,
  type World,
  world,
} from "./fixtures.ts";
import {
  type Copy,
  type CopyTarget,
  fromCopy,
  heldCopy,
  holdHubCredentials,
  publishConfig,
  type ReadAnswer,
  signedHub,
} from "./hub-copy-fixture.ts";
import { account, machineFile } from "./launch-fixtures.ts";
import { withOrigin } from "./pickup-fixtures.ts";

export const HOUR_MS = 60 * 60_000;

let current: World | null = null;

/** Close the world the last `fixture` opened; a test file calls it after each test. */
export function closeFixture(): void {
  current?.close();
  current = null;
}

const created = isoFromMs(currentMs() - 3 * HOUR_MS);
const mergedAt = isoFromMs(currentMs() - HOUR_MS);
export const since = isoFromMs(currentMs() - 2 * HOUR_MS);

/** An open pull request with every field the forge gives one. */
export const fullPr = (
  number: number,
  extra: Record<string, unknown> = {},
) => ({
  ...openPr(number, `feature/${number}`),
  body: `Closes #${number + 100}`,
  createdAt: created,
  updatedAt: created,
  baseRefOid: "b".repeat(40),
  isDraft: false,
  isCrossRepository: false,
  author: { login: "maintainer", is_bot: false },
  ...extra,
});

export const DAY_MS = 24 * HOUR_MS;

/** PR #5 and PR #6, merged an hour ago. */
export const MERGES = () => [
  { ...fullPr(5), mergedAt, updatedAt: mergedAt, body: "" },
  { ...fullPr(6), mergedAt, updatedAt: mergedAt, body: "" },
];

/**
 * PR #7's drive running, PR #8's stopped with no exit (a failing check and
 * two unresolved threads), PR #5 merged an hour ago with no marker, PR #6
 * merged an hour ago with a person's follow-up marked done, issue #12
 * assigned. The configuration is on the forge and on the origin's
 * default branch alike.
 */
export function fixture(): World {
  const w = world();
  current = w;
  w.setConfig(TICK_CONFIG);
  const running = runningLedger(7);
  w.setPrs("open", [
    fullPr(7),
    fullPr(8, {
      statusCheckRollup: [
        {
          __typename: "CheckRun",
          name: "ci",
          detailsUrl: "https://ci.example/run/8",
          conclusion: "FAILURE",
        },
      ],
    }),
  ]);
  writeFileSync(join(w.dir, "threads-8"), "2");
  w.setComments(7, [ledgerComment(701, running)]);
  w.setComments(8, [ledgerComment(801, stoppedLedger(8, undefined))]);
  w.setPrs("merged", MERGES());
  w.setComments(5, []);
  w.setComments(6, [
    forgeComment(
      601,
      manualMarker(true, {
        pr: 6,
        writer: { host: "sha256:0123456789abcdef" },
      }),
    ),
  ]);
  w.setIssues([assignedIssue(12, "factory-bot", [])]);
  w.setAssigner(12, "maintainer", "WRITE");
  withOrigin(w);
  publishConfig(w, TICK_CONFIG);
  return w;
}

/** What the first repository's receipt says: each action, each running drive, each unplaced target. */
export const outcome = (receipt: TickReceipt | undefined) => {
  const repo = receipt?.repos[0];
  return {
    actions: (repo?.actions ?? []).map((a) => [a.stage, a.target, a.reason]),
    running: (repo?.running ?? []).map((r) => JSON.stringify(r)),
    unplaced: (repo?.unplaced ?? []).map((u) => [u.target, u.reason]),
  };
};

/** Enroll the fixture's host with the hub at `url`: its machine file names it, its credentials are held. */
export function enroll(
  w: World,
  url: string,
  fingerprint: string,
  paths = [w.repo],
): void {
  machineFile(
    w,
    [account(w, "a", "a@example.com")],
    {
      hub: { url, fingerprint },
      repositories: paths.map((path) => ({ path, stages: TICK_STAGES })),
    },
    TICK_STAGES,
  );
  holdHubCredentials(w, url, fingerprint);
}

export async function tick(
  w: World,
  env: Record<string, string> = {},
  from = since,
): Promise<TickReceipt & { stderr: string }> {
  const r = await w.dispatch(
    ["--followup-since", from, "--json"],
    undefined,
    env,
  );
  expectSpawnExit(r, 0);
  return { ...(JSON.parse(r.stdout) as TickReceipt), stderr: r.stderr };
}

/** The forge calls a tick made, one line each. */
export const forgeCalls = (w: World): string[] => {
  const log = join(w.dir, "gh-calls.log");
  return existsSync(log)
    ? readFileSync(log, "utf8").split("\n").filter(Boolean)
    : [];
};

/**
 * The forge part's own reads of the open pull requests: what an enrolled
 * tick served by its hub never makes.
 */
export const FORGE_PART = [
  "DispatchRepository",
  "--state open",
  "issues/7/comments",
  "issues/8/comments",
  "contents/.config/jig.yaml",
  "repo view",
];

/** The forge part's own reads of the merges and their markers. */
export const MERGE_PART = [
  "--state merged",
  "DispatchComments",
  "issues/5/comments",
  "issues/6/comments",
];

/** The calls of `calls` that make one of `parts`. */
export const making = (calls: readonly string[], parts: readonly string[]) =>
  calls.filter((call) => parts.some((part) => call.includes(part)));

/** Whether the hub was asked for PR `pull`. */
export const asked = (hub: { reads: unknown[][] }, pull: number) =>
  hub.reads.flat().some((t) => (t as { pull?: number }).pull === pull);

/** The outcome of a tick over the fixture with no hub. */
export async function directOutcome() {
  const w = fixture();
  machineFile(w, [account(w, "a", "a@example.com")], {}, TICK_STAGES);
  const receipt = await tick(w);
  w.close();
  current = null;
  return outcome(receipt);
}

/** A tick over the fixture whose hub answers its reads as `answering` says over the fixture's copy. */
export async function hubTick(
  answering: (copy: Copy) => ReadAnswer,
  prepare: (w: World) => void = () => undefined,
  env: Record<string, string> = {},
) {
  const w = fixture();
  prepare(w);
  const hub = signedHub(answering(heldCopy(w)));
  try {
    enroll(w, hub.server.url.origin, hub.fingerprint);
    const receipt = await tick(w, env);
    return { receipt, hub, calls: forgeCalls(w) };
  } finally {
    await hub.server.stop(true);
  }
}

/** Grow every pull request in the copy a fact of `bytes` characters, so the hub's answers need paging. */
export const enlarge = (copy: Copy, bytes: number) => {
  for (const [key, pull] of copy)
    if (key.startsWith("pull:"))
      pull.facts.large = {
        value: "🌊".repeat(bytes),
        confirmedAt: pull.confirmedAt,
      };
};

/** Fifty open pull requests on the fixture's world: enough targets to need hub pages. */
export const fiftyOpen = (w: World) =>
  w.setPrs(
    "open",
    Array.from({ length: 50 }, (_, index) => fullPr(index + 7)),
  );

/**
 * What both paging tests conclude: every answer byte-bounded, the plan
 * unchanged with none of the forge part's own reads of the open pull
 * requests made, and the receipt's detail saying the hub served them.
 */
export function expectPagedFromHub(
  receipt: TickReceipt,
  hub: { answerBytes: number[] },
  calls: string[],
): void {
  expect(hub.answerBytes.every((size) => size <= 1_048_576)).toBe(true);
  expect(receipt.hub).toBeUndefined();
  const forge = receipt.repos[0]?.records.find(
    (record) => record.record === "forge" && record.ok,
  );
  expect(forge?.detail).toContain(
    "50 open pull request(s) (from the hub's copy",
  );
  expect(
    calls.filter(
      (call) =>
        [...FORGE_PART, "DispatchOpenPull", "DispatchComments"].some((part) =>
          call.includes(part),
        ) || /issues\/(?!5\/)[0-9]+\/comments/.test(call),
    ),
  ).toEqual([]);
}

/**
 * A read answered from `copy`, each of `pulls` confirmed two hours ago and
 * answered with a `failures` entry saying its refresh did not finish inside
 * the call, as a hub answers a copy it marked for a background read.
 */
export const lateRefresh =
  (pulls: readonly number[]) =>
  (copy: Copy): ReadAnswer => {
    for (const pull of pulls) {
      const stale = copy.get(`pull:${pull}`) as CopyTarget;
      stale.confirmedAt = currentMs() - 2 * HOUR_MS;
    }
    return (targets) => {
      const answered = fromCopy(copy)(targets) ?? [];
      const failures = targets.flatMap((target, index) =>
        pulls.includes(target.pull ?? 0)
          ? [{ index, code: "unreachable", cause: "refresh-late" }]
          : [],
      );
      return failures.length === 0 ? answered : { targets: answered, failures };
    };
  };

/** PR `pull`'s target in `copy`; fails the test when the fixture has none. */
export function pullOf(copy: Copy, pull: number): CopyTarget {
  const target = copy.get(`pull:${pull}`);
  if (target === undefined) throw new Error(`fixture has no PR #${pull}`);
  return target;
}

/**
 * Hold PRs #7 to #11 of `copy` in part or out of date, each its own way: a
 * check on its head kept without its link, a read held at its limits, more
 * threads than a page of the query holds, a mergeability read for an earlier
 * head, and more checks than a page holds.
 */
export function partOrOutOfDate(copy: Copy): void {
  const set = (pull: number, facts: Record<string, unknown>) => {
    const target = pullOf(copy, pull);
    for (const [name, value] of Object.entries(facts))
      target.facts[name] = { value, confirmedAt: target.confirmedAt };
  };
  const head = (pull: number) =>
    (pullOf(copy, pull).facts.head as { value: string }).value;
  set(7, {
    "check:99": { name: "late", status: "completed", head: head(7) },
  });
  set(8, { [PULL_READ_INCOMPLETE]: "pulls capped" });
  set(
    9,
    Object.fromEntries(
      Array.from({ length: 101 }, (_, i) => [
        `thread:L${i}`,
        { resolved: true },
      ]),
    ),
  );
  set(10, { mergeableHead: "d".repeat(40) });
  set(
    11,
    Object.fromEntries(
      Array.from({ length: 101 }, (_, i) => [
        `check:${200 + i}`,
        {
          name: `job ${i}`,
          status: "completed",
          conclusion: "success",
          head: head(11),
          url: `https://ci.example/${i}`,
          suite: "2",
        },
      ]),
    ),
  );
}

/** The reads of open pull requests, the merges' copy-only ones apart. */
export const openPullPages = (hub: ReturnType<typeof signedHub>) =>
  hub.reads.filter(
    (targets, at) => targets[0]?.kind === "pull" && !hub.copyOnly[at],
  );
