/**
 * line-merge.ts: a tick that read only some repositories replaces their part
 * of the line and keeps the rest, each entry marked with the tick it is from.
 */
import { describe, expect, test } from "bun:test";
import type {
  LineNeed,
  LineQueued,
  LineRepo,
  LineSession,
  LineSnapshot,
} from "../lib/dashboard-contract.ts";
import {
  identifiedSlugs,
  mergeLine,
  readBy,
  withLastSlugs,
} from "../lib/line-merge.ts";
import { refusedRepos } from "../lib/line-unread.ts";

const LISTED = [{ path: "/w/a" }, { path: "/w/b" }];

function repo(slug: string, path: string): LineRepo {
  return {
    slug,
    path,
    stages: ["pickup"],
    refused: null,
    failedReads: [],
    notes: [],
  };
}

function need(slug: string, target: string): LineNeed {
  return {
    cause: "stalled",
    stage: "pickup",
    repo: slug,
    target,
    pr: null,
    item: target,
    url: null,
    title: null,
    since: "2026-11-10T10:00:00.000Z",
    reason: "stalled",
    decisions: [],
    notified: null,
    workspaces: [],
  };
}

function queued(slug: string, target: string): LineQueued {
  return {
    source: "assigned",
    group: "never",
    repo: slug,
    target,
    pr: null,
    item: target,
    url: null,
    title: null,
    why: "held",
    stale: false,
    assignedBy: null,
    hold: null,
    launch: null,
  };
}

function session(slug: string, target: string): LineSession {
  return {
    record: `${slug} ${target}`,
    account: "a",
    vendor: "claude",
    repo: slug,
    stage: "pickup",
    target,
    pr: null,
    item: target,
    url: null,
    title: null,
    createdAt: "2026-11-10T10:00:00.000Z",
    launch: "alive",
    launchReason: null,
    agent: null,
    round: null,
    samples: [],
    heartbeat: null,
    passTimeoutSec: null,
    workspace: null,
    replaces: null,
    episode: null,
    nudge: null,
    drifting: null,
    waiting: null,
  };
}

/** The line one tick built from the repositories it read, as `buildLine` leaves it. */
function tickLine(
  startedAt: string,
  parts: Array<{ slug: string; path: string; n: number }>,
): LineSnapshot {
  return readBy(
    {
      version: 1,
      runId: startedAt,
      startedAt,
      finishedAt: startedAt,
      exitStatus: 0,
      apply: true,
      applyWithheld: null,
      intervalMs: 120_000,
      longestTickMs: 60_000,
      plugin: null,
      accounts: [],
      lastAccount: null,
      sessions: parts.map((p) => session(p.slug, `${p.slug}-S${p.n}`)),
      needs: parts.map((p) => need(p.slug, `${p.slug}-N${p.n}`)),
      queue: parts.map((p) => queued(p.slug, `${p.slug}-Q${p.n}`)),
      ready: [],
      repos: parts.map((p) => repo(p.slug, p.path)),
    },
    startedAt,
    startedAt,
  );
}

const REFUSAL =
  "the forge cannot say which repository this is: the rate limit holds the call, so nothing was sent";

/** The line of a tick that could not identify the repositories at `paths`, as `buildLine` leaves it. */
function refusedTick(startedAt: string, paths: string[]): LineSnapshot {
  return readBy(
    {
      ...tickLine(startedAt, []),
      repos: paths.map((path) => ({
        ...repo("?", path),
        slug: null,
        refused: REFUSAL,
      })),
    },
    startedAt,
    startedAt,
  );
}

/** The line of a tick that identified the repository at `path` as `slug`, then could not read its configuration. */
function unobservedTick(
  startedAt: string,
  slug: string,
  path: string,
  reason = REFUSAL,
): LineSnapshot {
  return readBy(
    {
      ...tickLine(startedAt, []),
      repos: [{ ...repo(slug, path), refused: reason, unobserved: true }],
    },
    startedAt,
    startedAt,
  );
}

describe("mergeLine", () => {
  test("a repository the tick could not identify keeps its part from the tick that last read it, with this tick's refusal", () => {
    const before = tickLine("2026-11-10T10:00:00.000Z", [
      { slug: "A", path: "/w/a", n: 0 },
      { slug: "B", path: "/w/b", n: 0 },
    ]);
    const failed = refusedTick("2026-11-10T10:02:00.000Z", ["/w/b"]);
    const line = mergeLine(before, failed, LISTED, "fresh");
    expect(line.needs.map((x) => x.target)).toEqual(["A-N0", "B-N0"]);
    expect(line.sessions.map((x) => x.target)).toEqual(["A-S0", "B-S0"]);
    expect(line.queue.map((x) => x.target)).toEqual(["A-Q0", "B-Q0"]);
    expect(line.repos.map((r) => [r.slug, r.refused, r.readAt])).toEqual([
      ["A", null, "2026-11-10T10:00:00.000Z"],
      [null, REFUSAL, "2026-11-10T10:00:00.000Z"],
    ]);
  });

  test("a tick that could identify no repository keeps every repository's needs, across repeated refusals", () => {
    const before = tickLine("2026-11-10T10:00:00.000Z", [
      { slug: "A", path: "/w/a", n: 0 },
      { slug: "B", path: "/w/b", n: 0 },
    ]);
    const first = withLastSlugs(
      mergeLine(
        before,
        refusedTick("2026-11-10T10:02:00.000Z", ["/w/a", "/w/b"]),
        LISTED,
        "fresh",
      ),
      before,
    );
    const second = withLastSlugs(
      mergeLine(
        first,
        refusedTick("2026-11-10T10:04:00.000Z", ["/w/a", "/w/b"]),
        LISTED,
        "fresh",
      ),
      first,
    );
    expect(second.runId).toBe("2026-11-10T10:04:00.000Z");
    expect(second.needs.map((x) => x.target)).toEqual(["A-N0", "B-N0"]);
    expect(refusedRepos(second)).toEqual([
      { repo: "A", refused: REFUSAL, readAt: "2026-11-10T10:00:00.000Z" },
      { repo: "B", refused: REFUSAL, readAt: "2026-11-10T10:00:00.000Z" },
    ]);
    // The next tick that reads a repository replaces the part the refusals kept.
    const read = mergeLine(
      second,
      tickLine("2026-11-10T10:06:00.000Z", [{ slug: "B", path: "/w/b", n: 3 }]),
      LISTED,
      "fresh",
    );
    expect(read.needs.map((x) => x.target)).toEqual(["A-N0", "B-N3"]);
    expect(refusedRepos(read).map((r) => r.repo)).toEqual(["A"]);
  });

  test("a repository no tick has identified has nothing kept, and its refusal names no reading", () => {
    const failed = refusedTick("2026-11-10T10:02:00.000Z", ["/w/a", "/w/b"]);
    const before = tickLine("2026-11-10T10:00:00.000Z", [
      { slug: "A", path: "/w/a", n: 0 },
    ]);
    const line = withLastSlugs(
      mergeLine(before, failed, LISTED, "fresh"),
      before,
    );
    expect(line.needs.map((x) => x.target)).toEqual(["A-N0"]);
    expect(refusedRepos(line)).toEqual([
      { repo: "A", refused: REFUSAL, readAt: "2026-11-10T10:00:00.000Z" },
      { repo: "/w/b", refused: REFUSAL, readAt: null },
    ]);
  });

  test("a repository the tick could not identify keeps the identity the line before held for its path", () => {
    const before = tickLine("2026-11-10T10:00:00.000Z", [
      { slug: "A", path: "/w/a", n: 0 },
      { slug: "B", path: "/w/b", n: 0 },
    ]);
    const failed = readBy(
      {
        ...tickLine("2026-11-10T10:02:00.000Z", []),
        repos: [{ ...repo("B", "/w/b"), slug: null }],
      },
      "2026-11-10T10:02:00.000Z",
      "2026-11-10T10:02:00.000Z",
    );
    const line = mergeLine(before, failed, LISTED, "fresh");
    expect([...identifiedSlugs(line, before, LISTED)].sort()).toEqual([
      "A",
      "B",
    ]);
    // Only the unidentified entry's old slug is added: a path the machine no longer lists adds none.
    expect([...identifiedSlugs(line, before, [{ path: "/w/a" }])]).toEqual([
      "A",
    ]);
  });

  test("an identity survives a second consecutive failure to identify the repository", () => {
    const before = tickLine("2026-11-10T10:00:00.000Z", [
      { slug: "A", path: "/w/a", n: 0 },
      { slug: "B", path: "/w/b", n: 0 },
    ]);
    const failedAt = (at: string) =>
      readBy(
        {
          ...tickLine(at, []),
          repos: [{ ...repo("B", "/w/b"), slug: null }],
        },
        at,
        at,
      );
    const first = withLastSlugs(
      mergeLine(before, failedAt("2026-11-10T10:02:00.000Z"), LISTED, "fresh"),
      before,
    );
    const second = withLastSlugs(
      mergeLine(first, failedAt("2026-11-10T10:04:00.000Z"), LISTED, "fresh"),
      first,
    );
    expect([...identifiedSlugs(second, first, LISTED)].sort()).toEqual([
      "A",
      "B",
    ]);
  });

  test("keeps the busy repository's part from the tick that last read it while the other stays current", () => {
    const at = (minute: number) =>
      `2026-11-10T10:${String(minute).padStart(2, "0")}:00.000Z`;
    let line = tickLine(at(0), [
      { slug: "A", path: "/w/a", n: 0 },
      { slug: "B", path: "/w/b", n: 0 },
    ]);
    // Repository B is busy on every one of the next three ticks.
    for (const n of [1, 2, 3])
      line = mergeLine(
        line,
        tickLine(at(n * 2), [{ slug: "A", path: "/w/a", n }]),
        LISTED,
        "fresh",
      );
    expect(line.runId).toBe(at(6));
    expect(line.needs.map((x) => x.target)).toEqual(["B-N0", "A-N3"]);
    expect(line.queue.map((x) => x.target)).toEqual(["B-Q0", "A-Q3"]);
    expect(line.sessions.map((x) => x.target)).toEqual(["B-S0", "A-S3"]);
    expect(line.repos.map((r) => [r.slug, r.runId, r.readAt])).toEqual([
      ["A", at(6), at(6)],
      ["B", at(0), at(0)],
    ]);
  });

  test("a tick that read a repository before another tick did does not replace that tick's newer part", () => {
    const before = tickLine("2026-11-10T10:05:00.000Z", [
      { slug: "A", path: "/w/a", n: 2 },
      { slug: "B", path: "/w/b", n: 2 },
    ]);
    const older = tickLine("2026-11-10T10:01:00.000Z", [
      { slug: "A", path: "/w/a", n: 1 },
      { slug: "B", path: "/w/b", n: 1 },
    ]);
    const line = mergeLine(before, older, LISTED, "kept");
    expect(line.needs.map((x) => x.target)).toEqual(["A-N2", "B-N2"]);
    expect(line.repos.map((r) => r.readAt)).toEqual([
      "2026-11-10T10:05:00.000Z",
      "2026-11-10T10:05:00.000Z",
    ]);
    expect(line.startedAt).toBe(before.startedAt);
  });

  test("keeps the machine's part from the line before for a wake-up, and still replaces the parts it read", () => {
    const before = tickLine("2026-11-10T09:00:00.000Z", [
      { slug: "A", path: "/w/a", n: 0 },
      { slug: "B", path: "/w/b", n: 0 },
    ]);
    const woken = mergeLine(
      before,
      tickLine("2026-11-10T09:01:00.000Z", [{ slug: "A", path: "/w/a", n: 1 }]),
      LISTED,
      "kept",
    );
    expect(woken.runId).toBe(before.runId);
    expect(woken.startedAt).toBe(before.startedAt);
    expect(woken.needs.map((x) => x.target)).toEqual(["B-N0", "A-N1"]);
    expect(woken.repos.map((r) => r.readAt)).toEqual([
      "2026-11-10T09:01:00.000Z",
      "2026-11-10T09:00:00.000Z",
    ]);
  });

  test("keeps host-wide needs from the line before for a wake-up, and replaces them on a tick that wrote the machine part", () => {
    const hostNeed = (target: string): LineNeed => ({
      ...need("host", target),
      cause: "tracker-unreachable",
    });
    const before = {
      ...tickLine("2026-11-10T09:00:00.000Z", [
        { slug: "A", path: "/w/a", n: 0 },
      ]),
    };
    before.needs = [...before.needs, hostNeed("old")];
    const fresh = tickLine("2026-11-10T09:01:00.000Z", [
      { slug: "A", path: "/w/a", n: 1 },
    ]);
    fresh.needs = [...fresh.needs, hostNeed("new")];
    const kept = mergeLine(before, fresh, LISTED, "kept");
    expect(kept.needs.map((x) => x.target)).toEqual(["old", "A-N1"]);
    const replaced = mergeLine(before, fresh, LISTED, "fresh");
    expect(replaced.needs.map((x) => x.target)).toContain("new");
    expect(replaced.needs.map((x) => x.target)).not.toContain("old");
  });

  test("keeps the machine's part but takes the duration history and its maximum from the tick", () => {
    const before = {
      ...tickLine("2026-11-10T09:00:00.000Z", [
        { slug: "A", path: "/w/a", n: 0 },
      ]),
      recentTicksMs: [60_000],
    };
    const fresh = {
      ...tickLine("2026-11-10T08:59:00.000Z", [
        { slug: "A", path: "/w/a", n: 1 },
      ]),
      recentTicksMs: [60_000, 360_000],
      longestTickMs: 360_000,
    };
    const line = mergeLine(before, fresh, LISTED, "kept");
    expect(line.runId).toBe(before.runId);
    expect(line.recentTicksMs).toEqual([60_000, 360_000]);
    expect(line.longestTickMs).toBe(360_000);
  });

  test("marks a kept entry from a line written before entries carried their tick with that line's tick", () => {
    const old = tickLine("2026-11-10T09:00:00.000Z", [
      { slug: "B", path: "/w/b", n: 0 },
    ]);
    const {
      readAt: _read,
      runId: _run,
      ...unmarked
    } = old.repos[0] as LineRepo;
    const merged = mergeLine(
      { ...old, repos: [unmarked] },
      tickLine("2026-11-10T09:02:00.000Z", [{ slug: "A", path: "/w/a", n: 1 }]),
      LISTED,
      "fresh",
    );
    expect(merged.repos.map((r) => [r.slug, r.readAt])).toEqual([
      ["A", "2026-11-10T09:02:00.000Z"],
      ["B", "2026-11-10T09:00:00.000Z"],
    ]);
  });

  test("drops a repository the machine file no longer lists, and keeps the host's load until a tick reads one", () => {
    const old = {
      ...tickLine("2026-11-10T09:00:00.000Z", [
        { slug: "A", path: "/w/a", n: 0 },
        { slug: "C", path: "/w/c", n: 0 },
      ]),
      load: {
        enforce: false,
        factor: 0.5,
        binds: null,
        gauges: [],
        reservations: [],
        holds: [],
      },
    };
    const merged = mergeLine(
      old,
      tickLine("2026-11-10T09:02:00.000Z", [{ slug: "B", path: "/w/b", n: 1 }]),
      LISTED,
      "fresh",
    );
    expect(merged.repos.map((r) => r.slug)).toEqual(["A", "B"]);
    expect(merged.needs.map((x) => x.target)).toEqual(["A-N0", "B-N1"]);
    expect(merged.load?.factor).toBe(0.5);
  });

  test("a repository identified but not opened keeps the part the tick that last read it found", () => {
    const before = tickLine("2026-11-10T10:00:00.000Z", [
      { slug: "A", path: "/w/a", n: 0 },
    ]);
    const merged = mergeLine(
      before,
      unobservedTick("2026-11-10T10:02:00.000Z", "A", "/w/a"),
      LISTED,
      "fresh",
    );
    expect(merged.needs.map((x) => x.target)).toEqual(["A-N0"]);
    expect(refusedRepos(merged)).toEqual([
      { repo: "A", refused: REFUSAL, readAt: "2026-11-10T10:00:00.000Z" },
    ]);
  });

  test("a repository no tick has read yet and could not open names no reading", () => {
    const merged = mergeLine(
      tickLine("2026-11-10T10:00:00.000Z", []),
      unobservedTick("2026-11-10T10:02:00.000Z", "A", "/w/a"),
      LISTED,
      "fresh",
    );
    expect(refusedRepos(merged)).toEqual([
      { repo: "A", refused: REFUSAL, readAt: null },
    ]);
  });

  test("a delayed older read does not clear a newer refusal that kept an earlier reading", () => {
    const read = tickLine("2026-11-10T10:00:00.000Z", [
      { slug: "A", path: "/w/a", n: 0 },
    ]);
    const refused = mergeLine(
      read,
      unobservedTick("2026-11-10T10:04:00.000Z", "A", "/w/a"),
      LISTED,
      "fresh",
    );
    const late = mergeLine(
      refused,
      tickLine("2026-11-10T10:02:00.000Z", [{ slug: "A", path: "/w/a", n: 1 }]),
      LISTED,
      "kept",
    );
    expect(late.needs.map((x) => x.target)).toEqual(["A-N0"]);
    expect(refusedRepos(late).map((r) => r.refused)).toEqual([REFUSAL]);
  });

  test("a delayed older refusal does not replace the newest refusal's reason", () => {
    const read = tickLine("2026-11-10T10:00:00.000Z", [
      { slug: "A", path: "/w/a", n: 0 },
    ]);
    const newest = mergeLine(
      read,
      unobservedTick("2026-11-10T10:04:00.000Z", "A", "/w/a", "newest"),
      LISTED,
      "fresh",
    );
    const late = mergeLine(
      newest,
      unobservedTick("2026-11-10T10:02:00.000Z", "A", "/w/a", "older"),
      LISTED,
      "kept",
    );
    expect(refusedRepos(late).map((r) => r.refused)).toEqual(["newest"]);
  });
  test("a wake-up for another repository leaves a never-read entry with no reading", () => {
    const first = mergeLine(
      tickLine("2026-11-10T10:00:00.000Z", []),
      unobservedTick("2026-11-10T10:02:00.000Z", "A", "/w/a"),
      LISTED,
      "fresh",
    );
    const woken = mergeLine(
      first,
      tickLine("2026-11-10T10:04:00.000Z", [{ slug: "B", path: "/w/b", n: 0 }]),
      LISTED,
      "kept",
    );
    expect(refusedRepos(woken)).toEqual([
      { repo: "A", refused: REFUSAL, readAt: null },
    ]);
  });

  test("a refusal keeps the retained Ready and work omission counts", () => {
    const read = tickLine("2026-11-10T10:00:00.000Z", [
      { slug: "A", path: "/w/a", n: 0 },
    ]);
    read.repos[0] = {
      ...read.repos[0],
      readyOmitted: 3,
      workOmitted: 4,
    } as LineRepo;
    const refused = unobservedTick("2026-11-10T10:02:00.000Z", "A", "/w/a");
    refused.repos[0] = { ...refused.repos[0], workOmitted: 9 } as LineRepo;
    const merged = mergeLine(read, refused, LISTED, "fresh");
    expect(merged.repos[0]).toMatchObject({ readyOmitted: 3, workOmitted: 4 });
    // The attempt's own count says nothing of a kept part that left none out.
    const whole = tickLine("2026-11-10T10:00:00.000Z", [
      { slug: "A", path: "/w/a", n: 0 },
    ]);
    expect(
      mergeLine(whole, refused, LISTED, "fresh").repos[0],
    ).not.toHaveProperty("workOmitted");
  });

  test("a refusal under a changed slug keeps the retained part across consecutive refusals", () => {
    const read = tickLine("2026-11-10T10:00:00.000Z", [
      { slug: "A", path: "/w/a", n: 0 },
    ]);
    const once = mergeLine(
      read,
      unobservedTick("2026-11-10T10:02:00.000Z", "B", "/w/a"),
      LISTED,
      "fresh",
    );
    const twice = mergeLine(
      once,
      unobservedTick("2026-11-10T10:04:00.000Z", "B", "/w/a"),
      LISTED,
      "fresh",
    );
    expect(twice.needs.map((x) => x.target)).toEqual(["A-N0"]);
    expect(refusedRepos(twice)[0]?.readAt).toBe("2026-11-10T10:00:00.000Z");
    // The readers name the retained part's identity, and park memory keeps it.
    expect(refusedRepos(twice)[0]?.repo).toBe("A");
    expect([...identifiedSlugs(once, read, LISTED)].sort()).toEqual(["A", "B"]);
  });
});
