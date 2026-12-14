/**
 * dispatch: what one tick reads once. Each pull request's comments are
 * listed at most once per tick and shared between its ledger and its launch
 * claims; the host's login, budget and Orca listings are read once whatever
 * the number of repositories; a merge whose `updatedAt` has not moved keeps
 * the markers the tick before read, and a new marker on it, which moves its
 * `updatedAt`, is seen at the next tick; a write the tick makes on a merge
 * drops what was kept of it. Each tick runs in a child with its own home
 * (fixtures.ts).
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import { claimBody } from "../../shared/records/forge-claims.ts";
import {
  LAUNCH_CLAIM,
  launchClaim,
} from "../../shared/records/launch-claims.ts";
import { forgeComment } from "../../skills/drive-pr/__tests__/ledger-forge-fixtures.ts";
import { manualMarker } from "../lib/followup-marker.ts";
import { REARM_REQUEST } from "../lib/rearm-binding.ts";
import { recordExit } from "../lib/launches.ts";
import { closeStateDb, existingStateDb, stateDb } from "../lib/state.ts";
import {
  keptClaims,
  keptMarkers,
  MERGE_REREAD_MS,
  type MergeRead,
  readMergeReads,
} from "../lib/merge-reads.ts";
import { repositoryAuthorTrust } from "../../shared/trusted-authors.ts";
import { tickComments, type Listing } from "../lib/tick-comments.ts";
import { tickReads } from "../lib/tick-reads.ts";
import type { TickReceipt } from "../receipts.ts";
import {
  ledgerComment,
  mergedPr,
  openPr,
  SLUG,
  stoppedLedger,
  type World,
  world,
} from "./fixtures.ts";
import {
  account,
  dispatchState,
  earlierRecord,
  machineFile,
} from "./launch-fixtures.ts";
import { applyTick, orcaCalls } from "./pickup-fixtures.ts";

/** The follow-up stage's start and the merge times, inside the 7-day look-back so later ticks still see the merges. */
const STAGE_START = isoFromMs(currentMs() - 48 * 60 * 60 * 1000);
const MERGED_AT = isoFromMs(currentMs() - 12 * 60 * 60 * 1000);
const MERGED_AT_1H = isoFromMs(currentMs() - 11 * 60 * 60 * 1000);
const MERGED_AT_2H = isoFromMs(currentMs() - 10 * 60 * 60 * 1000);

const CONFIG = `issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
dispatch:
  followup_command: /followup
`;

/** Who posts the markers this suite seeds: on PR #9, from one host. */
const POST = { pr: 9, writer: { host: "sha256:0123456789abcdef" } };

let current: World | null = null;
afterEach(() => {
  // A follow-up pass the tick started ends.
  if (current !== null) writeFileSync(join(current.dir, "claude-exit"), "");
  current?.close();
  current = null;
});

function fixture(): World {
  const w = world();
  current = w;
  w.setConfig(CONFIG);
  return w;
}

/** A report-only tick over `repos` (the world's repository when none), exiting `exit`. */
async function report(
  w: World,
  repos: string[] = [],
  exit = 0,
): Promise<TickReceipt> {
  const r = await w.dispatch([
    ...repos.flatMap((p) => ["--repo", p]),
    "--followup-since",
    STAGE_START,
    "--json",
  ]);
  expectSpawnExit(r, exit);
  return JSON.parse(r.stdout) as TickReceipt;
}

/** Every `gh` call the fake answered so far, one line each. */
function ghCalls(w: World): string[] {
  const path = join(w.dir, "gh-calls.log");
  return existsSync(path)
    ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean)
    : [];
}

/** Forget the `gh` calls so far, so the next tick's are counted alone. */
function resetCalls(w: World): void {
  rmSync(join(w.dir, "gh-calls.log"), { force: true });
  rmSync(join(w.dir, "orca-calls.log"), { force: true });
}

/** The comment listings of pull request `pr` among the calls. */
const listings = (w: World, pr: number) =>
  ghCalls(w).filter((c) => c.includes(`/issues/${pr}/comments?per_page=100`))
    .length;

const commentBatches = (w: World) =>
  ghCalls(w).filter((c) => c.includes("query DispatchComments"));

/** PR #9 merged, its `updatedAt` as given, carrying a person's follow-up marked done. */
function settledMerge(w: World, updatedAt: string): void {
  w.setPrs("merged", [
    { ...mergedPr(9, "feature/9-done", MERGED_AT), updatedAt },
  ]);
  w.setComments(9, [forgeComment(901, manualMarker(true, POST))]);
}

describe("one tick lists each pull request's comments once", () => {
  it("shares one listing between a drive's ledger and its launch claims", async () => {
    const w = fixture();
    w.setPrs("open", [openPr(7, "feature/7-parked")]);
    w.setComments(7, [ledgerComment(701, stoppedLedger(7, 16))]);
    const receipt = await report(w);
    expect(receipt.repos[0]?.actions).toEqual([
      expect.objectContaining({ stage: "rearm", target: "PR #7" }),
    ]);
    // The repository's query read them; no listing of its own was made.
    expect(listings(w, 7)).toBe(0);
    expect(
      ghCalls(w).filter((c) => c.includes("query DispatchRepository")),
    ).toHaveLength(1);
    // The claims were still read, from those comments.
    expect(receipt.repos[0]?.shared?.ops).toContainEqual({
      op: "list",
      target: "PR #7",
      ok: true,
    });
  });

  it("reads the login, the budget and Orca's listings once for every repository", async () => {
    const w = fixture();
    const second = join(w.root, "second");
    mkdirSync(second, { recursive: true });
    const receipt = await report(w, [w.repo, second]);
    expect(receipt.repos).toHaveLength(2);
    const calls = ghCalls(w);
    expect(calls.filter((c) => c === "api user --jq .login")).toHaveLength(1);
    expect(calls.filter((c) => c === "api rate_limit")).toHaveLength(1);
    expect(orcaCalls(w, "repo", "list")).toHaveLength(1);
    expect(orcaCalls(w, "worktree", "ps")).toHaveLength(1);
    // Each repository's report still carries the budget and its runtime read.
    for (const repo of receipt.repos) {
      expect(repo.shared?.budget).toMatchObject({ limit: 5000 });
      expect(repo.records).toContainEqual(
        expect.objectContaining({ record: "runtime", ok: true }),
      );
    }
  });

  it("keeps the host login across ticks until the credential changes", async () => {
    const w = fixture();
    const args = ["--json"];
    expectSpawnExit(await w.dispatch(args), 0);
    expectSpawnExit(await w.dispatch(args), 0);
    const loginReads = () =>
      ghCalls(w).filter((call) => call === "api user --jq .login");
    expect(loginReads()).toHaveLength(1);
    expectSpawnExit(
      await w.dispatch(args, undefined, { GH_TOKEN: "another-test-token" }),
      0,
    );
    expect(loginReads()).toHaveLength(2);
  });

  it("rechecks a wrapper's effective credential when its origin route changes", async () => {
    const w = fixture();
    const gitConfig = (key: string, value: string) =>
      expectSpawnExit(
        Bun.spawnSync(["git", "config", key, value], {
          cwd: w.repo,
          env: w.env,
          stderr: "pipe",
        }),
        0,
      );
    gitConfig("remote.upstream.gh-resolved", "same/default");
    const bin = join(w.root, "routed-bin");
    mkdirSync(bin);
    writeFakeProgram(
      join(bin, "gh"),
      String.raw`#!/usr/bin/env bun
const args = process.argv.slice(2);
const origin = Bun.spawnSync(["git", "config", "--get", "remote.origin.url"]).stdout.toString();
const route = origin.includes("other") ? "second" : "first";
if (args.join(" ") === "auth token --no-refresh") {
  if (process.env.ROUTED_AUTH_UNKNOWN) process.exit(1);
  console.log("fixture-token-" + route);
} else if (args[0] === "api" && args[1] === "user") {
  require("node:fs").appendFileSync(process.env.DISPATCH_FAKE_DIR + "/gh-calls.log", route + "\n");
  console.log(route);
} else {
  process.exit(1);
}
`,
    );
    const entry = join(w.root, "read-tick-login.ts");
    writeFileSync(
      entry,
      `import { tickForgeLogin } from ${JSON.stringify(join(import.meta.dir, "../lib/tick-forge-login.ts"))};
console.log(await tickForgeLogin());`,
    );
    const env = {
      PATH: `${bin}${delimiter}${w.env.PATH ?? ""}`,
      GH_TOKEN: "",
      GITHUB_TOKEN: "",
    };
    const read = async (login: string, extra = {}) => {
      const result = await w.dispatch([], entry, { ...env, ...extra });
      expectSpawnExit(result, 0);
      expect(result.stdout.trim()).toBe(login);
    };
    gitConfig("remote.origin.url", "https://github.com/origin/repo.git");
    await read("first");
    await read("first");
    expect(ghCalls(w)).toEqual(["first"]);
    gitConfig("remote.origin.url", "https://github.com/other/repo.git");
    await read("second");
    await read("second");
    await read("second", { ROUTED_AUTH_UNKNOWN: "1" });
    expect(ghCalls(w)).toEqual(["first", "second", "second"]);
  });

  it("keeps a stored login's identity when the run names no repository", async () => {
    const w = fixture();
    const bin = join(w.root, "stored-bin");
    mkdirSync(bin);
    writeFakeProgram(
      join(bin, "gh"),
      String.raw`#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args.join(" ") === "auth token --no-refresh") console.log("fixture-stored-token");
else if (args[0] === "api" && args[1] === "user") {
  require("node:fs").appendFileSync(process.env.DISPATCH_FAKE_DIR + "/gh-calls.log", "read\n");
  console.log("stored");
} else process.exit(1);
`,
    );
    const outside = join(w.root, "no-repository");
    mkdirSync(outside);
    const entry = join(w.root, "read-stored-login.ts");
    writeFileSync(
      entry,
      `import { tickForgeLogin } from ${JSON.stringify(join(import.meta.dir, "../lib/tick-forge-login.ts"))};
import { pickupReads, TICK_FORGE_LOGIN_KEY } from ${JSON.stringify(join(import.meta.dir, "../lib/pickup-reads.ts"))};
process.chdir(${JSON.stringify(outside)});
if (process.env.AGE_KEPT_LOGIN) {
  const kept = pickupReads.get<{ readAtMs: number }>(TICK_FORGE_LOGIN_KEY)!;
  pickupReads.set(TICK_FORGE_LOGIN_KEY, { ...kept, readAtMs: kept.readAtMs - 3_600_000 });
}
console.log(await tickForgeLogin());`,
    );
    const env = {
      PATH: `${bin}${delimiter}${w.env.PATH ?? ""}`,
      GH_TOKEN: "",
      GITHUB_TOKEN: "",
      GH_REPO: "",
    };
    const tick = async (extra = {}) => {
      const result = await w.dispatch([], entry, { ...env, ...extra });
      expectSpawnExit(result, 0);
      expect(result.stdout.trim()).toBe("stored");
    };
    await tick();
    await tick();
    expect(ghCalls(w)).toEqual(["read"]);
    // An hour on, the same credential is asked again: the account may be renamed.
    await tick({ AGE_KEPT_LOGIN: "1" });
    expect(ghCalls(w)).toEqual(["read", "read"]);
  });

  it("fails each repository's runtime record alike when Orca's host-wide listing fails", async () => {
    const w = fixture();
    const second = join(w.root, "second");
    mkdirSync(second, { recursive: true });
    rmSync(join(w.dir, "orca-repos.json"));
    // A record that does not read makes the tick's exit 1.
    const receipt = await report(w, [w.repo, second], 1);
    const runtime = receipt.repos.map((r) =>
      r.records.find((x) => x.record === "runtime"),
    );
    expect(runtime).toEqual([
      expect.objectContaining({ ok: false }),
      expect.objectContaining({ ok: false }),
    ]);
    expect(runtime[0]?.detail).toBe(runtime[1]?.detail);
    expect(orcaCalls(w, "repo", "list")).toHaveLength(1);
  });
});

describe("a merge whose updatedAt has not moved", () => {
  it("rechecks a trusted marker, and a new marker on it is seen at the next tick", async () => {
    const w = fixture();
    settledMerge(w, MERGED_AT_1H);
    const first = await report(w);
    expect(first.repos[0]?.quiet).toContainEqual(
      expect.objectContaining({ target: "PR #9", class: "followup-done" }),
    );
    expect(listings(w, 9)).toBe(1);

    resetCalls(w);
    const second = await report(w);
    expect(listings(w, 9)).toBe(1);
    expect(second.repos[0]?.quiet).toEqual(first.repos[0]?.quiet);
    expect(second.repos[0]?.records).toContainEqual(
      expect.objectContaining({
        record: "forge",
        detail: expect.stringContaining("(0 unchanged since a tick read"),
      }),
    );

    // A second run's marker: the comment moves the pull request's updatedAt.
    resetCalls(w);
    w.setComments(9, [
      forgeComment(901, manualMarker(true, POST)),
      forgeComment(902, manualMarker(false, POST)),
    ]);
    w.setPrs("merged", [
      {
        ...mergedPr(9, "feature/9-done", MERGED_AT),
        updatedAt: MERGED_AT_2H,
      },
    ]);
    const third = await report(w);
    expect(listings(w, 9)).toBe(1);
    expect(third.repos[0]?.unplaced).toContainEqual(
      expect.objectContaining({
        target: "PR #9",
        reason: expect.stringContaining("2 trusted follow-up markers"),
      }),
    );
  });

  it("marks the pull request unreadable when one of two trusted markers does not read", async () => {
    const w = fixture();
    w.setPrs("merged", [mergedPr(9, "feature/9-done", MERGED_AT)]);
    w.setComments(9, [
      forgeComment(901, manualMarker(true, POST)),
      forgeComment(902, manualMarker(false, POST).replace('"v":2', '"v":99')),
    ]);
    const got = await report(w, [], 1);
    expect(got.repos[0]?.unplaced).toContainEqual(
      expect.objectContaining({
        target: "PR #9",
        readFailed: true,
        reason: expect.stringContaining("2 trusted follow-up markers"),
      }),
    );
  });

  it("is read every tick when the listing gives no updatedAt", async () => {
    const w = fixture();
    w.setPrs("merged", [mergedPr(9, "feature/9-done", MERGED_AT)]);
    w.setComments(9, [forgeComment(901, manualMarker(true, POST))]);
    await report(w);
    resetCalls(w);
    await report(w);
    expect(listings(w, 9)).toBe(1);
  });

  it("is read again when its comments were listed before the merged listing was observed", async () => {
    const w = fixture();
    // Listed as open first (its comments read then), merged by the time the
    // merged listing is read: those comments predate the newer updatedAt.
    w.setPrs("open", [openPr(9, "feature/9-done")]);
    settledMerge(w, MERGED_AT_1H);
    await report(w);
    // The open listing reads PR #9's comments every tick, so the count of
    // merges kept unchanged is what shows whether the first tick kept them.
    const second = await report(w);
    expect(second.repos[0]?.records).toContainEqual(
      expect.objectContaining({
        record: "forge",
        detail: expect.stringContaining("(0 unchanged since a tick read"),
      }),
    );
  });

  it("is read again after the tick posts a marker on it", async () => {
    const w = fixture();
    w.setPrs("merged", [
      {
        ...mergedPr(9, "feature/9-done", MERGED_AT),
        updatedAt: MERGED_AT_1H,
      },
    ]);
    w.setComments(9, []);
    const ws = join(w.root, "ws-9");
    mkdirSync(ws, { recursive: true });
    w.setWorkspaces([{ branch: "feature/9-done", linkedPR: 9, path: ws }]);
    machineFile(w, [account(w, "a", "a@example.com")], {}, ["followup"], {
      followup_since: STAGE_START,
    });
    const launched = await applyTick(w, false);
    expect(launched.repos[0]?.launches).toEqual([
      expect.objectContaining({ action: "followup", outcome: "launched" }),
    ]);
    const db = existingStateDb(dispatchState(w));
    expect(
      db
        ?.query("SELECT pr FROM merge_reads WHERE repo = ? AND pr = 9")
        .all(SLUG),
    ).toEqual([]);
  });
});

describe("a merge whose drive launches on this host all ended", () => {
  /** Another host's open launch claim on PR #9, saying that host owns the repository. */
  const otherClaim = () =>
    forgeComment(
      905,
      claimBody(
        LAUNCH_CLAIM,
        launchClaim(
          {
            stage: "drive",
            pr: 9,
            run: "tick",
            action: "rearm",
            record: "20261105T010000Z-cccccccc",
            host: "sha256:cccccccccccccccc",
            owner: true,
            facts: "generation 3, exit 16",
            writer: { host: "sha256:cccccccccccccccc" },
          },
          1,
          new Date(Date.now() - 600_000).toISOString(),
        ),
      ),
      "drive-bot",
    );

  it("rechecks trusted launch claims, and a new claim on it is seen at the next tick", async () => {
    const w = fixture();
    settledMerge(w, MERGED_AT_1H);
    // A re-arm of this host's on PR #9 that ended, with no claim of its own on the pull request: its end is never settled.
    const id = "20261106T120000Z-aaaaaaaa";
    earlierRecord(w, {
      id,
      account: "a",
      pr: 9,
      createdAt: new Date(Date.now() - 3_600_000).toISOString(),
    });
    recordExit(
      id,
      {
        at: new Date(Date.now() - 1_800_000).toISOString(),
        code: 0,
        signal: null,
      },
      dispatchState(w),
    );
    const first = await report(w);
    expect(listings(w, 9)).toBe(1);
    expect(first.repos[0]?.shared?.ops).toContainEqual({
      op: "list",
      target: "PR #9",
      ok: true,
    });

    resetCalls(w);
    const second = await report(w);
    expect(listings(w, 9)).toBe(1);
    expect(second.repos[0]?.shared?.owners).toEqual([]);

    // Another host claims a launch on it: the comment moves its updatedAt.
    resetCalls(w);
    w.setComments(9, [
      forgeComment(901, manualMarker(true, POST)),
      otherClaim(),
    ]);
    w.setPrs("merged", [
      {
        ...mergedPr(9, "feature/9-done", MERGED_AT),
        updatedAt: MERGED_AT_2H,
      },
    ]);
    const third = await report(w);
    expect(listings(w, 9)).toBe(1);
    expect(third.repos[0]?.shared?.owners).toEqual(["sha256:cccccccccccccccc"]);

    // While that host's claim has no end, its claims are read every tick.
    resetCalls(w);
    await report(w);
    expect(listings(w, 9)).toBe(1);
  });
});

describe("launch claim observations outside the open and merged listings", () => {
  const prs = [71, 72, 73, 74, 75, 76, 77, 78, 79];
  const host = "sha256:cccccccccccccccc";

  function ended(w: World, pr: number) {
    const id = `20261106T120000Z-${String(pr).padStart(8, "0")}`;
    const now = currentMs();
    earlierRecord(w, {
      id,
      account: "a",
      pr,
      createdAt: isoFromMs(now - 3_600_000),
    });
    recordExit(
      id,
      {
        at: isoFromMs(now - 1_800_000),
        code: 0,
        signal: null,
      },
      dispatchState(w),
    );
  }

  function claim(pr: number, id: number) {
    return forgeComment(
      id,
      claimBody(
        LAUNCH_CLAIM,
        launchClaim(
          {
            stage: "drive",
            pr,
            run: "tick",
            action: "rearm",
            record: "20261106T120000Z-cccccccc",
            host,
            owner: true,
            facts: "",
            writer: { host },
          },
          1,
        ),
      ),
    );
  }

  it("replaces nine REST listings with one batch on each tick and sees edited or deleted claims", async () => {
    const w = fixture();
    for (const pr of prs) {
      ended(w, pr);
      w.setComments(pr, []);
    }
    ended(w, 0);
    const first = await report(w);
    expect({
      batches: commentBatches(w).length,
      listings: prs.reduce((total, pr) => total + listings(w, pr), 0),
      invalidTarget: listings(w, 0),
    }).toEqual({ batches: 1, listings: 0, invalidTarget: 0 });
    expect(first.repos[0]?.shared?.ops).toEqual(
      prs.map((pr) => ({ op: "list", target: `PR #${pr}`, ok: true })),
    );

    for (const { on71, on72, owners } of [
      { on71: [claim(71, 7101)], on72: [claim(72, 7201)], owners: [host] },
      { on71: [forgeComment(7101, "A regular comment")], on72: [], owners: [] },
    ]) {
      resetCalls(w);
      w.setComments(71, on71);
      w.setComments(72, on72);
      const tick = await report(w);
      expect(tick.repos[0]?.shared?.owners).toEqual(owners);
      expect(commentBatches(w)).toHaveLength(1);
      expect(prs.map((pr) => listings(w, pr))).toEqual(prs.map(() => 0));
    }
  });

  function twoClaims(): World {
    const w = fixture();
    ended(w, 71);
    ended(w, 72);
    w.setComments(71, []);
    return w;
  }

  async function expectFallback(w: World, firstRestReads: number) {
    const tick = await report(w);
    expect(commentBatches(w)).toHaveLength(1);
    expect(listings(w, 71)).toBe(firstRestReads);
    expect(listings(w, 72)).toBe(1);
    expect(tick.repos[0]?.shared?.owners).toEqual([host]);
  }

  it.each(["missing body", "duplicate ID"])(
    "reads the REST listing when a comment in the batch has a %s",
    async (malformed) => {
      const w = twoClaims();
      const regular = forgeComment(7201, "A regular comment");
      const marker = claim(72, 7202);
      w.setComments(72, [regular, marker]);
      const batch =
        malformed === "missing body"
          ? [regular, { ...marker, body: null }]
          : [regular, regular];
      writeFileSync(
        join(w.dir, "batch-comments-72.json"),
        JSON.stringify(batch),
      );
      await expectFallback(w, 0);
    },
  );

  it("falls back for the one incomplete listing and for a refused batch", async () => {
    const w = twoClaims();
    w.setComments(72, [
      ...Array.from({ length: 100 }, (_, i) =>
        forgeComment(7300 + i, "A regular comment"),
      ),
      claim(72, 7400),
    ]);
    await expectFallback(w, 0);

    for (const failure of ["comments-query-partial", "comments-query-fail"]) {
      resetCalls(w);
      writeFileSync(join(w.dir, failure), "");
      await expectFallback(w, 1);
      rmSync(join(w.dir, failure));
    }
  });
});

describe("a kept merge read", () => {
  const kept: MergeRead = {
    updatedAt: MERGED_AT_1H,
    readAtMs: 1_000_000,
    login: "dispatcher",
    markers: [],
    claims: null,
  };
  const same = { updatedAt: kept.updatedAt };

  it("stands while the updatedAt is the same and it is younger than the cadence", () => {
    expect(keptMarkers(kept, same, kept.readAtMs + 1, "dispatcher")).toEqual(
      [],
    );
    expect(
      keptMarkers(kept, { updatedAt: MERGED_AT_2H }, 1_000_001, "dispatcher"),
    ).toBeNull();
    expect(keptMarkers(kept, {}, 1_000_001, "dispatcher")).toBeNull();
    expect(
      keptMarkers(kept, same, kept.readAtMs + MERGE_REREAD_MS, "dispatcher"),
    ).toBeNull();
  });

  it("does not stand for another forge login, or when either login is unknown", () => {
    expect(keptMarkers(kept, same, 1_000_001, "someone-else")).toBeNull();
    expect(keptMarkers(kept, same, 1_000_001, null)).toBeNull();
    expect(
      keptMarkers({ ...kept, login: null }, same, 1_000_001, "dispatcher"),
    ).toBeNull();
    const withClaims = {
      ...kept,
      claims: { readAtMs: 1_000_000, claims: [] },
    };
    expect(keptClaims(withClaims, same, 1_000_001, "dispatcher")).toEqual([]);
    expect(keptClaims(withClaims, same, 1_000_001, "someone-else")).toBeNull();
  });

  it("does not reuse markers or claims that need their authors reverified", () => {
    const trustedMarker = {
      ...kept,
      markers: [
        {
          id: 1,
          login: "writer",
          createdAt: "2026-10-31T13:00:00Z",
          trusted: true,
          run: { kind: "manual" as const, done: true },
        },
      ],
    };
    expect(
      keptMarkers(trustedMarker, same, 1_000_001, "dispatcher"),
    ).toBeNull();
    const trustedClaims = {
      ...kept,
      claims: {
        readAtMs: 1_000_000,
        claims: [{ trusted: true }],
      },
    } as MergeRead;
    expect(keptClaims(trustedClaims, same, 1_000_001, "dispatcher")).toBeNull();
    const untrustedMarker: MergeRead = {
      ...kept,
      markers: [
        {
          id: 1,
          login: "writer",
          createdAt: "2026-10-31T13:00:00Z",
          trusted: false,
          run: { kind: "manual", done: true },
        },
      ],
    };
    expect(
      keptMarkers(untrustedMarker, same, 1_000_001, "dispatcher"),
    ).toBeNull();
    const trustedClaimSet = trustedClaims.claims;
    if (trustedClaimSet === null) {
      throw new Error("test fixture must include claims");
    }
    expect(
      keptClaims(
        {
          ...trustedClaims,
          claims: {
            readAtMs: 1_000_000,
            claims: trustedClaimSet.claims.map((claim) => ({
              ...claim,
              trusted: false,
            })),
          },
        },
        same,
        1_000_001,
        "dispatcher",
      ),
    ).toBeNull();
  });

  it("reads only rows whose markers and claims have their complete shapes", () => {
    const root = mkdtempSync(join(tmpdir(), "merge-reads-"));
    try {
      const marker = {
        id: 1,
        login: "a",
        createdAt: MERGED_AT_1H,
        trusted: true,
      };
      const put = (pr: number, markers: unknown) =>
        stateDb(root)
          .query(
            "INSERT INTO merge_reads (repo, pr, updated_at, read_at_ms, login, markers) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(
            SLUG,
            pr,
            kept.updatedAt,
            1,
            "dispatcher",
            JSON.stringify(markers),
          );
      put(1, [{ ...marker, run: { kind: "manual", done: false } }]);
      put(2, [{ ...marker, run: { kind: "manual", done: "false" } }]);
      put(3, [{ ...marker, run: { kind: "tick" } }]);
      put(4, [{ ...marker, run: { kind: "other" } }]);
      put(5, [{ ...marker, run: { kind: "unreadable", reason: "x" } }]);
      expect([...readMergeReads(SLUG, root).keys()].sort()).toEqual([1, 5]);
      stateDb(root)
        .query(
          "UPDATE merge_reads SET claims = ?, claims_read_at_ms = 1 WHERE pr = 1",
        )
        .run(
          JSON.stringify([
            {
              id: 2,
              stage: "drive",
              login: "a",
              createdAt: "t",
              trusted: true,
              says: { ok: true, value: {} },
            },
          ]),
        );
      expect(readMergeReads(SLUG, root).get(1)?.claims).toBeNull();
    } finally {
      closeStateDb(root);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the tick's comment listings", () => {
  it("fill one listing per pull request for readers at once, and a write drops it", async () => {
    const asked: number[] = [];
    const written: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const comments = tickComments({
      list: async ({ number }): Promise<Listing> => {
        asked.push(number);
        await gate;
        return { ok: true, value: [{ id: number }] };
      },
      written: (_repo, pr) => written.push(pr),
    });
    const both = Promise.all([comments.read(SLUG, 7), comments.read(SLUG, 7)]);
    release();
    const [a, b] = await both;
    expect(a).toEqual({ ok: true, value: [{ id: 7 }] });
    expect(b).toBe(a);
    expect(asked).toEqual([7]);
    expect(comments.startedAt(SLUG, 7)).toBeGreaterThan(0);
    expect(comments.startedAt(SLUG, 8)).toBeNull();
    comments.forget(SLUG, 7);
    expect(comments.startedAt(SLUG, 7)).toBeNull();
    await comments.read(SLUG, 7);
    expect(asked).toEqual([7, 7]);
    expect(written).toEqual([7]);
  });

  it("asks an author's permission again after a write drops the listing", async () => {
    let permission = "write";
    const comments = tickComments({
      list: async (): Promise<Listing> => ({
        ok: true,
        value: [ledgerComment(1, stoppedLedger(7, 0))],
      }),
      trust: (repo) =>
        repositoryAuthorTrust(repo, {
          readPermission: async () => permission,
        }),
    });
    const writer = async (pr: number) => {
      const read = await comments.read(SLUG, pr);
      return read.ok
        ? (read.value[0] as { authorRepositoryWriter?: boolean })
            .authorRepositoryWriter
        : read;
    };
    expect(await writer(7)).toBe(true);
    expect(await writer(8)).toBe(true);
    permission = "read";
    comments.forget(SLUG, 7);
    expect(await writer(7)).toBe(false);
    expect(await writer(8)).toBe(false);
  });

  it("keeps ordinary discussion readable when its author's permission cannot be checked", async () => {
    const permissions: string[] = [];
    const comments = tickComments({
      trust: (repo) =>
        repositoryAuthorTrust(repo, {
          readPermission: async (target, author) => {
            permissions.push(`${target}:${author}`);
            return null;
          },
        }),
    });
    const author = {
      user: { login: "maintainer" },
      author_association: "MEMBER",
    };
    comments.seed(
      SLUG,
      7,
      [{ id: 1, body: "ordinary discussion", ...author }],
      1,
    );
    comments.seed(
      SLUG,
      8,
      [{ id: 2, body: "another ordinary discussion", ...author }],
      1,
    );
    expect(permissions).toEqual([]);
    const [a, b] = await Promise.all([
      comments.read(SLUG, 7),
      comments.read(SLUG, 8),
    ]);
    expect(a).toEqual({
      ok: true,
      value: [{ id: 1, body: "ordinary discussion", ...author }],
    });
    expect(b).toEqual({
      ok: true,
      value: [{ id: 2, body: "another ordinary discussion", ...author }],
    });
    expect(permissions).toEqual([]);
  });

  it("fails closed when a re-arm binding author's permission cannot be checked", async () => {
    const comments = tickComments({
      trust: () =>
        repositoryAuthorTrust(SLUG, {
          readPermission: async () => null,
        }),
    });
    comments.seed(
      SLUG,
      7,
      [
        forgeComment(
          1,
          claimBody(REARM_REQUEST, {
            key: "rearm",
            writer: { host: "sha256:0123456789abcdef" },
            payload: { label: "jig:rearm", stopComment: 1 },
            text: "",
          }),
        ),
      ],
      1,
    );

    await expect(comments.read(SLUG, 7)).resolves.toEqual({
      ok: false,
      failure: {
        code: "unreadable",
        reason:
          "a coordination record author's repository permission could not be verified",
      },
    });
  });

  it("uses the credential for each comment's repository", async () => {
    const other = "example/elsewhere";
    const requested: string[] = [];
    const comments = tickComments({
      login: async (repo) => (repo === SLUG ? "first-viewer" : "second-viewer"),
      trust: (repo) =>
        repositoryAuthorTrust(repo, {
          readPermission: async (target) => {
            requested.push(target);
            return "read";
          },
        }),
    });
    const author = {
      id: 1,
      user: { login: "first-viewer" },
      author_association: "MEMBER",
    };
    comments.seed(SLUG, 7, [author], 1);
    comments.seed(other, 7, [author], 1);
    const [same, different] = await Promise.all([
      comments.read(SLUG, 7),
      comments.read(other, 7),
    ]);
    expect(same).toEqual({
      ok: true,
      value: [author],
    });
    expect(different).toEqual({
      ok: true,
      value: [author],
    });
    expect(requested).toEqual([]);
  });
});

describe("the tick's shared reads", () => {
  it("make the runtime's sessions reader on first use, so a throwing factory is the read's failure", async () => {
    const runtime = {
      sessionsOnce: () => {
        throw new Error("no reader");
      },
    } as unknown as Parameters<typeof tickReads>[0];
    const reads = tickReads(runtime);
    await expect(reads.sessions({} as never, {} as never)).rejects.toThrow(
      "no reader",
    );
  });
});
