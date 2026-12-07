/**
 * dispatch: an enrolled host's tick reads its forge part through the hub's
 * copy (`lib/hub-forge.ts`). Over one fixture (a drive running, a drive
 * stopped, a merge with no follow-up marker, a merge whose follow-up is
 * done, an assigned item), a tick whose hub holds a fresh copy plans what a
 * direct tick plans, its drive ledgers and its merged pull requests'
 * follow-ups included, and asks the forge for none of the observe phase's
 * reads: no repository query, no open or merged listing, no comment listing,
 * no configuration file. A follow-up window that starts before what the
 * copy's merge listing covers, a merge the copy holds in part, or a hub that
 * stops at the merges sends the merges alone to the forge. A hub that stops
 * answering after the repository's read, answers for another target, or
 * holds a fact that does not read sends that part to the forge, says why
 * where the answer did not read, and the plan stays the same. A few open
 * pull requests the copy holds in part or out of date are read on their own
 * on the forge, their comments with them, and the rest from the copy. A pull request whose comments the hub's copy holds by
 * a person it does not trust has them listed on the forge, where the host
 * may be told otherwise. A clone whose read fails sends the configuration to
 * the forge and says why. Each tick runs in a child with its own home
 * (fixtures.ts).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { forgeComment } from "../../skills/drive-pr/__tests__/ledger-forge-fixtures.ts";
import { PULL_READ_INCOMPLETE } from "../../hub/core/world-operations.ts";
import { currentMs, isoFromMs, parseMs } from "../../shared/time.ts";
import { manualMarker } from "../lib/followup-marker.ts";
import { STALE_ON_FORGE } from "../lib/hub-forge.ts";
import { FRESHNESS_BOUND_MS } from "../lib/world-view.ts";
import type { TickReceipt } from "../receipts.ts";
import {
  assignedIssue,
  ledgerComment,
  openPr,
  runningLedger,
  SLUG,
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

const HOUR_MS = 60 * 60_000;

let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

const created = isoFromMs(currentMs() - 3 * HOUR_MS);
const mergedAt = isoFromMs(currentMs() - HOUR_MS);
const since = isoFromMs(currentMs() - 2 * HOUR_MS);

/** An open pull request with every field the forge gives one. */
const fullPr = (number: number, extra: Record<string, unknown> = {}) => ({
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

const DAY_MS = 24 * HOUR_MS;

/** PR #5 and PR #6, merged an hour ago. */
const MERGES = () => [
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
function fixture(): World {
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
const outcome = (receipt: TickReceipt | undefined) => {
  const repo = receipt?.repos[0];
  return {
    actions: (repo?.actions ?? []).map((a) => [a.stage, a.target, a.reason]),
    running: (repo?.running ?? []).map((r) => JSON.stringify(r)),
    unplaced: (repo?.unplaced ?? []).map((u) => [u.target, u.reason]),
  };
};

/** Enroll the fixture's host with the hub at `url`: its machine file names it, its credentials are held. */
function enroll(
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

async function tick(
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
const forgeCalls = (w: World): string[] => {
  const log = join(w.dir, "gh-calls.log");
  return existsSync(log)
    ? readFileSync(log, "utf8").split("\n").filter(Boolean)
    : [];
};

/**
 * The forge part's own reads of the open pull requests: what an enrolled
 * tick served by its hub never makes.
 */
const FORGE_PART = [
  "DispatchRepository",
  "--state open",
  "issues/7/comments",
  "issues/8/comments",
  "contents/.config/jig.yaml",
  "repo view",
];

/** The forge part's own reads of the merges and their markers. */
const MERGE_PART = [
  "--state merged",
  "DispatchComments",
  "issues/5/comments",
  "issues/6/comments",
];

/** The calls of `calls` that make one of `parts`. */
const making = (calls: readonly string[], parts: readonly string[]) =>
  calls.filter((call) => parts.some((part) => call.includes(part)));

/** Whether the hub was asked for PR `pull`. */
const asked = (hub: { reads: unknown[][] }, pull: number) =>
  hub.reads.flat().some((t) => (t as { pull?: number }).pull === pull);

/** The outcome of a tick over the fixture with no hub. */
async function directOutcome() {
  const w = fixture();
  machineFile(w, [account(w, "a", "a@example.com")], {}, TICK_STAGES);
  const receipt = await tick(w);
  w.close();
  current = null;
  return outcome(receipt);
}

/** A tick over the fixture whose hub answers its reads as `answering` says over the fixture's copy. */
async function hubTick(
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
const enlarge = (copy: Copy, bytes: number) => {
  for (const [key, pull] of copy)
    if (key.startsWith("pull:"))
      pull.facts.large = {
        value: "🌊".repeat(bytes),
        confirmedAt: pull.confirmedAt,
      };
};

/** Fifty open pull requests on the fixture's world: enough targets to need hub pages. */
const fiftyOpen = (w: World) =>
  w.setPrs(
    "open",
    Array.from({ length: 50 }, (_, index) => fullPr(index + 7)),
  );

/**
 * What both paging tests conclude: every answer byte-bounded, the plan
 * unchanged with none of the forge part's own reads of the open pull
 * requests made, and the receipt's detail saying the hub served them.
 */
function expectPagedFromHub(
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
const lateRefresh =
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
function pullOf(copy: Copy, pull: number): CopyTarget {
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
function partOrOutOfDate(copy: Copy): void {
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
const openPullPages = (hub: ReturnType<typeof signedHub>) =>
  hub.reads.filter(
    (targets, at) => targets[0]?.kind === "pull" && !hub.copyOnly[at],
  );

describe("an enrolled tick's forge part", () => {
  it("plans from the hub's copy what a direct tick plans, and reads none of its open pull requests on the forge", async () => {
    const direct = await directOutcome();
    expect(
      direct.actions.map(([stage, target]) => `${stage} ${target}`),
    ).toEqual(["pickup #12", "rearm PR #8", "followup PR #5"]);
    const { receipt, hub, calls } = await hubTick(fromCopy);
    expect(receipt.hub).toBeUndefined();
    expect(outcome(receipt)).toEqual(direct);
    // The open pull requests and the merges, with their markers, from the hub.
    expect([8, 5, 6].map((pull) => asked(hub, pull))).toEqual([
      true,
      true,
      true,
    ]);
    expect(making(calls, [...FORGE_PART, ...MERGE_PART])).toEqual([]);
  }, 120_000);
  it("serves the look-back's merges from the copy and lists on the forge a merge from before it whose follow-up the host still owes, planning what a direct tick plans", async () => {
    const stageStart = isoFromMs(currentMs() - 30 * DAY_MS);
    const owedAt = isoFromMs(currentMs() - 9 * DAY_MS);
    /** The fixture with PR #4 merged 9 days ago and no marker, the host's first tick seeing it while it looks back to the stage's start. */
    const seen = async (w: World) => {
      w.setPrs("merged", [
        {
          ...fullPr(4),
          mergedAt: owedAt,
          body: "",
        },
        ...MERGES(),
      ]);
      w.setComments(4, []);
      machineFile(w, [account(w, "a", "a@example.com")], {}, TICK_STAGES);
      expect(outcome(await tick(w, {}, stageStart)).actions).toContainEqual([
        "followup",
        "PR #4",
        expect.any(String),
      ]);
    };
    const d = fixture();
    await seen(d);
    const direct = outcome(await tick(d, {}, stageStart));
    d.close();
    expect(
      direct.actions.map(([stage, target]) => `${stage} ${target}`),
    ).toEqual([
      "pickup #12",
      "rearm PR #8",
      "followup PR #4",
      "followup PR #5",
    ]);
    const w = fixture();
    await seen(w);
    const hub = signedHub(fromCopy(heldCopy(w)));
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const before = forgeCalls(w).length;
      const receipt = await tick(w, {}, stageStart);
      const calls = forgeCalls(w).slice(before);
      expect(outcome(receipt)).toEqual(direct);
      expect([5, 6, 4].map((pull) => asked(hub, pull))).toEqual([
        true,
        true,
        false,
      ]);
      // Only the merges before the window, in one listing bounded to the
      // owed merge's own day.
      const [owedListing] = making(calls, ["--state merged"]);
      expect(making(calls, ["--state merged"])).toHaveLength(1);
      const day = `${isoFromMs(parseMs(owedAt)).slice(0, 10)}T00:00:00Z`;
      const next = `${isoFromMs(parseMs(day) + DAY_MS).slice(0, 10)}T00:00:00Z`;
      expect(owedListing).toContain(`merged:${day}..${next}`);
      const detail = receipt.repos[0]?.records.find(
        (record) => record.record === "forge" && record.ok,
      )?.detail;
      expect(detail).toMatch(
        /; 2 merged since \S+ and 1 from before it whose follow-up/,
      );
      expect(making(calls, ["issues/5/comments", "issues/6/comments"])).toEqual(
        [],
      );
      expect(making(calls, FORGE_PART)).toEqual([]);
    } finally {
      await hub.server.stop(true);
    }
  }, 180_000);

  it("does not ask for a listed merge that left the look-back, which the hub's trimming may already have removed", async () => {
    const direct = await directOutcome();
    const { receipt, hub, calls } = await hubTick((copy) => {
      const facts = copy.get("repo")?.facts as Record<
        string,
        { value: unknown }
      >;
      // Listed when the copy read it, merged just before the window's start since, and trimmed.
      facts.recentMerges = { ...facts.recentMerges, value: [3, 5, 6] };
      facts.recentMergeTimes = {
        ...facts.recentMergeTimes,
        value: {
          ...(facts.recentMergeTimes?.value as object),
          "3": parseMs(since) - 1,
        },
      };
      return fromCopy(copy);
    });
    expect(outcome(receipt)).toEqual(direct);
    expect(asked(hub, 3)).toBe(false);
    expect(making(calls, MERGE_PART)).toEqual([]);
  }, 120_000);
  it("lists the merges on the forge when the follow-up window starts before what the copy's merge listing covers", async () => {
    const direct = await directOutcome();
    const { receipt, hub, calls } = await hubTick(
      (copy) => {
        const covered = copy.get("repo")?.facts.mergesSince as
          | { value: number }
          | undefined;
        if (covered !== undefined) covered.value = currentMs() - HOUR_MS;
        return fromCopy(copy);
      },
      () => undefined,
      { JIG_LOG: "debug" },
    );
    expect(outcome(receipt)).toEqual(direct);
    expect(asked(hub, 5)).toBe(false);
    expect(making(calls, ["--state merged"])).toHaveLength(1);
    expect(making(calls, FORGE_PART)).toEqual([]);
    expect(receipt.stderr).toContain("before the merges the hub lists");
  }, 120_000);
  it("does not use a merge listing whose start is no date, or whose facts no read confirmed", async () => {
    const direct = await directOutcome();
    for (const garble of [
      (facts: Record<string, { value: unknown; confirmedAt: unknown }>) => {
        if (facts.mergesSince) facts.mergesSince.value = 1e20;
      },
      (facts: Record<string, { value: unknown; confirmedAt: unknown }>) => {
        for (const name of [
          "recentMerges",
          "mergesSince",
          "recentMergeTimes",
        ]) {
          const fact = facts[name];
          if (fact) fact.confirmedAt = null;
        }
      },
    ]) {
      const { receipt, calls } = await hubTick((copy) => {
        garble(copy.get("repo")?.facts as never);
        return fromCopy(copy);
      });
      expect(outcome(receipt)).toEqual(direct);
      expect(making(calls, ["--state merged"])).toHaveLength(1);
      expect(making(calls, FORGE_PART)).toEqual([]);
    }
  }, 180_000);

  it("plans a merge the hub's listing has not caught up with at a later tick, once the listing names it", async () => {
    const w = fixture();
    const copy = heldCopy(w);
    const listing = copy.get("repo")?.facts.recentMerges as { value: number[] };
    const full = listing.value;
    listing.value = full.filter((pull) => pull !== 5);
    const hub = signedHub(fromCopy(copy));
    const followups = (receipt: TickReceipt) =>
      outcome(receipt).actions.filter(([stage]) => stage === "followup");
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      expect(followups(await tick(w))).toEqual([]);
      listing.value = full;
      expect(followups(await tick(w)).map(([, target]) => target)).toEqual([
        "PR #5",
      ]);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);
  it("lists the merges on the forge, and warns, when the copy's merge listing does not read", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick((copy) => {
      const times = copy.get("repo")?.facts.recentMergeTimes as
        | { value: unknown }
        | undefined;
      if (times !== undefined) times.value = {};
      return fromCopy(copy);
    });
    expect(outcome(receipt)).toEqual(direct);
    expect(making(calls, ["--state merged"])).toHaveLength(1);
    expect(receipt.stderr).toContain("the hub's merge listing does not read");
  }, 120_000);
  it("lists the merges on the forge when the copy holds one in part, and reads the open pull requests from the copy", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick((copy) => {
      const merge = copy.get("pull:6");
      if (merge !== undefined) delete merge.facts.mergedAt;
      return fromCopy(copy);
    });
    expect(outcome(receipt)).toEqual(direct);
    expect(making(calls, ["--state merged"])).toHaveLength(1);
    expect(making(calls, FORGE_PART)).toEqual([]);
  }, 120_000);
  it("plans the same when the hub refuses the merges, lists them alone on the forge, and leaves the receipt's hub status alone", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick(
      (copy) => (targets) =>
        targets.some((t) => t.pull === 5) ? null : fromCopy(copy)(targets),
    );
    expect(receipt.hub).toBeUndefined();
    expect(outcome(receipt)).toEqual(direct);
    expect(making(calls, ["--state merged"])).toHaveLength(1);
    expect(making(calls, FORGE_PART)).toEqual([]);
  }, 120_000);

  it("lists on the forge a merge's comments by a person the copy reads as untrusted, and no other merge's", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick((copy) => {
      const marker = copy.get("pull:6")?.facts["comment:601"] as
        | { value: Record<string, unknown> }
        | undefined;
      if (marker !== undefined)
        marker.value = { ...marker.value, association: "CONTRIBUTOR" };
      return fromCopy(copy);
    });
    expect(outcome(receipt)).toEqual(direct);
    expect(making(calls, MERGE_PART)).toHaveLength(1);
    expect(
      making(calls, ["issues/6/comments", "DispatchComments"]),
    ).toHaveLength(1);
  }, 120_000);

  it("reads 50 pull requests in byte-bounded hub pages without a forge listing", async () => {
    const { receipt, hub, calls } = await hubTick((copy) => {
      enlarge(copy, 7_000);
      return fromCopy(copy);
    }, fiftyOpen);
    const pages = openPullPages(hub);
    expect(pages[0]).toHaveLength(50);
    expect(pages.length).toBeGreaterThan(1);
    expectPagedFromHub(receipt, hub, calls);
  }, 120_000);

  it("reads 50 copies that fit only one per answer through delayed continuation pages", async () => {
    const { receipt, hub, calls } = await hubTick((copy) => {
      enlarge(copy, 140_000);
      const serve = fromCopy(copy);
      // A hub that takes its time answering: one page per wave, so the
      // continuations only fit the window when they share one wave.
      return async (targets) => {
        await Bun.sleep(600);
        return serve(targets);
      };
    }, fiftyOpen);
    const pages = openPullPages(hub);
    expect(pages[0]).toHaveLength(50);
    // The first page holds one copy; the 49 continuations ask one each.
    expect(pages).toHaveLength(50);
    expectPagedFromHub(receipt, hub, calls);
  }, 120_000);

  it("reads only the oversized pull request on the forge", async () => {
    const direct = await directOutcome();
    const { receipt, calls, hub } = await hubTick((copy) => {
      const oversized = copy.get("pull:8");
      if (oversized === undefined) throw new Error("fixture has no PR #8");
      oversized.facts.large = {
        value: "🌊".repeat(270_000),
        confirmedAt: oversized.confirmedAt,
      };
      return fromCopy(copy);
    });
    expect(hub.answerBytes.every((size) => size <= 1_048_576)).toBe(true);
    expect(receipt.hub).toBeUndefined();
    expect(outcome(receipt)).toEqual(direct);
    expect(calls.filter((call) => call.includes("DispatchOpenPull"))).toEqual([
      expect.stringContaining("number=8"),
    ]);
    expect(calls.some((call) => call.includes("DispatchRepository"))).toBe(
      false,
    );
    expect(calls.some((call) => call.includes("issues/7/comments"))).toBe(
      false,
    );
    expect(receipt.repos[0]?.hubNotServed).toEqual([
      {
        part: "pull",
        code: "not-held",
        pull: 8,
        reason: "the hub's copy is too large for an answer",
      },
    ]);
  }, 120_000);

  it("names on the receipt why the forge part is read on the forge when the hub holds the repository outside its bound", async () => {
    const direct = await directOutcome();
    const staleRepository = (copy: Copy): ReadAnswer => {
      const repo = copy.get("repo") as CopyTarget;
      repo.confirmedAt = currentMs() - 2 * HOUR_MS;
      return (targets) => {
        const answered = fromCopy(copy)(targets) ?? [];
        return targets[0]?.kind === "repo"
          ? {
              targets: answered,
              failures: [
                { index: 0, code: "unreachable", cause: "refresh-late" },
              ],
            }
          : answered;
      };
    };
    const { receipt } = await hubTick(staleRepository);
    expect(outcome(receipt)).toEqual(direct);
    expect(receipt.repos[0]?.hubNotServed).toEqual([
      {
        part: "forge",
        code: "not-held",
        reason: expect.stringMatching(
          /^the hub holds no copy of the repository inside its bound: its copy was confirmed at \S+, outside the bound; its refresh did not finish inside the call, so the hub reads it in the background$/,
        ),
      },
    ]);
  }, 120_000);

  it("names the repository read failure when the hub cannot answer it", async () => {
    const { receipt } = await hubTick(
      (copy) => (targets) =>
        targets[0]?.kind === "repo" ? null : fromCopy(copy)(targets),
    );
    expect(receipt.repos[0]?.hubNotServed).toEqual([
      {
        part: "forge",
        code: "not-held",
        reason: expect.any(String),
      },
    ]);
  }, 120_000);

  it("reads on its own on the forge an open pull request whose copy is outside its bound, and the others from the copy", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick(lateRefresh([8]));
    expect(receipt.hub).toBeUndefined();
    expect(outcome(receipt)).toEqual(direct);
    expect(calls.filter((call) => call.includes("DispatchOpenPull"))).toEqual([
      expect.stringContaining("number=8"),
    ]);
    expect(making(calls, ["DispatchRepository", "issues/7/comments"])).toEqual(
      [],
    );
    expect(receipt.repos[0]?.hubNotServed).toEqual([
      {
        part: "pull",
        code: "not-held",
        pull: 8,
        reason: expect.stringMatching(
          /^its copy was confirmed at \S+, outside the bound; its refresh did not finish inside the call, so the hub reads it in the background$/,
        ),
      },
    ]);
    expect(receipt.repos[0]?.slug).toBeTruthy();
    const forge = receipt.repos[0]?.records.find(
      (record) => record.record === "forge" && record.ok,
    );
    expect(forge?.detail).toContain("from the hub's copy");
    expect(forge?.detail).toContain(
      "1 pull request(s) the copy holds too large, in part or out of date read on their own on the forge",
    );
  }, 120_000);

  it("names the active bound when an active pull's confirmation only meets the background bound", async () => {
    const { receipt, calls } = await hubTick((copy) => {
      const active = copy.get("pull:7");
      if (active === undefined) throw new Error("fixture has no PR #7");
      active.confirmedAt = currentMs() - 2 * FRESHNESS_BOUND_MS.active;
      return fromCopy(copy);
    });
    expect(calls.filter((call) => call.includes("DispatchOpenPull"))).toEqual([
      expect.stringContaining("number=7"),
    ]);
    expect(receipt.repos[0]?.hubNotServed).toEqual([
      {
        part: "pull",
        code: "not-held",
        pull: 7,
        reason: expect.stringMatching(
          /^its copy was confirmed at \S+, outside the active bound of a pull request whose drive may run or be armed$/,
        ),
      },
    ]);
  }, 120_000);

  it("reads the whole forge part on the forge when more open pull requests than it reads on their own are outside their bound, and names why on the receipt", async () => {
    const { receipt, calls } = await hubTick(
      lateRefresh(
        Array.from({ length: STALE_ON_FORGE + 1 }, (_, at) => at + 7),
      ),
      fiftyOpen,
    );
    expect(receipt.hub).toBeUndefined();
    expect(making(calls, ["DispatchRepository"])).not.toEqual([]);
    expect(making(calls, ["DispatchOpenPull"])).toEqual([]);
    expect(receipt.repos[0]?.hubNotServed).toEqual([
      {
        part: "forge",
        code: "not-held",
        reason: expect.stringMatching(
          new RegExp(
            `^${STALE_ON_FORGE + 1} open pull requests the hub's copy does not serve, more than ${STALE_ON_FORGE} read on their own; PR #7: its copy was confirmed at \\S+, outside the bound; its refresh did not finish inside the call, so the hub reads it in the background$`,
          ),
        ),
      },
    ]);
  }, 120_000);

  it("lists the merges on the forge, and names why on the receipt, when the copy's merge listing is partial and the window starts before it", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick((copy) => {
      const facts = copy.get("repo")?.facts as Record<
        string,
        { value: unknown; confirmedAt: number }
      >;
      const covered = facts.mergesSince as {
        value: unknown;
        confirmedAt: number;
      };
      covered.value = currentMs() - HOUR_MS;
      facts.mergesCapped = { ...covered, value: true };
      return fromCopy(copy);
    });
    expect(outcome(receipt)).toEqual(direct);
    expect(making(calls, ["--state merged"])).toHaveLength(1);
    expect(making(calls, FORGE_PART)).toEqual([]);
    expect(receipt.repos[0]?.hubNotServed).toEqual([
      {
        part: "merges",
        code: "not-held",
        reason: expect.stringMatching(
          /^the hub's merge listing is partial \(more closed pull requests were updated in its retention than its read holds\) and covers the merges from \S+, after the follow-up window's start \S+$/,
        ),
      },
    ]);
  }, 120_000);

  it("plans the same when the hub stops answering after the repository's read, and notes it", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick(
      (copy) => (targets) =>
        targets.some((t) => t.kind === "pull") ? null : fromCopy(copy)(targets),
    );
    expect(receipt.hub?.code).toBeString();
    expect(outcome(receipt)).toEqual(direct);
    expect(calls.some((call) => call.includes("DispatchRepository"))).toBe(
      true,
    );
    expect(receipt.repos[0]?.hubNotServed).toEqual([
      {
        part: "forge",
        code: "not-held",
        reason: "the hub answered no read of the pull requests",
      },
    ]);
  }, 120_000);

  it("asks the window's merges in the open pulls' round at no bound, and a merges read that never answers sends only the merges to the forge", async () => {
    const direct = await directOutcome();
    const mergesAsked = Promise.withResolvers<void>();
    const never = Promise.withResolvers<null>();
    const isMerges = (targets: ReadonlyArray<{ pull?: number }>) =>
      targets.some((t) => t.pull === 5);
    const { receipt, hub, calls } = await hubTick((copy) => async (targets) => {
      if (isMerges(targets)) {
        mergesAsked.resolve();
        return never.promise;
      }
      // The open pulls answer only once the merges were asked beside them.
      if (targets.some((t) => t.kind === "pull"))
        await Promise.race([mergesAsked.promise, Bun.sleep(2_500)]);
      return fromCopy(copy)(targets);
    }).finally(() => never.resolve(null));
    expect(receipt.hub).toBeUndefined();
    expect(outcome(receipt)).toEqual(direct);
    expect(making(calls, FORGE_PART)).toEqual([]);
    expect(making(calls, ["--state merged"])).toHaveLength(1);
    const merges = hub.reads.findIndex(isMerges);
    expect(hub.bounds[merges]).toBe(0);
    expect(hub.copyOnly).toEqual(hub.reads.map((_, at) => at === merges));
    expect(
      hub.bounds.filter(
        (_, at) => at !== merges && hub.reads[at]?.[0]?.kind === "pull",
      ),
    ).not.toContain(0);
  }, 120_000);

  it("uses one repository read and one round of pull reads per repository and isolates one timed-out pull read", async () => {
    const w = fixture();
    const healthy = ["example-org/other-repo", "example-org/third-repo"];
    const paths = [w.repo];
    for (const slug of healthy) {
      const path = join(w.root, slug.split("/")[1] as string);
      for (const args of [
        ["clone", "-q", w.repo, path],
        ["-C", path, "config", "remote.origin.gh-resolved", slug],
      ])
        expectSpawnExit(
          Bun.spawnSync(["git", ...args], { env: w.env }),
          0,
          `git ${args[0]}`,
        );
      paths.push(path);
    }
    writeFileSync(
      join(w.dir, "orca-repos.json"),
      JSON.stringify({
        repos: [SLUG, ...healthy].map((slug, index) => ({
          id: `repo-${index + 1}`,
          path: paths[index],
          gitRemoteIdentity: { canonicalKey: `github.com/${slug}` },
        })),
      }),
    );

    const copy = heldCopy(w);
    const inactive = copy.get("pull:8");
    if (inactive === undefined) throw new Error("the fixture must hold PR #8");
    inactive.confirmedAt = currentMs() - HOUR_MS;
    const neverAnswers = Promise.withResolvers<null>();
    const hub = signedHub(
      (targets) => {
        const repository = targets[0]?.repository;
        if (repository === SLUG && targets[0]?.kind === "pull")
          return neverAnswers.promise;
        return (
          fromCopy(copy)(targets)?.map((target) =>
            target?.kind === "repo"
              ? {
                  ...target,
                  facts: { ...target.facts, slug: { value: repository } },
                }
              : target,
          ) ?? null
        );
      },
      [SLUG, ...healthy],
    );
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint, paths);
      const receipt = await tick(w, { JIG_LOG: "debug" });
      // Per repository: its read, then its open pulls' page and its merges' page together.
      for (const slug of [SLUG, ...healthy]) {
        const reads = hub.reads.filter((one) => one[0]?.repository === slug);
        expect(reads.map((one) => one[0]?.kind)).toEqual([
          "repo",
          "pull",
          "pull",
        ]);
      }
      expect(receipt.hub?.code).toBe("unreachable");
      expect(receipt.stderr).toMatch(
        /the hub read failed.*repository=example-org\/example-repo.*pull:7.*elapsedMs=\d+.*gave no answer within/,
      );
      const forge = (slug: string) =>
        receipt.repos
          .find((repo) => repo.slug === slug)
          ?.records.find((record) => record.record === "forge" && record.ok)
          ?.detail;
      expect(forge(SLUG)).toBeString();
      expect(forge(SLUG)).not.toContain("from the hub's copy");
      for (const slug of healthy)
        expect(forge(slug), receipt.stderr).toContain("from the hub's copy");
    } finally {
      neverAnswers.resolve(null);
      await hub.server.stop(true);
    }
  }, 120_000);

  it("reads on its own on the forge an open pull request the copy holds only in part, with its comments, and the others from the copy", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick((copy) => {
      delete pullOf(copy, 8).facts.closing;
      return fromCopy(copy);
    });
    expect(receipt.hub).toBeUndefined();
    expect(outcome(receipt)).toEqual(direct);
    expect(calls.filter((call) => call.includes("DispatchOpenPull"))).toEqual([
      expect.stringContaining("number=8"),
    ]);
    expect(making(calls, ["DispatchRepository", "issues/7/comments"])).toEqual(
      [],
    );
    // Its comments are not seeded from the copy it does not serve.
    expect(making(calls, ["issues/8/comments"])).not.toEqual([]);
    expect(receipt.repos[0]?.hubNotServed).toEqual([
      {
        part: "pull",
        code: "not-held",
        pull: 8,
        reason: "the copy of PR #8 holds no closing references",
      },
    ]);
  }, 120_000);

  it("reads on their own on the forge up to the limit of open pull requests the copy holds in part or out of date, and serves the rest from the copy", async () => {
    const { receipt, calls } = await hubTick((copy) => {
      partOrOutOfDate(copy);
      return fromCopy(copy);
    }, fiftyOpen);
    expect(receipt.hub).toBeUndefined();
    const single = calls.filter((call) => call.includes("DispatchOpenPull"));
    expect(single).toHaveLength(STALE_ON_FORGE);
    for (const pull of [7, 8, 9, 10, 11])
      expect(single.some((call) => call.includes(`number=${pull}`))).toBe(true);
    expect(making(calls, ["DispatchRepository", "--state open"])).toEqual([]);
    expect(
      calls.filter((call) =>
        /issues\/(1[2-9]|[2-5][0-9])\/comments/.test(call),
      ),
    ).toEqual([]);
    expect(receipt.repos[0]?.hubNotServed).toEqual([
      expect.objectContaining({
        part: "pull",
        code: "not-held",
        pull: 7,
        reason: "the copy of PR #7 holds its checks only in part",
      }),
      expect.objectContaining({
        pull: 8,
        reason: "the copy of PR #8 is incomplete (pulls capped)",
      }),
      expect.objectContaining({
        pull: 9,
        reason: "the copy of PR #9 holds more threads than a page of the query",
      }),
      expect.objectContaining({
        pull: 10,
        reason: "the copy of PR #10 holds a mergeability read for another head",
      }),
      expect.objectContaining({
        pull: 11,
        reason: "the copy of PR #11 holds its checks only in part",
      }),
    ]);
    const forge = receipt.repos[0]?.records.find(
      (record) => record.record === "forge" && record.ok,
    );
    expect(forge?.detail).toContain(
      `${STALE_ON_FORGE} pull request(s) the copy holds too large, in part or out of date read on their own on the forge`,
    );
  }, 120_000);

  it("reads the whole forge part on the forge when the open pull requests outside their bound and those held in part together pass the limit", async () => {
    const { receipt, calls } = await hubTick((copy) => {
      for (const pull of [10, 11, 12])
        pullOf(copy, pull).facts[PULL_READ_INCOMPLETE] = {
          value: "pulls capped",
          confirmedAt: pullOf(copy, pull).confirmedAt,
        };
      return lateRefresh([7, 8, 9])(copy);
    }, fiftyOpen);
    expect(STALE_ON_FORGE).toBeLessThan(6);
    expect(making(calls, ["DispatchOpenPull"])).toEqual([]);
    expect(making(calls, ["DispatchRepository"])).not.toEqual([]);
    expect(receipt.repos[0]?.hubNotServed).toEqual([
      {
        part: "forge",
        code: "not-held",
        reason: expect.stringMatching(
          new RegExp(
            `^6 open pull requests the hub's copy does not serve, more than ${STALE_ON_FORGE} read on their own; PR #7: its copy was confirmed at \\S+, outside the bound`,
          ),
        ),
      },
    ]);
  }, 120_000);

  it("reads the whole forge part on the forge, and says why, when a check the copy holds does not read", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick((copy) => {
      const pull = pullOf(copy, 8);
      pull.facts["check:99"] = {
        value: "not a check",
        confirmedAt: pull.confirmedAt,
      };
      return fromCopy(copy);
    });
    expect(outcome(receipt)).toEqual(direct);
    expect(making(calls, ["DispatchOpenPull"])).toEqual([]);
    expect(making(calls, ["DispatchRepository"])).not.toEqual([]);
    expect(receipt.repos[0]?.hubNotServed).toEqual([
      {
        part: "forge",
        code: "malformed",
        reason: "a check or status of PR #8 does not read",
      },
    ]);
    expect(receipt.stderr).toContain(
      "a check or status of PR #8 does not read",
    );
  }, 120_000);

  it("lists the merges alone on the forge when the copy holds a merge outside its bound, which it was asked without one", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick((copy) => {
      const merge = copy.get("pull:5");
      if (merge !== undefined) merge.confirmedAt = currentMs() - 2 * HOUR_MS;
      return fromCopy(copy);
    });
    expect(receipt.hub).toBeUndefined();
    expect(outcome(receipt)).toEqual(direct);
    expect(making(calls, ["--state merged"])).toHaveLength(1);
    expect(making(calls, FORGE_PART)).toEqual([]);
  }, 120_000);

  it("lists on the forge only the comments the copy does not hold", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick((copy) => {
      const pull = copy.get("pull:8");
      if (pull !== undefined)
        pull.facts.commentsHeld = {
          value: false,
          version: 0,
          copiedAt: 0,
          confirmedAt: 0,
        };
      return fromCopy(copy);
    });
    expect(outcome(receipt)).toEqual(direct);
    expect(calls.some((call) => call.includes("issues/8/comments"))).toBe(true);
    expect(calls.some((call) => call.includes("issues/7/comments"))).toBe(
      false,
    );
    expect(calls.some((call) => call.includes("DispatchRepository"))).toBe(
      false,
    );
  }, 120_000);

  it("reads the forge, and says why, when the hub answers for another pull request than the one asked", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick(
      (copy) => (targets) =>
        fromCopy(copy)(targets)?.map((target) =>
          target?.target === "pull:8"
            ? { ...target, target: "pull:9" }
            : target,
        ) ?? null,
    );
    expect(outcome(receipt)).toEqual(direct);
    expect(calls.some((call) => call.includes("DispatchRepository"))).toBe(
      true,
    );
    expect(receipt.stderr).toContain("the hub answered pull:9 for PR #8");
  }, 120_000);

  it("reads the configuration on the forge, and says why, when the clone's remote names another repository", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick(
      fromCopy,
      (w) => {
        const r = Bun.spawnSync(
          [
            "git",
            "-C",
            w.repo,
            "config",
            "--add",
            "remote.origin.url",
            "/elsewhere",
          ],
          { env: w.env, stdout: "pipe", stderr: "pipe" },
        );
        expectSpawnExit(r, 0, "git config --add");
      },
      { JIG_LOG: "debug" },
    );
    expect(outcome(receipt)).toEqual(direct);
    expect(receipt.stderr).toContain(
      "the configuration file was not read in the clone",
    );
    expect(receipt.stderr).toContain("2 URLs");
    expect(calls.some((call) => call.includes("DispatchRepository"))).toBe(
      true,
    );
  }, 120_000);

  it("lists on the forge the comments of a person the hub's copy reads as untrusted, as a private member reads outside the organization", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick((copy) => {
      const ledger = copy.get("pull:8")?.facts["comment:801"] as
        | { value: Record<string, unknown> }
        | undefined;
      if (ledger !== undefined)
        ledger.value = { ...ledger.value, association: "CONTRIBUTOR" };
      return fromCopy(copy);
    });
    expect(outcome(receipt)).toEqual(direct);
    expect(calls.some((call) => call.includes("issues/8/comments"))).toBe(true);
    expect(calls.some((call) => call.includes("DispatchRepository"))).toBe(
      false,
    );
  }, 120_000);
});
