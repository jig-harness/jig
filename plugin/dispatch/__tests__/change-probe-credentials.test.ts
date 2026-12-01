/**
 * The change probe on a host that serves several forge credentials: it
 * makes one run for each quota owner the client spends for the repositories
 * it reads, each naming one of its repositories so the client picks that
 * account, and one run as the signed-in account for the repositories whose
 * owner is not established; it reports each credential's run and the
 * repositories its account cannot see, and keeps each owner's cost. A run
 * refused for a rate limit skips that credential only: its repositories
 * are neither woken nor forgotten, and its next run reads from its own last
 * read. A repository whose owner lookup failed is read as the signed-in
 * account, and the report says why.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok, type Outcome } from "../../shared/outcome.ts";
import {
  failedBy,
  type OutboundFailure,
} from "../../shared/outbound/failure.ts";
import { callerForChild } from "../../shared/outbound/ledger.ts";
import { PROBE_CALLER } from "../../shared/outbound/probe-share.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import {
  type ProbeForge,
  type ProbeRead,
  probe,
  readProbeState,
} from "../lib/change-probe.ts";
import {
  type ProbeCredential,
  probeGroups,
  SIGNED_IN,
  SIGNED_IN_ACCOUNT,
} from "../lib/change-probe-credentials.ts";
import {
  type MachineConfig,
  readMachineConfig,
} from "../lib/machine-config.ts";
import { probeMain } from "../probe-command.ts";

const T0 = parseMs("2026-11-07T10:00:00.000Z");
const ALICE = "GitHub account alice";
const BOB = "GitHub account bob";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/** A machine file dispatching one checkout of each of `slugs`, at `/repo/<name>`. */
function machine(dir: string, slugs: readonly string[]): MachineConfig {
  const file = join(dir, "dispatch.yaml");
  writeFileSync(
    file,
    JSON.stringify({
      // Jira's probe reads the operator's tracker state, which a test must not.
      change_probe: { jira: false },
      repositories: slugs.map((slug) => ({
        path: `/repo/${slug.split("/")[1]}`,
        stages: ["rearm"],
      })),
    }),
  );
  const read = readMachineConfig(file);
  if (!read.ok || read.value === null) throw new Error("no machine file");
  return read.value;
}

interface FakePr {
  slug: string;
  number: number;
  updatedAt: number;
  checks: string;
}

/**
 * A forge whose repositories each belong to one credential (`owners`), each
 * credential's run costing its own points and seeing only its own
 * repositories; a credential in `limited` is refused for a rate limit.
 */
function world(
  slugs: readonly string[],
  owners: Record<string, ProbeCredential | null>,
  costs: Record<string, number>,
) {
  const dir = mkdtempSync(join(tmpdir(), "change-probe-credentials-"));
  dirs.push(dir);
  const clock = { at: T0, now: () => clock.at };
  const state = {
    prs: [] as FakePr[],
    limited: {} as Record<string, OutboundFailure>,
    /** Repositories of a credential that its account cannot see. */
    blind: new Set<string>(),
    searches: [] as { slugs: string[]; scope: string | null; since: string }[],
    callers: [] as string[],
  };
  /** Whose run a scope is: the scoped credential of that repository, else the signed-in account's. */
  const whose = (scope: string | null) =>
    scope === null ? SIGNED_IN : (owners[scope]?.owner ?? SIGNED_IN);
  const forge: ProbeForge = {
    slug: async (path) =>
      ok(slugs.find((s) => path === `/repo/${s.split("/")[1]}`) as string),
    credential: async (slug) => {
      state.callers.push(callerForChild());
      return owners[slug] ?? null;
    },
    search: async (
      searched,
      since,
      _pickups,
      scope = null,
    ): Promise<Outcome<ProbeRead, "unreadable">> => {
      state.searches.push({ slugs: [...searched], scope, since });
      state.callers.push(callerForChild());
      const owner = whose(scope);
      const limited = state.limited[owner];
      if (limited !== undefined)
        return failedBy("unreadable", limited, limited.reason);
      const seen = searched.filter(
        (slug) =>
          (owners[slug]?.owner ?? SIGNED_IN) === owner &&
          !state.blind.has(slug),
      );
      const visible = state.prs.filter((pr) => seen.includes(pr.slug));
      return ok({
        changed: visible
          .filter((pr) => pr.updatedAt >= parseMs(since))
          .map((pr) => ({
            slug: pr.slug,
            number: pr.number,
            updatedAt: isoFromMs(pr.updatedAt),
          })),
        open: visible.map((pr) => ({
          slug: pr.slug,
          number: pr.number,
          head: "a".repeat(40),
          checks: pr.checks,
          detail: "-",
        })),
        unseen: searched.filter((slug) => !seen.includes(slug)),
        calls: 1,
        cost: costs[owner] ?? 1,
        remaining: 5000 - (costs[owner] ?? 1),
      });
    },
  };
  const wakes: string[] = [];
  const config = machine(dir, slugs);
  const deps = {
    clock,
    forge,
    dir: join(dir, "state"),
    wake: async (path: string) => {
      wakes.push(path);
      return ok("woken");
    },
  };
  const run = (apply = true) => probe(config, apply, deps);
  return { state, clock, wakes, run, config, deps };
}

const alice: ProbeCredential = {
  owner: "owner-alice",
  account: ALICE,
  scoped: true,
};
const bob: ProbeCredential = { owner: "owner-bob", account: BOB, scoped: true };

const refusal = (until: number): OutboundFailure => ({
  code: "rate-limited",
  reason: "the change probes' share of GitHub's GraphQL points is spent",
  until,
  quota: { system: "GitHub", share: true },
});

describe("the change probe with several forge credentials", () => {
  it("reads each credential's repositories in its own run, reports each, and keeps each owner's cost", async () => {
    // acme/hidden is bob's, but bob's account cannot see it.
    const w = world(
      ["acme/a", "acme/b", "acme/hidden"],
      { "acme/a": alice, "acme/b": bob, "acme/hidden": bob },
      { "owner-alice": 3, "owner-bob": 5 },
    );
    w.state.prs = [
      { slug: "acme/a", number: 1, updatedAt: T0 - 30_000, checks: "SUCCESS" },
      { slug: "acme/b", number: 2, updatedAt: T0 - 30_000, checks: "SUCCESS" },
    ];
    w.state.blind.add("acme/hidden");
    const first = await w.run();
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    // A first probe reads the last minute, for each credential.
    expect(w.state.searches).toEqual([
      { slugs: ["acme/a"], scope: "acme/a", since: "2026-11-07T09:59:00Z" },
      {
        slugs: ["acme/b", "acme/hidden"],
        scope: "acme/b",
        since: "2026-11-07T09:59:00Z",
      },
    ]);
    expect(new Set(w.state.callers)).toEqual(new Set([PROBE_CALLER]));
    expect(first.value.credentials).toEqual([
      {
        account: ALICE,
        owner: "owner-alice",
        probed: ["acme/a"],
        since: "2026-11-07T09:59:00Z",
        unseen: [],
        calls: 1,
        cost: 3,
        remaining: 4997,
      },
      {
        account: BOB,
        owner: "owner-bob",
        probed: ["acme/b", "acme/hidden"],
        since: "2026-11-07T09:59:00Z",
        unseen: ["acme/hidden"],
        calls: 1,
        cost: 5,
        remaining: 4995,
      },
    ]);
    expect([
      first.value.calls,
      first.value.cost,
      first.value.remaining,
      first.value.unseen,
    ]).toEqual([2, 8, 4995, ["acme/hidden"]]);
    expect(w.wakes.sort()).toEqual(["/repo/a", "/repo/b"]);
    const kept = readProbeState(w.deps.dir);
    expect(kept.ok && kept.value?.spends).toEqual({
      "owner-alice": { points: 3, requests: 0, account: ALICE },
      "owner-bob": { points: 5, requests: 0, account: BOB },
    });
    // The reader of an earlier release reads one cost: the largest, the one that binds.
    expect(kept.ok && kept.value?.spend).toEqual({ points: 5, requests: 0 });

    const printed: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: string) => {
      printed.push(line);
    });
    try {
      w.clock.at = T0 + 60_000;
      expect(
        await probeMain({ apply: false, json: false }, w.config, w.deps),
      ).toBe(0);
    } finally {
      log.mockRestore();
    }
    const lines = printed.join("\n").split("\n");
    expect(lines).toContain(
      `  ${ALICE}: 1 repository, 1 call(s) costing 3 point(s), 4997 left`,
    );
    expect(lines).toContain(
      `  ${BOB}: 2 repositories, 1 call(s) costing 5 point(s), 4995 left`,
    );
    expect(lines).toContain(
      `  acme/hidden: not visible to ${BOB}, so its changes wait for the sweep`,
    );
  });

  it("skips only the credential whose run is refused for a rate limit, keeping what it saw of its repositories", async () => {
    const w = world(
      ["acme/a", "acme/b"],
      { "acme/a": alice, "acme/b": bob },
      { "owner-alice": 3, "owner-bob": 5 },
    );
    w.state.prs = [
      {
        slug: "acme/a",
        number: 1,
        updatedAt: T0 - 3_600_000,
        checks: "SUCCESS",
      },
      {
        slug: "acme/b",
        number: 2,
        updatedAt: T0 - 3_600_000,
        checks: "PENDING",
      },
    ];
    await w.run();
    const before = readProbeState(w.deps.dir);
    expect(before.ok && before.value?.checks["acme/b#2"]).toBe(
      `${"a".repeat(40)} PENDING -`,
    );
    // Both repositories change; bob's probe share is spent.
    w.clock.at = T0 + 60_000;
    (w.state.prs[0] as FakePr).updatedAt = T0 + 30_000;
    (w.state.prs[1] as FakePr).checks = "FAILURE";
    const until = parseMs("2026-11-07T11:00:00.000Z");
    w.state.limited["owner-bob"] = refusal(until);
    const skipped = await w.run();
    expect(skipped.ok && skipped.value.status).toBe("probed");
    if (!skipped.ok) return;
    expect(skipped.value.changes.map((c) => c.slug)).toEqual(["acme/a"]);
    expect(w.wakes).toEqual(["/repo/a"]);
    expect(skipped.value.credentials?.[1]).toEqual({
      account: BOB,
      owner: "owner-bob",
      probed: ["acme/b"],
      since: "2026-11-07T09:50:00Z",
      unseen: [],
      calls: 0,
      cost: 0,
      remaining: null,
      refused: {
        reason: "the change probes' share of GitHub's GraphQL points is spent",
        until: "2026-11-07T11:00:00.000Z",
      },
    });
    const kept = readProbeState(w.deps.dir);
    if (!kept.ok || kept.value === null || !before.ok || before.value === null)
      throw new Error("no kept state");
    // Bob's repository keeps what the last probe saw of it, and his last cost.
    expect(kept.value.checks["acme/b#2"]).toBe(before.value.checks["acme/b#2"]);
    expect(kept.value.updated["acme/b#2"]).toBe(
      before.value.updated["acme/b#2"],
    );
    expect(kept.value.spends?.["owner-bob"]).toEqual({
      points: 5,
      requests: 0,
      account: BOB,
    });
    // Once bob's share has room, the next probe finds what changed there.
    delete w.state.limited["owner-bob"];
    w.clock.at = T0 + 120_000;
    const next = await w.run();
    expect(next.ok && next.value.changes.map((c) => c.slug)).toEqual([
      "acme/b",
    ]);
    expect(w.wakes).toEqual(["/repo/a", "/repo/b"]);
  });

  it("is refused, waking and keeping nothing, only when every credential's run is", async () => {
    const w = world(
      ["acme/a", "acme/b"],
      { "acme/a": alice, "acme/b": bob },
      {},
    );
    await w.run();
    const before = readProbeState(w.deps.dir);
    w.clock.at = T0 + 60_000;
    w.state.limited["owner-alice"] = refusal(T0 + 1_800_000);
    w.state.limited["owner-bob"] = refusal(T0 + 3_600_000);
    const refused = await w.run();
    expect(refused.ok && refused.value.status).toBe("refused");
    expect(refused.ok && refused.value.refused?.until).toBe(
      "2026-11-07T10:30:00.000Z",
    );
    expect(
      refused.ok && refused.value.credentials?.map((c) => c.refused?.until),
    ).toEqual(["2026-11-07T10:30:00.000Z", "2026-11-07T11:00:00.000Z"]);
    expect(readProbeState(w.deps.dir)).toEqual(before);
  });
});

describe("each credential's window and costs", () => {
  it("reads a credential skipped for longer than the overlap from its own last read, so an update in the gap wakes", async () => {
    const w = world(
      ["acme/a", "acme/b"],
      { "acme/a": alice, "acme/b": bob },
      { "owner-alice": 3, "owner-bob": 5 },
    );
    w.state.prs = [
      {
        slug: "acme/a",
        number: 1,
        updatedAt: T0 - 3_600_000,
        checks: "SUCCESS",
      },
      {
        slug: "acme/b",
        number: 2,
        updatedAt: T0 - 3_600_000,
        checks: "SUCCESS",
      },
    ];
    await w.run();
    // Bob's share is spent for fifteen minutes; his pull request is updated two minutes in.
    w.state.limited["owner-bob"] = refusal(T0 + 3_600_000);
    (w.state.prs[1] as FakePr).updatedAt = T0 + 120_000;
    w.clock.at = T0 + 15 * 60_000;
    const skipped = await w.run();
    expect(skipped.ok && skipped.value.status).toBe("probed");
    const kept = readProbeState(w.deps.dir);
    expect(kept.ok && kept.value?.probedBy).toEqual({
      "owner-alice": T0 + 15 * 60_000,
      "owner-bob": T0,
    });
    expect(kept.ok && kept.value?.probedAt).toBe(T0 + 15 * 60_000);
    delete w.state.limited["owner-bob"];
    w.clock.at = T0 + 20 * 60_000;
    w.state.searches = [];
    const next = await w.run();
    // Alice reads from her last read, bob from his, each the overlap before it.
    expect(w.state.searches.map((s) => [s.scope, s.since])).toEqual([
      ["acme/a", "2026-11-07T10:05:00Z"],
      ["acme/b", "2026-11-07T09:50:00Z"],
    ]);
    expect(next.ok && next.value.since).toBe("2026-11-07T09:50:00Z");
    expect(next.ok && next.value.changes.map((c) => c.what)).toEqual([
      [`#2 updated ${isoFromMs(T0 + 120_000)}`],
    ]);
    expect(w.wakes).toEqual(["/repo/b"]);
  });

  it("reads every credential from the last probe in a state that keeps no time per owner", async () => {
    const w = world(["acme/a"], { "acme/a": alice }, {});
    await w.run();
    const kept = readProbeState(w.deps.dir);
    if (!kept.ok || kept.value === null) throw new Error("no kept state");
    const { probedBy: _each, spends: _costs, ...older } = kept.value;
    writeFileSync(join(w.deps.dir, "state.json"), JSON.stringify(older));
    w.clock.at = T0 + 60_000;
    w.state.searches = [];
    await w.run();
    expect(w.state.searches.map((s) => s.since)).toEqual([
      "2026-11-07T09:50:00Z",
    ]);
  });

  it("reads a credential the kept state holds no time for from the last probe, not the last minute", async () => {
    const owners: Record<string, ProbeCredential | null> = {
      "acme/a": alice,
      "acme/b": alice,
    };
    const w = world(["acme/a", "acme/b"], owners, {});
    await w.run();
    // acme/b's account changes: its new owner has no read time of its own.
    owners["acme/b"] = bob;
    w.clock.at = T0 + 5 * 60_000;
    w.state.searches = [];
    await w.run();
    expect(
      w.state.searches.map(({ scope, since }) => ({ scope, since })),
    ).toEqual([
      { scope: "acme/a", since: "2026-11-07T09:50:00Z" },
      { scope: "acme/b", since: "2026-11-07T09:50:00Z" },
    ]);
  });

  it("keeps a repository's last visible read while owner discovery falls back", async () => {
    const owners: Record<string, ProbeCredential | null> = { "acme/a": alice };
    const w = world(["acme/a"], owners, {});
    await w.run();
    owners["acme/a"] = {
      owner: "unverified",
      account: "the shared record",
      scoped: false,
      lookupFailed: "the identity lookup timed out",
    };
    w.state.blind.add("acme/a");
    w.clock.at = T0 + 15 * 60_000;
    await w.run();
    owners["acme/a"] = alice;
    w.state.blind.delete("acme/a");
    w.clock.at = T0 + 20 * 60_000;
    w.state.searches = [];
    await w.run();
    expect(w.state.searches).toEqual([
      { slugs: ["acme/a"], scope: "acme/a", since: "2026-11-07T09:50:00Z" },
    ]);
  });

  it("keeps an unseen repository's baseline without holding back its credential's visible repositories", async () => {
    const w = world(
      ["acme/a", "acme/hidden"],
      { "acme/a": bob, "acme/hidden": bob },
      { "owner-bob": 5 },
    );
    w.state.prs = [
      { slug: "acme/a", number: 1, updatedAt: T0 - 30_000, checks: "SUCCESS" },
      {
        slug: "acme/hidden",
        number: 2,
        updatedAt: T0 - 30_000,
        checks: "SUCCESS",
      },
    ];
    await w.run();
    w.state.blind.add("acme/hidden");
    w.clock.at = T0 + 60_000;
    await w.run();
    const whileHidden = readProbeState(w.deps.dir);
    expect(whileHidden.ok && whileHidden.value?.checks["acme/hidden#2"]).toBe(
      `${"a".repeat(40)} SUCCESS -`,
    );

    w.clock.at = T0 + 120_000;
    w.state.searches = [];
    await w.run();
    expect(w.state.searches).toEqual([
      {
        slugs: ["acme/a", "acme/hidden"],
        scope: "acme/a",
        since: "2026-11-07T09:51:00Z",
      },
    ]);

    w.state.blind.delete("acme/hidden");
    w.clock.at = T0 + 180_000;
    const visibleAgain = await w.run();
    expect(visibleAgain.ok && visibleAgain.value.changes).toEqual([]);
  });

  it("counts the estimate for a refused credential with no earlier cost, so the floor counts its allowance", async () => {
    const w = world(
      ["acme/a", "acme/b"],
      { "acme/a": alice, "acme/b": bob },
      { "owner-alice": 3 },
    );
    w.state.limited["owner-bob"] = refusal(T0 + 3_600_000);
    await w.run();
    const kept = readProbeState(w.deps.dir);
    expect(kept.ok && kept.value?.spends).toEqual({
      "owner-alice": { points: 3, requests: 0, account: ALICE },
      "owner-bob": { points: 2, requests: 0, account: BOB },
    });
    // Never read, bob keeps no time of his own.
    expect(kept.ok && kept.value?.probedBy).toEqual({ "owner-alice": T0 });
  });

  it("reads a repository whose owner lookup failed as the signed-in account, and says why", async () => {
    const reason = "the GitHub identity lookup exceeded its deadline";
    // acme/c's owner is the shared unverified record, which the signed-in account's run cannot see it as.
    const w = world(
      ["acme/a", "acme/c", "acme/d"],
      {
        "acme/a": alice,
        "acme/c": {
          owner: "unverified",
          account: "the shared record",
          scoped: false,
          lookupFailed: reason,
        },
        "acme/d": {
          owner: SIGNED_IN,
          account: SIGNED_IN_ACCOUNT,
          scoped: false,
          lookupFailed: reason,
        },
      },
      {},
    );
    const printed: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: string) => {
      printed.push(line);
    });
    try {
      expect(
        await probeMain({ apply: false, json: false }, w.config, w.deps),
      ).toBe(0);
      expect(
        await probeMain({ apply: false, json: true }, w.config, w.deps),
      ).toBe(0);
    } finally {
      log.mockRestore();
    }
    expect(w.state.searches.slice(0, 2).map((s) => [s.slugs, s.scope])).toEqual(
      [
        [["acme/a"], "acme/a"],
        [["acme/c", "acme/d"], null],
      ],
    );
    const lines = (printed[0] ?? "").split("\n");
    expect(lines).toContain(
      `  acme/c: its account's owner lookup failed (${reason}), so it was read as the signed-in account, which cannot see it; its changes wait for the sweep`,
    );
    expect(lines).toContain(
      `  acme/d: its account's owner lookup failed (${reason}), so it was read as the signed-in account`,
    );
    expect(JSON.parse(printed[1] ?? "{}").credentials[1].lookupFailed).toEqual([
      { slug: "acme/c", reason },
      { slug: "acme/d", reason },
    ]);
  });
});

describe("the credentials the probe reads with", () => {
  const forge = (owners: Record<string, ProbeCredential | null>) =>
    ({
      slug: async () => ok(""),
      credential: async (slug: string) => owners[slug] ?? null,
      search: async () => ok({} as ProbeRead),
    }) satisfies ProbeForge;

  it("groups the repositories by established owner, and reads the rest as the signed-in account with no scope", async () => {
    const unverified: ProbeCredential = {
      owner: "unverified",
      account: "the shared record",
      scoped: false,
    };
    const groups = await probeGroups(
      ["acme/a", "acme/b", "acme/c", "acme/d", "acme/e"],
      forge({
        "acme/a": alice,
        "acme/b": bob,
        "acme/c": alice,
        "acme/d": unverified,
        "acme/e": null,
      }),
    );
    expect(groups).toEqual([
      {
        owner: "owner-alice",
        account: ALICE,
        scope: "acme/a",
        slugs: ["acme/a", "acme/c"],
        lookupFailed: [],
      },
      {
        owner: "owner-bob",
        account: BOB,
        scope: "acme/b",
        slugs: ["acme/b"],
        lookupFailed: [],
      },
      {
        owner: SIGNED_IN,
        account: SIGNED_IN_ACCOUNT,
        scope: null,
        slugs: ["acme/d", "acme/e"],
        lookupFailed: [],
      },
    ]);
  });

  it("makes one run with no scope for a forge that cannot tell the accounts apart, or a token's one owner", async () => {
    const token: ProbeCredential = {
      owner: "owner-token",
      account: "GitHub account bot",
      scoped: false,
    };
    expect(
      await probeGroups(["acme/a", "acme/b"], {
        slug: async () => ok(""),
        search: async () => ok({} as ProbeRead),
      }),
    ).toEqual([
      {
        owner: SIGNED_IN,
        account: SIGNED_IN_ACCOUNT,
        scope: null,
        slugs: ["acme/a", "acme/b"],
        lookupFailed: [],
      },
    ]);
    expect(
      await probeGroups(
        ["acme/a", "acme/b"],
        forge({ "acme/a": token, "acme/b": token }),
      ),
    ).toEqual([
      {
        owner: "owner-token",
        account: SIGNED_IN_ACCOUNT,
        scope: null,
        slugs: ["acme/a", "acme/b"],
        lookupFailed: [],
      },
    ]);
  });
});
