/**
 * What ranks a Ready card and what merging it does (`ready-evidence.ts`):
 * a file counts once however many high-risk areas own it, an unread fact is a
 * gap and never zero, and a release is a pickup whose own hold waits for this
 * merge, not a pull request serialized behind it and not a person's hold.
 */
import { describe, expect, it } from "bun:test";
import { parseCatalog } from "../../skills/drive-pr/scripts/lib/change-areas-catalog.ts";
import type { PullDiff } from "../../skills/drive-pr/scripts/lib/pull-diff.ts";
import type { BoardCard } from "../lib/board.ts";
import type { LineReady } from "../lib/dashboard-contract.ts";
import type { PersonPickupHold } from "../lib/person-pickup-holds.ts";
import { type MergeFacts, mergeEvidence } from "../lib/ready-evidence.ts";

const NOW = "2026-11-03T16:45:00.000Z";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

const CATALOG = parseCatalog({
  areas: {
    api: { paths: ["src/api/**"], review: { skills: ["security-review"] } },
    auth: { paths: ["src/api/auth/**"], reviewRisk: "high" },
    docs: { paths: ["docs/**"], review: { skills: [] } },
  },
});

const diff = (
  files: Record<string, number> | null,
  over: Partial<PullDiff> = {},
): PullDiff => ({
  branch: "main",
  additions: 40,
  deletions: 2,
  changedFiles: Object.keys(files ?? {}).length,
  files:
    files === null
      ? null
      : Object.entries(files).map(([path, lines]) => ({ path, lines })),
  ...over,
});

function card(number: number, fields: Partial<BoardCard> = {}): BoardCard {
  return {
    number,
    url: `https://forge.example/acme/app/pull/${number}`,
    title: "A change",
    head: HEAD,
    place: "ready",
    route: "drive",
    held: false,
    lane: "merge-now",
    says: "",
    waitsOn: { kind: "waiting", for: "" },
    conditions: [],
    failing: [],
    requested: [],
    command: null,
    withheld: null,
    unblocks: [],
    base: BASE,
    since: NOW,
    ...fields,
  } as BoardCard;
}

function hold(item: string, fields: Partial<PersonPickupHold> = {}) {
  return {
    item,
    by: "maintainer",
    at: NOW,
    title: `Item ${item}`,
    url: null,
    ...fields,
  };
}

function facts(fields: Partial<MergeFacts> = {}): MergeFacts {
  return {
    cards: [],
    catalog: CATALOG,
    catalogMissing: "no catalog",
    holds: [],
    holdsMissing: "",
    priorityOf: () => ({ value: "high", readAt: NOW }),
    before: () => undefined,
    at: NOW,
    ...fields,
  };
}

const gapsOf = (evidence: { gaps: Array<{ field: string }> }) =>
  evidence.gaps.map((gap) => gap.field);

describe("a Ready card's lines and areas", () => {
  it("counts a file once, however many high-risk areas own it", () => {
    const evidence = mergeEvidence(
      card(7, {
        pullDiff: diff({
          "src/api/auth/login.ts": 30,
          "src/api/list.ts": 5,
          "docs/guide.md": 7,
        }),
      }),
      facts(),
    );
    expect(evidence.highRiskLines).toBe(35);
    expect(evidence).toMatchObject({ changedLines: 42, changedFiles: 3 });
    expect(evidence.areas).toEqual([
      { key: "api", highRisk: true },
      { key: "auth", highRisk: true },
      { key: "docs", highRisk: false },
    ]);
    expect(evidence.gaps).toEqual([]);
  });

  it("says zero only when every file was read and none is in a high-risk area", () => {
    const of = (pullDiff: PullDiff) =>
      mergeEvidence(card(7, { pullDiff }), facts());
    const none = of(diff({ "docs/guide.md": 7 }));
    expect([none.highRiskLines, gapsOf(none)]).toEqual([0, []]);

    // The forge counted 140 files and one page did not hold them all.
    const long = of(diff(null, { changedFiles: 140 }));
    expect([long.highRiskLines, long.areas, long.recheck]).toEqual([
      null,
      null,
      null,
    ]);
    expect(long).toMatchObject({ changedLines: 42, changedFiles: 140 });
    expect(gapsOf(long)).toEqual(["highRiskLines", "areas", "recheck"]);
  });

  it("gives a gap, not a zero, without a catalog or without the diff", () => {
    const uncatalogued = mergeEvidence(
      card(7, { pullDiff: diff({ "src/api/list.ts": 5 }) }),
      facts({ catalog: null, catalogMissing: "the catalog is missing" }),
    );
    expect(uncatalogued.highRiskLines).toBeNull();
    expect(uncatalogued.gaps).toContainEqual({
      field: "highRiskLines",
      reason: "the catalog is missing",
    });

    const { base: _none, ...baseless } = card(7);
    const unread = mergeEvidence(
      baseless,
      facts({
        holds: null,
        holdsMissing: "the holds did not read: the database is locked",
        priorityOf: () => null,
      }),
    );
    expect(unread).toMatchObject({
      priority: null,
      releases: null,
      highRiskLines: null,
      changedLines: null,
      changedFiles: null,
      areas: null,
      recheck: null,
      base: { branch: null, head: null },
    });
    expect(unread.gaps).toContainEqual({
      field: "releases",
      reason: "the holds did not read: the database is locked",
    });
    expect(gapsOf(unread).sort()).toEqual([
      "areas",
      "base.branch",
      "base.head",
      "changedFiles",
      "changedLines",
      "highRiskLines",
      "priority",
      "recheck",
      "releases",
    ]);
  });
});

describe("what a merge releases", () => {
  it("lists only unsettled holds whose own condition is this merge", () => {
    const evidence = mergeEvidence(
      card(7, { pullDiff: diff({}), unblocks: [8, 9] }),
      facts({
        holds: [
          hold("ENG-1", { condition: { kind: "pr-merged", pr: 7 } }),
          hold("ENG-2"),
          hold("ENG-3", { condition: { kind: "pr-merged", pr: 12 } }),
          hold("ENG-4", { condition: { kind: "item-closed", item: "ENG-9" } }),
          hold("ENG-5", {
            condition: { kind: "pr-merged", pr: 7 },
            settled: "cleared",
          }),
          hold("ENG-6", {
            condition: { kind: "pr-merged", pr: 7 },
            unreadableCondition: true,
          }),
        ],
      }),
    );
    // Neither the pull requests serialized behind it nor a person's own hold.
    expect(evidence.releases).toEqual([
      { item: "ENG-1", title: "Item ENG-1", url: null },
    ]);
  });
});

describe("what to look at again after a merge", () => {
  it("names the Ready pull requests into the same branch that share files", () => {
    const own = card(7, { pullDiff: diff({ "a.ts": 1, "b.ts": 1 }) });
    const evidence = mergeEvidence(
      own,
      facts({
        cards: [
          own,
          card(8, { pullDiff: diff({ "a.ts": 1 }) }),
          card(9, { pullDiff: diff({ "a.ts": 1, "b.ts": 2, "c.ts": 3 }) }),
          card(10, { pullDiff: diff({ "c.ts": 1 }) }),
          card(11, { pullDiff: diff({ "a.ts": 1 }, { branch: "release" }) }),
          card(12, { pullDiff: diff({ "a.ts": 1 }), place: "coming" }),
          card(13, { pullDiff: diff(null) }),
          // Its size did not read, so which branch it merges into is not known.
          card(14),
        ],
      }),
    );
    expect(evidence.recheck).toEqual([
      { pr: 9, sharedFiles: 2 },
      { pr: 8, sharedFiles: 1 },
    ]);
    expect(evidence.gaps).toEqual([
      { field: "recheck", reason: expect.stringContaining("#13, #14") },
    ]);
  });
});

describe("how long a card has been ready", () => {
  const before = (fields: Partial<LineReady>): LineReady =>
    ({
      place: "ready",
      head: HEAD,
      since: NOW,
      evidence: { readyAt: "2026-11-02T08:00:00.000Z" },
      ...fields,
    }) as LineReady;
  const at = (
    earlier: LineReady | undefined,
    place: BoardCard["place"] = "ready",
  ) =>
    mergeEvidence(card(7, { place }), facts({ before: () => earlier })).readyAt;

  const EARLIER = "2026-11-02T08:00:00.000Z";

  it("keeps the first time at the same head and starts again at another", () => {
    expect(at(undefined)).toBe(NOW);
    expect(at(before({}))).toBe(EARLIER);
    expect(at(before({ head: BASE }))).toBe(NOW);
    expect(at(before({ head: BASE }), "coming")).toBeNull();
    expect(at(undefined, "coming")).toBeNull();
  });

  it("keeps it while the card is out of Ready and when it returns", () => {
    const out = at(before({}), "coming");
    expect(out).toBe(EARLIER);
    const coming = (readyAt: string | null) =>
      before({ place: "coming", evidence: { readyAt } as never });
    expect(at(coming(out))).toBe(EARLIER);
    expect(at(coming(null))).toBe(NOW);
  });
});
