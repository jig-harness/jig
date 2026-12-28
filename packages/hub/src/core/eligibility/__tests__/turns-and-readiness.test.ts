import { describe, expect, test } from "bun:test";
import { evaluatePrReadiness, isPrDriveSettled } from "../readiness.ts";
import {
  launchGroupOrder,
  MAX_STARTS_WAITED,
  orderAcrossRepositories,
  rotateRepositories,
  type TurnOffer,
} from "../turns.ts";
import { DEFAULT_WEIGHTS } from "../ranking.ts";

function offer(
  repo: string,
  id: string,
  overrides: Partial<TurnOffer> = {},
): TurnOffer {
  return {
    workId: `${repo}#${id}`,
    repo,
    actionKind: "pickup",
    lane: "core",
    memberCount: 1,
    expedited: false,
    ...overrides,
  };
}

describe("fair cross-repository turn-sharing", () => {
  test("alternates launch groups and rotates starting repository every two turns", () => {
    expect(launchGroupOrder(0)).toEqual(["drives", "background"]);
    expect(launchGroupOrder(1)).toEqual(["background", "drives"]);
    expect(rotateRepositories(["a", "b", "c"], 0)).toEqual(["a", "b", "c"]);
    expect(rotateRepositories(["a", "b", "c"], 1)).toEqual(["a", "b", "c"]);
    expect(rotateRepositories(["a", "b", "c"], 2)).toEqual(["b", "c", "a"]);
    expect(rotateRepositories(["a", "b", "c"], 4)).toEqual(["c", "a", "b"]);
  });

  test("round-robins fairly across repositories so a large backlog never starves a sibling repo", () => {
    const offers = [
      offer("org/a", "1"),
      offer("org/a", "2"),
      offer("org/a", "3"),
      offer("org/b", "1"),
      offer("org/b", "2"),
    ];
    const turn0 = orderAcrossRepositories({
      offers,
      repoOrder: ["org/a", "org/b"],
      turnState: { turnIndex: 0 },
    });
    expect(turn0.ordered.map((o) => o.workId)).toEqual([
      "org/a#1",
      "org/b#1",
      "org/a#2",
      "org/b#2",
      "org/a#3",
    ]);

    // On turn 2, repo `org/b` leads first.
    const turn2 = orderAcrossRepositories({
      offers,
      repoOrder: ["org/a", "org/b"],
      turnState: { turnIndex: 2 },
    });
    expect(turn2.ordered.map((o) => o.workId)).toEqual([
      "org/b#1",
      "org/a#1",
      "org/b#2",
      "org/a#2",
      "org/a#3",
    ]);
  });

  test("uses deterministic van der Corput weighted turns when repository weights differ", () => {
    const offers = [
      offer("org/heavy", "1"),
      offer("org/heavy", "2"),
      offer("org/heavy", "3"),
      offer("org/heavy", "4"),
      offer("org/light", "1"),
      offer("org/light", "2"),
    ];
    const first = orderAcrossRepositories({
      offers,
      repoOrder: ["org/heavy", "org/light"],
      repoWeights: { "org/heavy": 3, "org/light": 1 },
      turnState: { turnIndex: 1, repoLaunchCount: {} },
    });
    const second = orderAcrossRepositories({
      offers,
      repoOrder: ["org/heavy", "org/light"],
      repoWeights: { "org/heavy": 3, "org/light": 1 },
      turnState: { turnIndex: 1, repoLaunchCount: {} },
    });
    // Deterministic for equal inputs and spreads light repo turns without clumping.
    expect(first.ordered.map((o) => o.workId)).toEqual(
      second.ordered.map((o) => o.workId),
    );
    expect(
      first.ordered.slice(0, 4).filter((o) => o.repo === "org/heavy"),
    ).toHaveLength(3);
    expect(
      first.ordered.slice(0, 4).filter((o) => o.repo === "org/light"),
    ).toHaveLength(1);
  });

  test("interleaves drives and background groups by turn parity and supports host-wide priority walk", () => {
    const offers = [
      offer("org/a", "p1", { actionKind: "pickup", lane: "tactical" }),
      offer("org/b", "p2", { actionKind: "pickup", lane: "core" }),
      offer("org/a", "pr-1", {
        actionKind: "review.respond",
        lane: "unallocated",
      }),
    ];
    const even = orderAcrossRepositories({
      offers,
      repoOrder: ["org/a", "org/b"],
      turnState: { turnIndex: 0 },
      hostRanking: {
        enforce: true,
        weights: DEFAULT_WEIGHTS,
        week: { d0: 0, charges: [] },
        epochs: { startN: {} },
      },
    });
    // Even turn leads with drives (`review.respond`), then host-ranked pickups (`core` before `tactical`).
    expect(even.ordered.map((o) => o.workId)).toEqual([
      "org/a#pr-1",
      "org/b#p2",
      "org/a#p1",
    ]);

    const odd = orderAcrossRepositories({
      offers,
      repoOrder: ["org/a", "org/b"],
      turnState: { turnIndex: 1 },
      hostRanking: {
        enforce: true,
        weights: DEFAULT_WEIGHTS,
        week: { d0: 0, charges: [] },
        epochs: { startN: {} },
      },
    });
    // Odd turn leads with background pickups first, then drives.
    expect(odd.ordered.map((o) => o.workId)).toEqual([
      "org/b#p2",
      "org/a#p1",
      "org/a#pr-1",
    ]);
  });

  test("round-robin does not skip a sibling when a repo drains and includes repos missing from repoOrder", () => {
    const rr = orderAcrossRepositories({
      offers: [
        offer("org/a", "a1"),
        offer("org/a", "a2"),
        offer("org/b", "b1"),
        offer("org/c", "c1"),
        offer("org/c", "c2"),
      ],
      repoOrder: ["org/a", "org/b", "org/c"],
      turnState: { turnIndex: 0 },
    });
    // When org/b drains after b1, org/c still gets c1 before org/a takes a2.
    expect(rr.ordered.map((o) => o.workId)).toEqual([
      "org/a#a1",
      "org/b#b1",
      "org/c#c1",
      "org/a#a2",
      "org/c#c2",
    ]);

    const missingOrder = orderAcrossRepositories({
      offers: [offer("org/a", "a1"), offer("org/unlisted", "u1")],
      repoOrder: ["org/a"],
      turnState: { turnIndex: 0 },
    });
    expect(missingOrder.ordered.map((o) => o.workId)).toEqual([
      "org/a#a1",
      "org/unlisted#u1",
    ]);
  });

  test("with one free slot a repository with ready work starts within five starts, whatever the others hold", () => {
    expect(MAX_STARTS_WAITED).toBe(4);
    // One slot at a time; the busy repository always has urgent and core work.
    const run = (quiet: readonly string[], carried: boolean) => {
      const repos = ["org/busy", ...quiet];
      const waited = Object.fromEntries(repos.map((repo) => [repo, 0]));
      const started: string[] = [];
      for (let n = 0; n < 60; n++) {
        const [first] = orderAcrossRepositories({
          offers: [
            offer("org/busy", `u${n}`, { lane: "urgent", expedited: true }),
            offer("org/busy", `c${n}`, { objectiveId: "busy" }),
            ...quiet.map((repo) => offer(repo, "1", { lane: "unallocated" })),
          ],
          repoOrder: repos,
          turnState: { turnIndex: n },
          hostRanking: {
            enforce: true,
            weights: DEFAULT_WEIGHTS,
            week: { d0: 0, charges: [] },
            epochs: { startN: {} },
            objectives: [{ id: "busy", lane: "core" }],
            ...(carried ? { startsWaited: { ...waited } } : {}),
          },
        }).ordered;
        const repo = first?.repo ?? "";
        started.push(repo);
        for (const other of repos)
          waited[other] = other === repo ? 0 : (waited[other] ?? 0) + 1;
      }
      // The most starts of others between two of each quiet repository's.
      return quiet.map((repo) =>
        Math.max(
          ...started
            .join(",")
            .split(repo)
            .slice(0, -1)
            .map((gap) => gap.split(",").filter(Boolean).length),
        ),
      );
    };
    expect(run(["org/quiet"], false)).toEqual([-Infinity]);
    expect(run(["org/quiet"], true)).toEqual([4]);
    // Two that wait as long take the next two starts, the longer one first:
    // each waits at most one start more.
    for (const gap of run(["org/quiet", "org/still"], true))
      expect(gap).toBeOneOf([MAX_STARTS_WAITED, MAX_STARTS_WAITED + 1]);
  });

  test("tracker-priority fallback serves the repository whose turn is due", () => {
    const { ordered } = orderAcrossRepositories({
      offers: [
        offer("org/a", "1", { lane: "urgent" }),
        offer("org/b", "1", { lane: "unallocated" }),
      ],
      repoOrder: ["org/a", "org/b"],
      hostRanking: {
        enforce: false,
        weights: DEFAULT_WEIGHTS,
        week: { d0: 0, charges: [] },
        epochs: { startN: {} },
        objectives: [],
        startsWaited: { "org/a": 0, "org/b": MAX_STARTS_WAITED },
      },
    });
    expect(ordered.map((entry) => entry.repo)).toEqual(["org/b", "org/a"]);
  });

  test("hostRanking gives each objective its share over all repositories", () => {
    const offers = ["1", "2", "3"].flatMap((id) => [
      offer("org/a", id, { objectiveId: "a" }),
      offer("org/b", id, { objectiveId: "b" }),
    ]);
    const { ordered } = orderAcrossRepositories({
      offers,
      repoOrder: ["org/a", "org/b"],
      hostRanking: {
        enforce: true,
        weights: DEFAULT_WEIGHTS,
        week: { d0: 0, charges: [] },
        epochs: { startN: {} },
        objectives: [
          { id: "a", lane: "core", share: 2 / 3 },
          { id: "b", lane: "core", share: 1 / 3 },
        ],
      },
    });
    expect(ordered.map((o) => o.workId)).toEqual([
      "org/a#1",
      "org/b#1",
      "org/a#2",
      "org/a#3",
      "org/b#2",
      "org/b#3",
    ]);
  });

  test("hostRanking surfaces paused lanes and held unallocated offers in withheld and honors expedited", () => {
    const res = orderAcrossRepositories({
      offers: [
        offer("org/a", "p-tactical", {
          actionKind: "pickup",
          lane: "tactical",
        }),
        offer("org/a", "p-unalloc", {
          actionKind: "pickup",
          lane: "unallocated",
        }),
        offer("org/b", "p-core", { actionKind: "pickup", lane: "core" }),
        offer("org/b", "p-exp", {
          actionKind: "pickup",
          lane: "tactical",
          expedited: true,
        }),
      ],
      repoOrder: ["org/a", "org/b"],
      turnState: { turnIndex: 1 },
      hostRanking: {
        enforce: true,
        weights: { core: 100, tactical: 0, peripheral: 0, "bug-other": 0 },
        unallocatedPolicy: "hold",
        week: { d0: 0, charges: [] },
        epochs: { startN: {} },
      },
    });
    expect(res.ordered.map((o) => o.workId)).toEqual([
      "org/b#p-exp",
      "org/b#p-core",
    ]);
    expect(res.withheld).toEqual([
      expect.objectContaining({
        code: "lane-paused",
        lane: "tactical",
        offer: expect.objectContaining({ workId: "org/a#p-tactical" }),
      }),
      expect.objectContaining({
        code: "unallocated-held",
        offer: expect.objectContaining({ workId: "org/a#p-unalloc" }),
      }),
    ]);
  });

  test("hostRanking does not hold dispatched work outside the objectives", () => {
    const res = orderAcrossRepositories({
      offers: [
        offer("org/a", "p-dispatched", {
          actionKind: "pickup",
          lane: "unallocated",
          dispatched: true,
        }),
        offer("org/a", "p-unalloc", {
          actionKind: "pickup",
          lane: "unallocated",
        }),
      ],
      repoOrder: ["org/a"],
      hostRanking: {
        enforce: true,
        weights: { core: 100, tactical: 0, peripheral: 0, "bug-other": 0 },
        unallocatedPolicy: "hold",
        week: { d0: 0, charges: [] },
        epochs: { startN: {} },
      },
    });
    expect(res.ordered.map((o) => o.workId)).toEqual(["org/a#p-dispatched"]);
    expect(res.withheld).toEqual([
      expect.objectContaining({
        code: "unallocated-held",
        offer: expect.objectContaining({ workId: "org/a#p-unalloc" }),
      }),
    ]);
  });
});

describe("pull-request merge-readiness projection", () => {
  const baseSha = "a".repeat(40);
  const movedSha = "b".repeat(40);

  test("grants ready on Ready or update-next board cards and withdraws on draft, conflict, thread or moved head", () => {
    const ready = evaluatePrReadiness({
      pr: {
        number: 7,
        headSha: baseSha,
        isDraft: false,
        mergeableState: "clean",
        unresolvedThreads: 0,
      },
      drive: { state: "converged" },
      board: {
        ok: true,
        cards: [
          {
            number: 7,
            place: "ready",
            lane: "Ready",
            says: "all checks green",
          },
        ],
        unread: [],
      },
      kept: null,
      nowMs: 10_000,
    });
    expect(ready.verdict).toBe("ready");

    const queued = evaluatePrReadiness({
      pr: {
        number: 7,
        headSha: baseSha,
        isDraft: false,
        mergeableState: "behind",
        unresolvedThreads: 0,
      },
      board: {
        ok: true,
        cards: [
          {
            number: 7,
            place: "other",
            lane: "Coming",
            says: "behind #6",
            queuedBehind: 6,
          },
        ],
        unread: [],
      },
      kept: null,
      nowMs: 10_000,
    });
    expect(queued.verdict).toBe("ready");

    const moved = evaluatePrReadiness({
      pr: {
        number: 7,
        headSha: movedSha,
        isDraft: false,
        mergeableState: "clean",
        unresolvedThreads: 0,
      },
      board: { ok: false, reason: "budget", cards: [], unread: [] },
      kept: { headSha: baseSha, atMs: 5_000, grantedHeadSha: baseSha },
      nowMs: 10_000,
    });
    expect(moved.verdict).toBe("not-ready");
    expect(moved.why).toContain("head moved");
  });

  test("treats parked thread-only drives as settled once unresolvedThreads is 0 and returns unknown when board did not read", () => {
    expect(
      isPrDriveSettled(
        { state: "parked", waitingParks: [{ kind: "thread", key: "th-1" }] },
        { unresolvedThreads: 0 },
      ).met,
    ).toBe(true);
    expect(
      isPrDriveSettled(
        { state: "parked", waitingParks: [{ kind: "decision", key: "d-1" }] },
        { unresolvedThreads: 0 },
      ).met,
    ).toBe(false);

    const unknown = evaluatePrReadiness({
      pr: {
        number: 9,
        headSha: baseSha,
        isDraft: false,
        mergeableState: "clean",
        unresolvedThreads: 0,
      },
      board: { ok: false, reason: "forge rate limited", cards: [], unread: [] },
      kept: { headSha: baseSha, atMs: 4_000, grantedHeadSha: baseSha },
      nowMs: 10_000,
    });
    expect(unknown.verdict).toBe("unknown");
    expect(unknown.why).toContain("forge rate limited");
  });
});
