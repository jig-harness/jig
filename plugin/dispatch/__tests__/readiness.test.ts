/**
 * The readiness label (`lib/readiness.ts`) as the tick projects it: the board
 * read widened to readiness candidates from the listing (`lib/board.ts`),
 * each one's verdict beside its ledger, its needs and the drives the tick
 * launches, and the labels the projection then writes
 * (`lib/actions/labels.ts`). The forge is a fake the board read reads
 * through; the kept readings live in memory.
 */
import { describe, expect, it } from "bun:test";
import type { FactsRead } from "../../skills/drive-pr/scripts/lib/merge-facts.ts";
import type {
  ForgeFacts,
  HeadCheck,
} from "../../skills/drive-pr/scripts/lib/merge-ready.ts";
import { planLabels } from "../lib/actions/labels.ts";
import {
  type BoardInput,
  type BoardIo,
  type KeptCard,
  keptReadiness,
  observeBoard,
} from "../lib/board.ts";
import type { LabelConfig } from "../lib/labels.ts";
import { type ListingFacts, readinessOf } from "../lib/readiness.ts";
import { readyOf } from "../lib/line-ready.ts";
import { planTick } from "../lib/plan.ts";
import { readinessMap } from "../lib/tick-labels.ts";
import { planInput } from "./plan-input-fixtures.ts";
import type {
  Action,
  DrivenPr,
  LedgerClass,
  RepoReport,
} from "../lib/types.ts";
import { failed, ok } from "../../shared/outcome.ts";

const SLUG = "example-org/example-repo";
const HEAD = "a".repeat(40);
const MOVED = "d".repeat(40);
const ON: LabelConfig = { enabled: true, prefix: "jig:", onlyLabeled: false };
const NOW = Date.UTC(2026, 11, 1, 18, 0, 0);

const REVIEW: HeadCheck = {
  name: "AI review",
  app: "example-review",
  required: false,
  state: "success",
  startedAt: null,
};
const TEST: HeadCheck = {
  name: "test",
  app: "github-actions",
  required: true,
  state: "success",
  startedAt: null,
};

/** An open pull request as the tick's listing gives it. */
type Listed = ListingFacts & {
  url: string;
  title: string;
  headRefName: string;
  labels: string[];
  checksState?: string;
};

function listed(number: number, over: Partial<Listed> = {}): Listed {
  return {
    number,
    url: `https://github.com/${SLUG}/pull/${number}`,
    title: `change ${number}`,
    headRefName: `feature/${number}`,
    headRefOid: HEAD,
    isDraft: false,
    mergeable: "MERGEABLE",
    unresolvedThreads: 0,
    labels: [],
    checksState: "SUCCESS:2",
    ...over,
  };
}

/** A ledger of `cls`; a parked one waits on a review thread's park. */
function drive(number: number, cls: LedgerClass): DrivenPr {
  return {
    number,
    url: `https://github.com/${SLUG}/pull/${number}`,
    title: `change ${number}`,
    head: `feature/${number}`,
    class: cls,
    why: `the ledger reads ${cls}`,
    evidence: {},
    ...(cls === "parked"
      ? { waiting: [{ key: "T1", kind: "thread" as const, lines: [] }] }
      : {}),
  };
}

/** The forge's facts of a clean head the reviewer app checked, its required check green. */
function forge(number: number, over: Partial<ForgeFacts> = {}): ForgeFacts {
  return {
    number,
    head: HEAD,
    draft: false,
    mergeable: "MERGEABLE",
    mergeState: "CLEAN",
    mergeQueue: false,
    reviewDecision: null,
    authorAssociation: "MEMBER",
    labels: [],
    unresolvedThreads: 0,
    checks: [REVIEW, TEST],
    reviews: [],
    requested: [],
    methods: { squash: true, merge: false, rebase: false },
    partial: null,
    ...over,
  };
}

/** A fake forge, and kept readings that last across ticks in memory. */
function world() {
  const kept = new Map<number, KeptCard>();
  let reads = 0;
  const ioOf = (answer: Map<number, ForgeFacts> | null): BoardIo => ({
    read: async (_slug, numbers) => {
      reads += 1;
      if (answer === null) return failed("unreadable", "the forge timed out");
      return ok({
        pulls: new Map([...answer].filter(([n]) => numbers.includes(n))),
        cost: 1,
        remaining: 4800,
        limit: 5000,
      } satisfies FactsRead);
    },
    kept: {
      get: (_slug, n) => kept.get(n) ?? null,
      set: (_slug, n, value) => kept.set(n, value),
      prune: () => undefined,
    },
    wait: async () => undefined,
    now: () => NOW,
  });
  return { kept, ioOf, reads: () => reads };
}

type World = ReturnType<typeof world>;

interface Tick {
  prs: Listed[];
  drives?: DrivenPr[];
  /** The forge's facts; `null` for a read that fails. */
  forge: Map<number, ForgeFacts> | null;
  /** Below the board read's floor, so it is skipped for the forge's budget. */
  lowBudget?: boolean;
  actions?: Action[];
  values?: Record<string, unknown>;
}

/** One tick's board read, readiness and label projection. */
async function tick(w: World, t: Tick) {
  const drives = t.drives ?? [];
  const io = w.ioOf(t.forge);
  const held = new Set(
    t.prs.filter((p) => p.labels.includes("jig:hold")).map((p) => p.number),
  );
  const budget = (
    t.lowBudget === true
      ? { remaining: 100, limit: 5000, resetAt: "2026-12-01T19:00:00Z" }
      : { remaining: 4900, limit: 5000, resetAt: "2026-12-01T19:00:00Z" }
  ) as BoardInput["budget"];
  const board = await observeBoard(
    {
      slug: SLUG,
      values: t.values ?? { review: { reviewer_app: "example-review" } },
      drives,
      open: t.prs,
      labels: ON,
      held,
      serialized: { held: new Map() },
      budget: async () => budget,
    },
    io,
  );
  const byNumber = new Map(drives.map((d) => [d.number, d]));
  const readiness = new Map(
    t.prs.map((pr) => [
      pr.number,
      readinessOf({
        pr,
        drive: byNumber.get(pr.number),
        board,
        kept: keptReadiness(SLUG, pr.number, io),
        actions: t.actions ?? [],
        nowMs: NOW + 5 * 60_000,
      }),
    ]),
  );
  const planned = planLabels({
    config: ON,
    open: t.prs,
    read: new Set(t.prs.map((p) => p.number)),
    drives,
    merged: [],
    followedUp: new Set(),
    followupFailed: new Set(),
    followupUnplaced: new Set(),
    manualOps: null,
    own: [],
    readiness,
  });
  const change = (n: number) =>
    planned.changes.find((c) => c.pr === n && c.part === undefined) ?? null;
  return { board, readiness, planned, change };
}

describe("the readiness label, granted", () => {
  it("ends a held, parked pull request finished by hand with ready and none of parked, stale or driving; hold stays", async () => {
    const w = world();
    const pr = listed(7, {
      labels: ["jig:hold", "jig:parked", "jig:driving"],
    });
    const t = await tick(w, {
      prs: [pr],
      drives: [drive(7, "parked")],
      forge: new Map([[7, forge(7)]]),
    });
    expect(t.readiness.get(7)?.verdict).toBe("ready");
    expect(t.change(7)).toEqual({
      pr: 7,
      add: ["jig:ready"],
      remove: ["jig:driving", "jig:parked"],
    });
    const card = t.board.cards.find((c) => c.number === 7);
    expect([card?.place, card?.route, card?.held]).toEqual([
      "ready",
      "facts",
      true,
    ]);
    expect(card?.command).toContain(`--match-head-commit ${HEAD}`);
  });

  it("keeps a converged drive's converged label and adds ready beside it", async () => {
    const w = world();
    const converged: DrivenPr = {
      ...drive(7, "done"),
      evidence: { exit: 0, verifiedSha: HEAD },
    };
    const t = await tick(w, {
      prs: [listed(7, { labels: [] })],
      drives: [converged],
      forge: new Map([[7, forge(7)]]),
    });
    expect(t.change(7)).toEqual({
      pr: 7,
      add: ["jig:converged", "jig:ready"],
      remove: [],
    });
    expect(t.board.cards[0]?.route).toBe("drive");
  });

  it("grants nothing while a drive runs on it, here or in another clone", async () => {
    for (const cls of ["driven", "refused"] as const) {
      const w = world();
      const t = await tick(w, {
        prs: [listed(7, { labels: ["jig:driving"] })],
        drives: [drive(7, cls)],
        forge: new Map([[7, forge(7)]]),
      });
      expect(t.readiness.get(7)?.verdict).toBe("not-ready");
      expect(t.change(7)).toBeNull();
      expect(w.reads()).toBe(0);
    }
  });

  it("grants nothing while a park off a thread waits, or a need or a launch on it this tick", async () => {
    const finding: DrivenPr = {
      ...drive(7, "parked"),
      waiting: [{ key: "F1", kind: "finding", lines: [] }],
    };
    let t = await tick(world(), {
      prs: [listed(7, { labels: ["jig:parked"] })],
      drives: [finding],
      forge: new Map([[7, forge(7)]]),
    });
    expect(t.readiness.get(7)?.why).toContain("finding F1");
    const need = {
      stage: "notify",
      target: "PR #7",
      record: "forge",
      reason: "its drive stopped",
      evidence: {},
      cause: "needs-person",
    } as Action;
    t = await tick(world(), {
      prs: [listed(7, { labels: ["jig:stale"] })],
      drives: [drive(7, "stale")],
      forge: new Map([[7, forge(7)]]),
      actions: [need],
    });
    expect(t.readiness.get(7)?.verdict).toBe("not-ready");
    const { cause: _cause, ...rest } = need;
    const relaunch = { ...rest, stage: "rearm" } as Action;
    t = await tick(world(), {
      prs: [listed(7, { labels: ["jig:stale"] })],
      drives: [drive(7, "stale")],
      forge: new Map([[7, forge(7)]]),
      actions: [relaunch],
    });
    expect(t.readiness.get(7)?.why).toBe(
      "the dispatcher launches a drive on it",
    );
  });
});

describe("the readiness label beside the tick's own plan", () => {
  it("grants it on a held parked or stale pull request and on a parked one whose parks are settled, and withholds it where the plan launches a drive", async () => {
    const w = world();
    const prs = [
      listed(7, { labels: ["jig:hold", "jig:parked", "jig:driving"] }),
      listed(8, { labels: ["jig:hold", "jig:stale"] }),
      listed(9, { labels: ["jig:parked"] }),
      listed(10, { labels: ["jig:stale"] }),
    ];
    const drives = [
      drive(7, "parked"),
      drive(8, "stale"),
      drive(9, "parked"),
      drive(10, "stale"),
    ];
    const held = new Set([7, 8]);
    const board = await observeBoard(
      {
        slug: SLUG,
        values: { review: { reviewer_app: "example-review" } },
        drives,
        open: prs,
        labels: ON,
        held,
        serialized: { held: new Map() },
        budget: async () =>
          ({
            remaining: 4900,
            limit: 5000,
            resetAt: "2026-12-01T19:00:00Z",
          }) as BoardInput["budget"],
      },
      w.ioOf(new Map(prs.map((p) => [p.number, forge(p.number)]))),
    );
    const plan = planTick(planInput(NOW, { drives, held }));
    expect(plan.held.map((a) => [a.target, a.stage]).sort()).toEqual([
      ["PR #7", "notify"],
      ["PR #8", "rearm"],
    ]);
    expect(
      plan.actions
        .filter((a) => /^PR #(9|10)$/.test(a.target))
        .map((a) => [a.target, a.stage]),
    ).toEqual(
      expect.arrayContaining([
        ["PR #9", "notify"],
        ["PR #10", "rearm"],
      ]),
    );
    const readiness = readinessMap(
      SLUG,
      { open: prs, read: new Set(prs.map((p) => p.number)), drives, board },
      {
        actions: plan.actions,
        labels: { held: plan.held } as NonNullable<RepoReport["labels"]>,
      },
      w.ioOf(null),
    );
    expect([7, 8, 9, 10].map((n) => readiness.get(n)?.verdict)).toEqual([
      "ready",
      "ready",
      "ready",
      "not-ready",
    ]);
    expect(readiness.get(10)?.why).toBe(
      "the dispatcher launches a drive on it",
    );
  });
});

describe("one predicate", () => {
  it("gives the label, the board's card and the line jig ask reads the same placement", async () => {
    const t = await tick(world(), {
      prs: [listed(7, { labels: ["jig:hold", "jig:parked"] })],
      drives: [drive(7, "parked")],
      forge: new Map([[7, forge(7)]]),
    });
    const [line] = readyOf([
      { slug: SLUG, board: t.board } as unknown as RepoReport,
    ]);
    expect(t.readiness.get(7)?.verdict).toBe("ready");
    expect([
      line?.place,
      line?.lane,
      line?.route,
      line?.held,
      line?.head,
    ]).toEqual(["ready", "merge-now", "facts", true, HEAD]);
    expect(t.readiness.get(7)?.why).toBe(`${line?.lane}: ${line?.says}`);
  });
});

describe("the readiness label, withdrawn", () => {
  const ready = () => listed(7, { labels: ["jig:ready"] });

  it("withdraws at a push to the head or a conflict with the base, and keeps it on a pull request merely behind its base", async () => {
    const w = world();
    await tick(w, { prs: [ready()], forge: new Map([[7, forge(7)]]) });
    const pushed = await tick(w, {
      prs: [listed(7, { labels: ["jig:ready"], headRefOid: MOVED })],
      forge: new Map([[7, forge(7, { head: MOVED, checks: [TEST] })]]),
    });
    expect(pushed.change(7)?.remove).toEqual(["jig:ready"]);
    for (const values of [{ review: { reviewer_app: "example-review" } }, {}]) {
      const v = world();
      await tick(v, {
        prs: [ready()],
        forge: new Map([[7, forge(7)]]),
        values,
      });
      const running = await tick(v, {
        prs: [listed(7, { labels: ["jig:ready"], headRefOid: MOVED })],
        forge: new Map([
          [
            7,
            forge(7, {
              head: MOVED,
              checks: [REVIEW, { ...TEST, state: "pending" }],
            }),
          ],
        ]),
        values,
      });
      expect(running.board.cards[0]?.place).toBe("stay");
      expect(running.readiness.get(7)?.why).toContain("its head moved");
      expect(running.change(7)?.remove).toEqual(["jig:ready"]);
      const settled = await tick(v, {
        prs: [listed(7, { labels: ["jig:ready"], headRefOid: MOVED })],
        forge: new Map([[7, forge(7, { head: MOVED })]]),
        values,
      });
      expect(settled.readiness.get(7)?.verdict).toBe("ready");
      expect(settled.change(7)).toBeNull();
    }
    const conflict = await tick(world(), {
      prs: [listed(7, { labels: ["jig:ready"], mergeable: "CONFLICTING" })],
      forge: new Map([[7, forge(7, { mergeable: "CONFLICTING" })]]),
    });
    expect(conflict.change(7)?.remove).toEqual(["jig:ready"]);
    const behind = await tick(world(), {
      prs: [ready()],
      forge: new Map([[7, forge(7, { mergeState: "BEHIND" })]]),
    });
    expect(behind.readiness.get(7)?.verdict).toBe("ready");
    expect(behind.change(7)).toBeNull();
  });

  it("keeps it on every ready pull request behind its base, the one in update next and the ones in Coming behind it", async () => {
    const prs = [7, 8, 9].map((n) => listed(n, { labels: ["jig:ready"] }));
    const t = await tick(world(), {
      prs,
      forge: new Map(
        [7, 8, 9].map((n) => [n, forge(n, { mergeState: "BEHIND" })] as const),
      ),
    });
    expect(t.board.cards.map((c) => c.place).sort()).toEqual([
      "coming",
      "coming",
      "ready",
    ]);
    for (const n of [7, 8, 9]) {
      expect(t.readiness.get(n)?.verdict).toBe("ready");
      expect(t.change(n)).toBeNull();
    }
  });

  it("withholds it while a required check is pending or failed or the reviewer app's check is missing, not for a failure that is not required", async () => {
    const at = (checks: HeadCheck[], mergeState = "CLEAN") =>
      tick(world(), {
        prs: [listed(7, { labels: ["jig:hold"] })],
        forge: new Map([[7, forge(7, { checks, mergeState })]]),
      });
    for (const state of ["pending", "failure"] as const)
      expect((await at([REVIEW, { ...TEST, state }])).change(7)).toBeNull();
    expect((await at([TEST])).change(7)).toBeNull();
    const lint: HeadCheck = {
      ...TEST,
      name: "lint",
      required: false,
      state: "failure",
    };
    expect((await at([REVIEW, TEST, lint], "UNSTABLE")).change(7)).toEqual({
      pr: 7,
      add: ["jig:ready"],
      remove: [],
    });
  });

  it("with the board read refused for budget, grants nothing, withdraws only on the listing's facts and reports the rest as not read with its age", async () => {
    const w = world();
    await tick(w, { prs: [ready()], forge: new Map([[7, forge(7)]]) });
    const refused = (pr: Listed) =>
      tick(w, { prs: [pr], forge: null, lowBudget: true });
    const left = await refused(ready());
    expect(left.change(7)).toBeNull();
    expect(left.readiness.get(7)).toEqual({
      verdict: "unknown",
      why: expect.stringMatching(
        /^not read: the forge budget is kept for the drives .*; the last reading, of 2026-12-01T18:00:00\.000Z \(5m old\)$/,
      ),
    });
    expect(left.planned.report.ready?.[0]?.verdict).toBe("unknown");
    const fresh = await refused(listed(8, { labels: ["jig:hold"] }));
    expect(fresh.change(8)).toBeNull();
    for (const facts of [
      { headRefOid: MOVED },
      { mergeable: "CONFLICTING" },
      { isDraft: true },
      { unresolvedThreads: 1 },
    ]) {
      const t = await refused(listed(7, { labels: ["jig:ready"], ...facts }));
      expect(t.change(7)?.remove).toEqual(["jig:ready"]);
    }
  });

  it("with the board read failed, leaves the label as it is", async () => {
    const t = await tick(world(), { prs: [ready()], forge: null });
    expect(t.readiness.get(7)?.why).toContain(
      "not read: the board read failed: the forge timed out",
    );
    expect(t.change(7)).toBeNull();
  });
});

describe("the readiness candidates' reads", () => {
  it("reuses a candidate's card under an unchanged head and checks state, and reads it again once either moves", async () => {
    const w = world();
    const facts = new Map([[7, forge(7)]]);
    const held = { labels: ["jig:hold"] };
    await tick(w, { prs: [listed(7, held)], forge: facts });
    await tick(w, { prs: [listed(7, held)], forge: facts });
    expect(w.reads()).toBe(1);
    await tick(w, {
      prs: [listed(7, { ...held, checksState: "FAILURE:1,SUCCESS:1" })],
      forge: facts,
    });
    expect(w.reads()).toBe(2);
  });
});
