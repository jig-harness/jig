/**
 * dispatch: one query per repository. A tick reads which repository a
 * checkout is, its configuration, its open pull requests and their comments
 * in one query of as many pages as its pull requests need, and lists on
 * their own only the comments of a pull request with more than one page of
 * them. A query that does not read leaves each fact to its own read, as
 * before. The reads just before a launch still go to the forge one by one,
 * so a write landing after the query is what the launch acts on. The
 * follow-up markers of several merges are read in one query too, and a
 * merge whose `updatedAt` has not moved is still not read again. Each tick
 * runs in a child with its own home (fixtures.ts).
 */
import { currentMs, isoFromMs } from "../../shared/time.ts";
import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { statePath } from "../lib/state.ts";
import { forgeComment } from "../../skills/drive-pr/__tests__/ledger-forge-fixtures.ts";
import { manualMarker } from "../lib/followup-marker.ts";
import type { TickReceipt } from "../receipts.ts";
import {
  ledgerComment,
  FAILING,
  labeled,
  mergedPr,
  openPr,
  SLUG,
  stoppedLedger,
  type World,
  world,
} from "./fixtures.ts";
import { account, machineFile, terminalCreates } from "./launch-fixtures.ts";

/** The follow-up stage's start and the merge times, inside the 7-day look-back so later ticks still see the merges. */
const STAGE_START = isoFromMs(currentMs() - 48 * 60 * 60 * 1000);
const MERGED_AT = isoFromMs(currentMs() - 12 * 60 * 60 * 1000);
const MERGED_AT_1H = isoFromMs(currentMs() - 11 * 60 * 60 * 1000);

const CONFIG = `issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
`;

const HEAD = "feature/7-parked";

let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

function fixture(): World {
  const w = world();
  current = w;
  w.setConfig(CONFIG);
  return w;
}

/** A tick over the world's repository, `--apply` when `apply`; resolves to its receipt. */
async function tick(
  w: World,
  apply = false,
  env: Record<string, string> = {},
): Promise<TickReceipt> {
  const r = await w.dispatch(
    apply ? ["--apply", "--json"] : ["--followup-since", STAGE_START, "--json"],
    undefined,
    env,
  );
  expectSpawnExit(r, 0);
  return JSON.parse(r.stdout) as TickReceipt;
}

/** Forget forge observations so the next tick's calls and responses are counted alone. */
const resetCalls = (w: World) => {
  rmSync(join(w.dir, "gh-calls.log"), { force: true });
  rmSync(join(w.dir, "comment-page-responses.log"), { force: true });
};

/** Every `gh` call the fake answered so far, one line each. */
function ghCalls(w: World): string[] {
  const path = join(w.dir, "gh-calls.log");
  return existsSync(path)
    ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean)
    : [];
}

const queryCalls = (w: World, name: string) =>
  ghCalls(w).filter((c) => c.includes(`query ${name}`));

const queries = (w: World, name = "DispatchRepository") =>
  queryCalls(w, name).length;

/** The comment listings of pull request `pr` among the calls. */
const listings = (w: World, pr: number) =>
  ghCalls(w).filter((c) => c.includes(`/issues/${pr}/comments?per_page=100`))
    .length;

/** Each conditional comment-page response the fake forge returned. */
function commentPageResponses(w: World): string[] {
  const path = join(w.dir, "comment-page-responses.log");
  return existsSync(path)
    ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean)
    : [];
}

const forgeDetail = (r: TickReceipt) =>
  r.repos[0]?.records.find((x) => x.record === "forge")?.detail ?? "";

/** PR #7's drive stopped `16`, which a re-arm acts on. */
const stopped = (generation = 3) =>
  ledgerComment(701, { ...stoppedLedger(7, 16), generation });

describe("one query per repository", () => {
  it("reads mutable pull request facts and revalidates comments between full reads", async () => {
    const w = fixture();
    w.setConfig(`${CONFIG}dispatch:\n  labels: { enabled: true }\n`);
    const cache = { JIG_GH_CACHE_DIR: join(w.root, "forge-cache") };
    const original = openPr(10, "feature/10");
    const prs = [
      { ...labeled(openPr(7, HEAD), "automation"), statusCheckRollup: [] },
      labeled(openPr(8, "feature/8"), "automation"),
      openPr(9, "feature/9"),
      original,
    ];
    w.setPrs("open", prs);
    w.setComments(7, [stopped()]);
    w.setComments(8, [ledgerComment(801, stoppedLedger(8, 16))]);
    w.setComments(9, []);
    w.setComments(10, [
      ledgerComment(
        1001,
        stoppedLedger(10, 0, { verifiedSha: original.headRefOid }),
      ),
    ]);
    const threads = join(w.dir, "threads-8");
    writeFileSync(threads, "1");
    const targets = async () =>
      (await tick(w, false, cache)).repos[0]?.actions.map((a) => a.target);
    expect(await targets()).toEqual(["PR #8"]);
    expect(queryCalls(w, "DispatchRepository(")).toEqual([
      expect.stringContaining("comments(first:"),
    ]);

    resetCalls(w);
    expect(await targets()).toEqual(["PR #8"]);
    expect(queries(w, "DispatchRepository(")).toBe(0);
    expect(queryCalls(w, "DispatchRepositoryState(")).toEqual([
      expect.not.stringContaining("comments(first:"),
    ]);

    resetCalls(w);
    w.setPrs("open", [
      { ...prs[0], ...FAILING },
      prs[1],
      prs[2],
      { ...original, headRefOid: "b".repeat(40) },
    ]);
    writeFileSync(threads, "0");
    w.setComments(9, [ledgerComment(901, stoppedLedger(9, 16))]);
    expect(await targets()).toEqual(["PR #7", "PR #9", "PR #10"]);
    expect(queries(w, "DispatchRepository(")).toBe(0);
    expect(queryCalls(w, "DispatchRepositoryState(")).toEqual([
      expect.not.stringContaining("comments(first:"),
    ]);
    expect(
      ghCalls(w).filter((c) => c.includes("If-None-Match:")).length,
    ).toBeGreaterThanOrEqual(4);
    expect(commentPageResponses(w).sort()).toEqual([
      "10 304",
      "7 304",
      "8 304",
      "9 200",
    ]);

    resetCalls(w);
    const state = new Database(
      statePath(join(w.home, ".local", "state", "jig", "dispatch")),
    );
    try {
      state
        .query(
          "UPDATE pickup_reads SET value = '1' WHERE key LIKE 'forge:repository-full:%'",
        )
        .run();
    } finally {
      state.close();
    }
    expect(await targets()).toEqual(["PR #7", "PR #9", "PR #10"]);
    expect(queryCalls(w, "DispatchRepository(")).toEqual([
      expect.stringContaining("comments(first:"),
    ]);
  }, 60_000);

  it("reads the repository, its configuration, its open pull requests and their comments in one call", async () => {
    const w = fixture();
    w.setPrs("open", [openPr(7, HEAD), openPr(8, "feature/8")]);
    w.setComments(7, [stopped()]);
    w.setComments(8, []);
    const receipt = await tick(w);
    expect(receipt.repos[0]?.actions).toEqual([
      expect.objectContaining({ stage: "rearm", target: "PR #7" }),
    ]);
    expect(queries(w)).toBe(1);
    const calls = ghCalls(w);
    expect(calls.filter((c) => c.startsWith("repo view"))).toEqual([]);
    expect(calls.filter((c) => c.startsWith("pr list"))).toEqual([]);
    expect(calls.filter((c) => c.includes("/contents/"))).toEqual([]);
    expect(listings(w, 7) + listings(w, 8)).toBe(0);
    // Its launch claims were read from the query's comments too.
    expect(receipt.repos[0]?.shared?.ops).toContainEqual({
      op: "list",
      target: "PR #7",
      ok: true,
    });
    expect(forgeDetail(receipt)).toContain(
      "2 open pull request(s) (one repository query: 1 page(s), 1 point(s))",
    );
  });

  it("pages through the open pull requests", async () => {
    const w = fixture();
    w.setPrs(
      "open",
      Array.from({ length: 60 }, (_, i) => openPr(100 + i, `feature/${i}`)),
    );
    const receipt = await tick(w);
    expect(queries(w)).toBe(2);
    expect(forgeDetail(receipt)).toContain(
      "60 open pull request(s) (one repository query: 2 page(s), 2 point(s))",
    );
  });

  it("lists on its own a pull request with more comments than one page, and reads all of them", async () => {
    const w = fixture();
    w.setPrs("open", [openPr(7, HEAD)]);
    // The ledger is the 101st comment: only the full listing holds it.
    const chatter = Array.from({ length: 100 }, (_, i) =>
      forgeComment(1000 + i, `comment ${i}`, "someone", "NONE"),
    );
    w.setComments(7, [...chatter, stopped()]);
    const receipt = await tick(w);
    expect(listings(w, 7)).toBe(1);
    expect(receipt.repos[0]?.actions).toEqual([
      expect.objectContaining({ stage: "rearm", target: "PR #7" }),
    ]);
    expect(forgeDetail(receipt)).toContain(
      "1 with more comments than one page holds, listed on their own",
    );
  });

  it("reads each fact on its own when the query does not read", async () => {
    const w = fixture();
    w.setPrs("open", [openPr(7, HEAD)]);
    w.setComments(7, [stopped()]);
    writeFileSync(join(w.dir, "repository-query-fail"), "");
    const receipt = await tick(w);
    expect(receipt.repos[0]?.refused).toBeNull();
    expect(receipt.repos[0]?.actions).toEqual([
      expect.objectContaining({ stage: "rearm", target: "PR #7" }),
    ]);
    const calls = ghCalls(w);
    expect(calls.filter((c) => c.startsWith("repo view"))).toHaveLength(1);
    expect(
      calls.filter((c) => c.includes("/contents/.config/jig.yaml")),
    ).toHaveLength(1);
    expect(calls.filter((c) => c.startsWith("pr list"))).toHaveLength(1);
    expect(listings(w, 7)).toBe(1);
    expect(forgeDetail(receipt)).toContain(
      "the repository query did not read, so each was read on its own",
    );
  });

  it("names both failures when neither the query nor the listing reads", async () => {
    const w = fixture();
    w.setPrs("open", [openPr(7, HEAD)]);
    writeFileSync(join(w.dir, "prs-open-fail"), "");
    const r = await w.dispatch(["--followup-since", STAGE_START, "--json"]);
    const receipt = JSON.parse(r.stdout) as TickReceipt;
    expect(forgeDetail(receipt)).toBe(
      "the pull requests cannot be read: gh pr list exited 1: gh: HTTP 422; the repository query did not read either: gh api graphql exited 1: gh: HTTP 422",
    );
  });
});

describe("the reads before a launch", () => {
  /** PR #7 stopped `16` as the query reads it, its workspace there, account a billing it; the forge's listing as `listed` holds it. */
  function launchable(listed: unknown[]): World {
    const w = fixture();
    w.setPrs("open", [openPr(7, HEAD)]);
    writeFileSync(
      join(w.dir, "batch-comments-7.json"),
      JSON.stringify([stopped()]),
    );
    w.setComments(7, listed);
    const ws = join(w.root, "ws-7");
    mkdirSync(ws, { recursive: true });
    w.setWorkspaces([{ branch: HEAD, linkedPR: 7, path: ws }]);
    machineFile(w, [account(w, "a", "a@example.com")]);
    return w;
  }

  it("go to the forge: a ledger written after the query is what the launch reads", async () => {
    // Another driver's round moved the ledger on after the query.
    const w = launchable([stopped(4)]);
    const receipt = await tick(w, true);
    const [launch] = receipt.repos[0]?.launches ?? [];
    expect(launch).toMatchObject({ target: "PR #7", outcome: "waits" });
    expect(launch?.detail).toContain("changed since the plan read it");
    expect(terminalCreates(w)).toEqual([]);
    expect(listings(w, 7)).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it("launch when the forge still says what the query read", async () => {
    const w = launchable([stopped()]);
    const receipt = await tick(w, true);
    const [launch] = receipt.repos[0]?.launches ?? [];
    expect(launch).toMatchObject({ target: "PR #7", outcome: "launched" });
    expect(terminalCreates(w)).toHaveLength(1);
    writeFileSync(join(w.dir, "claude-exit"), "");
  }, 60_000);
});

describe("the merges' follow-up markers", () => {
  /** PRs #9 and #10 merged, each carrying a person's follow-up marked done. */
  function settled(): World {
    const w = fixture();
    w.setConfig(`${CONFIG}dispatch:\n  followup_command: /followup\n`);
    const post = (pr: number) => ({
      pr,
      writer: { host: "sha256:0123456789abcdef" },
    });
    w.setPrs(
      "merged",
      [9, 10].map((n) => ({
        ...mergedPr(n, `feature/${n}-done`, MERGED_AT),
        updatedAt: MERGED_AT_1H,
      })),
    );
    for (const n of [9, 10])
      w.setComments(n, [
        forgeComment(n * 100 + 1, manualMarker(true, post(n))),
      ]);
    return w;
  }

  const done = (r: TickReceipt) =>
    (r.repos[0]?.quiet ?? [])
      .filter((q) => q.class === "followup-done")
      .map((q) => q.target);

  it("are read in one query, and a merge whose updatedAt has not moved is not read again", async () => {
    const w = settled();
    const first = await tick(w);
    expect(done(first)).toEqual(["PR #9", "PR #10"]);
    expect(queries(w, "DispatchComments")).toBe(1);
    expect(listings(w, 9) + listings(w, 10)).toBe(0);
    expect(forgeDetail(first)).toContain(
      "the others' comments read in one query: 1 page(s), 1 point(s)",
    );

    resetCalls(w);
    const second = await tick(w);
    expect(done(second)).toEqual(["PR #9", "PR #10"]);
    expect(queries(w, "DispatchComments")).toBe(0);
    expect(listings(w, 9) + listings(w, 10)).toBe(0);
    expect(forgeDetail(second)).toContain("(2 unchanged since a tick read");
  });

  it("are listed one by one when the query does not read", async () => {
    const w = settled();
    writeFileSync(join(w.dir, "comments-query-fail"), "");
    const receipt = await tick(w);
    expect(done(receipt)).toEqual(["PR #9", "PR #10"]);
    expect(listings(w, 9)).toBe(1);
    expect(listings(w, 10)).toBe(1);
    expect(forgeDetail(receipt)).toContain(
      "the comments query did not read, so each was listed on its own",
    );
  });
});
