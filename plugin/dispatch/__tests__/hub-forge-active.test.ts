/**
 * dispatch: which bound an enrolled tick holds an open pull request's copy
 * to (`lib/hub-forge.ts`). A pull request whose drive may run or be armed is
 * held to the active bound, as is one whose comments are capped or untrusted.
 * A complete trusted listing with no running drive can use the background bound.
 * A copy holding more checks than one page of the repository query is served
 * whole, with no read on the forge.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import {
  hubForgeReads,
  readHubPulls,
  STALE_ON_FORGE,
} from "../lib/hub-forge.ts";
import { type HubHeld, readSlots } from "../lib/hub-tick.ts";
import type { TickReads } from "../lib/tick-reads.ts";
import type { ForgeRequest } from "../lib/world-view.ts";
import {
  ledgerComment,
  openPr,
  runningLedger,
  SLUG,
  type World,
  world,
} from "./fixtures.ts";
import { type Copy, heldCopy } from "./hub-copy-fixture.ts";

const MINUTE_MS = 60_000;

let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

/** An open pull request with every field the forge gives one. */
const fullPr = (number: number) => ({
  ...openPr(number, `feature/${number}`),
  body: `Closes #${number + 100}`,
  createdAt: isoFromMs(currentMs() - 3 * 60 * MINUTE_MS),
  updatedAt: isoFromMs(currentMs() - 3 * 60 * MINUTE_MS),
  baseRefOid: "b".repeat(40),
  isDraft: false,
  isCrossRepository: false,
  author: { login: "maintainer", is_bot: false },
});

/** The copy of `count` open pull requests, numbered from 1, with `running` holding a running drive's ledger. */
function copyOf(count: number, running: readonly number[] = []): Copy {
  const w = world();
  current = w;
  const pulls = Array.from({ length: count }, (_, at) => at + 1);
  w.setPrs("open", pulls.map(fullPr));
  for (const pull of pulls)
    w.setComments(
      pull,
      running.includes(pull)
        ? [ledgerComment(pull * 100, runningLedger(pull))]
        : [],
    );
  return heldCopy(w);
}

/** Make `pulls`' copies confirmed `ago` milliseconds before `now`, the hub's world view saying `active` of each (nothing when undefined). */
function confirm(
  copy: Copy,
  pulls: readonly number[],
  now: number,
  ago: number,
  active?: boolean,
): void {
  for (const pull of pulls) {
    const target = copy.get(`pull:${pull}`);
    if (target === undefined) throw new Error(`no copy of PR #${pull}`);
    target.confirmedAt = now - ago;
    if (active !== undefined)
      (target as typeof target & { active?: boolean }).active = active;
  }
}

/** Hold `pulls`' comments as not held, as a pull request past the fact cap is. */
function notHeld(copy: Copy, pulls: readonly number[]): void {
  for (const pull of pulls) {
    const facts = copy.get(`pull:${pull}`)?.facts;
    if (facts !== undefined)
      facts.commentsHeld = {
        value: false,
        version: 0,
        copiedAt: 0,
        confirmedAt: 0,
      };
  }
}

/** Give `pulls` a comment by a person the hub's view does not trust, as a private member reads outside the organization. */
function untrusted(copy: Copy, pulls: readonly number[], at: number): void {
  for (const pull of pulls) {
    const facts = copy.get(`pull:${pull}`)?.facts;
    if (facts !== undefined)
      facts[`comment:${pull * 100 + 1}`] = {
        value: {
          author: "contributor",
          association: "CONTRIBUTOR",
          body: "A note on the change.",
          createdAt: isoFromMs(at),
          updatedAt: isoFromMs(at),
          url: `https://github.com/${SLUG}/pull/${pull}#issuecomment-${pull * 100 + 1}`,
        },
        version: at,
        copiedAt: at,
        confirmedAt: at,
      };
  }
}

/** Give each of `pulls` `count` passing check runs on its head, past one page of the repository query. */
function manyChecks(copy: Copy, pulls: readonly number[], count: number): void {
  for (const pull of pulls) {
    const facts = copy.get(`pull:${pull}`)?.facts;
    if (facts === undefined) throw new Error(`no copy of PR #${pull}`);
    const head = (facts.head as { value: unknown }).value;
    for (let i = 0; i < count; i++)
      facts[`check:${5000 + i}`] = {
        value: {
          name: `job ${i}`,
          status: "completed",
          conclusion: "success",
          head,
          url: `https://ci.example/${pull}/${i}`,
          suite: "9",
        },
        version: 0,
        copiedAt: 0,
        confirmedAt: 0,
      };
  }
}

/** The forge part `copy` serves at `now`, through a hub answering from it, with no forge read made. */
async function served(copy: Copy, now: number) {
  const repo = copy.get("repo") as unknown as HubHeld;
  // The answer is parsed as the tick parses the hub's, so `active` reaches
  // the bound check only through it.
  const hub = {
    read: async (
      targets: readonly { kind: string; pull?: number }[],
      notOlderThan: number,
    ) =>
      readSlots(
        JSON.parse(
          JSON.stringify({
            targets: targets.map(
              (target) => copy.get(`pull:${target.pull}`) ?? null,
            ),
          }),
        ),
        targets.length,
        notOlderThan,
      ),
  };
  const pulls = await readHubPulls(hub, SLUG, repo, now);
  const request = {
    repo: { path: "/unused", slug: SLUG, defaultBranch: "main" },
    report: {},
    section: { followupCommand: null },
    labels: null,
    nowMs: now,
  } as unknown as ForgeRequest;
  const forge: string[] = [];
  const reads = {
    comments: { seed: () => undefined },
    pool: {
      run: () => {
        forge.push("open pull");
        throw new Error("no pull request is read on its own here");
      },
    },
    pullRequestComments: () => {
      throw new Error("no comment listing is read here");
    },
  } as unknown as TickReads;
  const answer = await hubForgeReads(
    { pulls, merges: null },
    request,
    reads,
    null,
    now,
  );
  return { answer, report: request.report, forge };
}

describe("the bound an enrolled tick holds an open pull request's copy to", () => {
  const idle = Array.from({ length: 2 * STALE_ON_FORGE }, (_, at) => at + 1);
  const half = idle.length / 2;

  it("serves fresh pull requests with capped or untrusted comments, listing on the forge only the comments the copy does not hold", async () => {
    const now = currentMs();
    const copy = copyOf(idle.length + 2);
    confirm(copy, idle, now, 5 * MINUTE_MS, false);
    notHeld(copy, idle.slice(0, half));
    untrusted(copy, idle.slice(half), now - 30 * MINUTE_MS);
    const { answer, report, forge } = await served(copy, now);
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(report.hubNotServed).toBeUndefined();
    expect(forge).toEqual([]);
    const read = await answer.value.repository("/unused");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.source).toBe("hub");
    expect(read.value.open).toHaveLength(idle.length + 2);
    // The host verifies each author's repository permission itself, so the
    // copy's comments by a person it reads as untrusted are served.
    expect([...read.value.overflow].sort((a, b) => a - b)).toEqual(
      idle.slice(0, half),
    );
  });

  it("holds to the active bound pull requests whose comments the copy does not hold when the hub's world view says they are active", async () => {
    const now = currentMs();
    const copy = copyOf(idle.length);
    confirm(copy, idle, now, 15 * MINUTE_MS, true);
    notHeld(copy, idle);
    const { answer, forge } = await served(copy, now);
    expect(forge).toEqual([]);
    expect(answer.ok).toBe(false);
    if (answer.ok) return;
    expect(answer.failure.code).toBe("not-held");
    expect(answer.failure.reason).toContain(
      "outside the active bound of a pull request whose drive may run or be armed",
    );
  });

  it("serves idle pull requests inside the background bound when the hub assessed all authors", async () => {
    const now = currentMs();
    const copy = copyOf(idle.length);
    confirm(copy, idle, now, 15 * MINUTE_MS, false);
    notHeld(copy, idle.slice(0, half));
    untrusted(copy, idle.slice(half), now - 30 * MINUTE_MS);
    for (const pull of idle) {
      const facts = copy.get(`pull:${pull}`)?.facts;
      if (facts === undefined) throw new Error(`no copy of PR #${pull}`);
      const activity = {
        value: false,
        version: now,
        copiedAt: now,
        confirmedAt: now,
      };
      facts.driveLedgerMayBeActive = activity;
      facts.driveLedgerAllAuthors = {
        ...activity,
        value: true,
      };
      facts.driveLedgerActivityObserved = {
        ...activity,
        value: true,
      };
    }
    const { answer, report } = await served(copy, now);
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(report.hubNotServed).toBeUndefined();
    const read = await answer.value.repository("/unused");
    if (!read.ok) throw new Error(read.failure.reason);
    expect(read.value.source).toBe("hub");
    expect([...read.value.overflow].sort((a, b) => a - b)).toEqual(
      idle.slice(0, half),
    );
  });

  it("holds to the active bound pull requests whose comments the copy does not hold without a complete hub ledger assessment", async () => {
    const now = currentMs();
    const copy = copyOf(idle.length);
    confirm(copy, idle, now, 15 * MINUTE_MS, false);
    notHeld(copy, idle);
    // Some older hub releases assessed only trusted authors.
    for (const pull of idle.slice(0, half)) {
      const facts = copy.get(`pull:${pull}`)?.facts;
      if (facts === undefined) throw new Error(`no copy of PR #${pull}`);
      facts.driveLedgerMayBeActive = {
        value: false,
        version: now,
        copiedAt: now,
        confirmedAt: now,
      };
    }
    const { answer } = await served(copy, now);
    expect(answer.ok).toBe(false);
    if (answer.ok) return;
    expect(answer.failure.reason).toContain("outside the active bound");
  });

  it("holds to the active bound pull requests whose held ledger shows a running drive, whatever the hub's world view says", async () => {
    const now = currentMs();
    const copy = copyOf(idle.length, idle);
    confirm(copy, idle, now, 15 * MINUTE_MS, false);
    const { answer } = await served(copy, now);
    expect(answer.ok).toBe(false);
    if (answer.ok) return;
    expect(answer.failure.code).toBe("not-held");
    expect(answer.failure.reason).toContain(
      "outside the active bound of a pull request whose drive may run or be armed",
    );
  });
});

describe("open pull requests whose copies hold more than one page of the repository query", () => {
  it("are served from the copy, every check with them, with no pull request and no repository read on the forge", async () => {
    const now = currentMs();
    const pulls = Array.from({ length: STALE_ON_FORGE + 1 }, (_, at) => at + 1);
    const copy = copyOf(pulls.length);
    confirm(copy, pulls, now, MINUTE_MS, false);
    manyChecks(copy, pulls, 150);
    const { answer, report, forge } = await served(copy, now);
    expect(answer.ok ? "served" : answer.failure.reason).toBe("served");
    if (!answer.ok) return;
    expect(report.hubNotServed).toBeUndefined();
    expect(forge).toEqual([]);
    const read = await answer.value.repository("/unused");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.source).toBe("hub");
    expect(read.value.open).toHaveLength(pulls.length);
    for (const pr of read.value.open)
      expect(
        (pr as { statusCheckRollup?: unknown[] }).statusCheckRollup?.length,
      ).toBe(150);
  });
});
