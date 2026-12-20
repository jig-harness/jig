/**
 * A head's check-runs listing: each page keeps `GH_CALL_TIMEOUT`, so a long
 * healthy listing is read whole, and a listing that still cannot be read ends
 * the drive as `CHECK_RUNS_UNREADABLE`, naming the pages it read, not exit 1.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { PAGE_CAP } from "../../../plugin/shared/outbound/gh-paginate.ts";
import { finalReadListingStop } from "../../../packages/harness/src/skills/drive-pr/lib/driver/convergence-ci.ts";
import { driverRuntime } from "../../../packages/harness/src/skills/drive-pr/lib/driver/runtime.ts";
import { hasCheckRunsUnreadableFinish } from "../../../packages/harness/src/skills/drive-pr/lib/driver/review-pass.ts";
import type { Report } from "../../../packages/harness/src/skills/drive-pr/lib/finish-round-report.ts";
import { CHECK_RUNS_UNREADABLE_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/driver/settings.ts";
import * as proc from "../../../plugin/shared/drive/proc.ts";
import { isDriveEvent } from "../../../packages/harness/src/skills/drive-pr/lib/state/events.ts";
import { checkRunListing } from "../../../packages/harness/src/skills/drive-pr/lib/status/evidence.ts";
import {
  binDir,
  HEAD,
  probe,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import { runDrive } from "./drive-loop-harness.ts";

const SHA = "a".repeat(40);
const LIB = join(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr/lib",
);
const API = `https://api.github.com/repos/o/r/commits/${SHA}/check-runs`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/**
 * The listing read in a process of its own, through the real forge client
 * paging it. The fake `gh` returns the declared pages and can leave one
 * unanswered to exercise the per-page timeout.
 */
async function readListing(f: {
  pages: number;
  /** Logical time advanced when each page is returned. */
  pageClockMs?: number;
  hangAt?: number;
  /** Once this page is asked for, the reader's clock stands an hour later. */
  boundPassesAt?: number;
  observed?: boolean;
  timeoutSec?: string;
}) {
  const dir = mkdtempSync(join(tmpdir(), "check-run-listing-"));
  dirs.push(dir);
  // An observed read shares its reading under the repository's scope.
  for (const args of [
    ["init", "-q"],
    ["remote", "add", "origin", "https://github.com/o/r.git"],
  ])
    expectSpawnExit(Bun.spawnSync(["git", ...args], { cwd: dir }), 0, "git");
  // A shell script, not a Bun program: it starts at almost no cost, so a busy
  // machine cannot spend the listing's bound before one page is read.
  const advanceClock =
    f.pageClockMs === undefined
      ? ""
      : 'printf "%s" "$page" > clock-next && mv clock-next clock-page';
  writeFakeProgram(
    join(dir, "gh"),
    `#!/bin/sh
route=""
for arg in "$@"; do
  case "$arg" in *check-runs*) route="$arg" ;; esac
done
if [ -z "$route" ]; then
  echo '{"login":"someone","id":1}'
  exit 0
fi
page=$(printf '%s' "$route" | sed -n 's/.*[?&]page=\\([0-9][0-9]*\\).*/\\1/p')
page=\${page:-1}
if [ "$page" = "${f.hangAt ?? -1}" ]; then exec sleep 30; fi
if [ "$page" = "${f.boundPassesAt ?? -1}" ]; then : > bound-passed; fi
${advanceClock}
echo "HTTP/2.0 200 OK"
if [ "$page" -lt ${f.pages} ]; then
  echo "Link: <${API}?per_page=100&page=$((page + 1))>; rel=\\"next\\""
fi
printf '\\n{"total_count":${f.pages},"check_runs":[{"id":%s,"name":"check-%s","status":"completed","conclusion":"success"}]}' "$page" "$page"
`,
  );
  const source = join(dir, "read.ts");
  writeFileSync(
    source,
    // Fixed source: the paths, head and mode arrive as environment values.
    `const { existsSync, readFileSync } = await import("node:fs");
    const instant = Temporal.Now.instant.bind(Temporal.Now);
    const started = instant();
    const pageClockMs = Number(process.env.LISTING_PAGE_CLOCK_MS);
    Temporal.Now.instant = () => {
      if (pageClockMs > 0) {
        const page = existsSync("clock-page") ? Number(readFileSync("clock-page", "utf8")) : 0;
        return started.add({ milliseconds: page * pageClockMs });
      }
      return existsSync("bound-passed") ? instant().add({ hours: 1 }) : instant();
    };
    const { checkRunListing } = await import(process.env.LISTING_EVIDENCE);
    const { withObservedEvaluation } = await import(process.env.LISTING_CONDITIONAL);
    const sha = process.env.LISTING_SHA;
    const read = process.env.LISTING_OBSERVED === "1"
      ? await withObservedEvaluation(() => checkRunListing("o", "r", sha, "observed"))
      : await checkRunListing("o", "r", sha);
    console.log(JSON.stringify({ runs: read.runs?.length ?? null, cutShort: read.cutShort }));`,
  );
  const child = Bun.spawn([process.execPath, source], {
    cwd: dir,
    env: {
      ...process.env,
      HOME: dir,
      XDG_STATE_HOME: join(dir, "state"),
      GH_TOKEN: "test-listing-token",
      LISTING_EVIDENCE: join(LIB, "status/evidence.ts"),
      LISTING_CONDITIONAL: join(LIB, "gh-conditional.ts"),
      LISTING_SHA: SHA,
      LISTING_OBSERVED: f.observed === true ? "1" : "0",
      LISTING_PAGE_CLOCK_MS: String(f.pageClockMs ?? 0),
      GH_CALL_TIMEOUT: f.timeoutSec ?? "2",
      JIG_FORGE_BUDGET: "on",
      PATH: `${dir}${delimiter}${process.env.PATH}`,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expectSpawnExit({ stdout, stderr, exitCode }, 0);
  return JSON.parse(stdout) as {
    runs: number | null;
    cutShort: { pagesRead: number | null; reason: string } | null;
  };
}

describe("a head's check-runs listing", () => {
  it("keeps a launch-bound finish-round listing stop when its wrapper exits successfully", () => {
    const finish: Report = {
      pr: 999,
      head: SHA,
      state: "CHECK_RUNS_UNREADABLE",
      reason: "listing stopped",
      pushed: false,
      stamped: false,
      headSynced: false,
      items: [],
      listingPagesRead: 2,
    };
    expect(hasCheckRunsUnreadableFinish(finish, false)).toBe(true);
    expect(
      hasCheckRunsUnreadableFinish({ ...finish, state: "FINISHED" }, false),
    ).toBe(false);
    expect(hasCheckRunsUnreadableFinish(finish, true)).toBe(false);
  });

  it("is read whole when its pages together outlast one call's deadline", async () => {
    // Fifteen pages advance the clock by 3 s, beyond one 2 s call's budget.
    // The test clock excludes unrelated scheduling between wire responses.
    const read = await readListing({ pages: 15, pageClockMs: 200 });
    expect(read).toEqual({ runs: 15, cutShort: null });
  }, 60_000);

  it("names the pages it read when a page times out", async () => {
    const read = await readListing({ pages: 15, hangAt: 3 });
    expect(read.runs).toBeNull();
    expect(read.cutShort?.pagesRead).toBe(2);
    expect(read.cutShort?.reason).toContain("after 2 page(s)");
    expect(read.cutShort?.reason).toContain("each page may take 2s");
  }, 60_000);

  it("names the pages an observed read got through when the listing's bound ends it", async () => {
    // The listing's bound passes on the clock while page 3 is read, so
    // however long a page takes here, the walk ends after it.
    const read = await readListing({
      pages: 30,
      boundPassesAt: 3,
      observed: true,
      timeoutSec: "60",
    });
    expect(read.runs).toBeNull();
    expect(read.cutShort?.pagesRead).toBe(3);
    expect(read.cutShort?.reason).toContain("after 3 page(s)");
  }, 60_000);

  describe("read through the forge client's answer", () => {
    const answering = (result: Partial<proc.RunResult>) => {
      const spy = spyOn(proc, "ghCall");
      spy.mockImplementation(async () => ({
        code: 1,
        stdout: "",
        stderr: "",
        stderrTail: "",
        timedOut: false,
        bufferExceeded: false,
        spawnFailed: false,
        ...result,
      }));
      return spy;
    };

    it("bounds the whole listing, not one page, on a fresh read", async () => {
      const spy = answering({ code: 0, stdout: "[]" });
      try {
        await checkRunListing("o", "r", SHA);
        expect(spy.mock.calls[0]?.[1]?.pagedWholeSec).toBe(
          proc.checkRunListingSeconds(),
        );
      } finally {
        spy.mockRestore();
      }
    });

    it("reports the page bound as the listing cut short", async () => {
      const spy = answering({
        pagesRead: PAGE_CAP,
        held: { code: "too-costly", reason: "too many pages" },
      });
      try {
        const read = await checkRunListing("o", "r", SHA);
        expect(read.runs).toBeNull();
        expect(read.cutShort?.pagesRead).toBe(PAGE_CAP);
        expect(read.cutShort?.reason).toContain("its page bound");
        expect(read.cutShort?.atBound).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });

    it("says why when a page was refused short of the bound", async () => {
      const spy = answering({
        pagesRead: 3,
        held: {
          code: "too-costly",
          reason: "the deadline passed while waiting",
        },
      });
      try {
        const read = await checkRunListing("o", "r", SHA);
        expect(read.cutShort?.atBound).toBe(false);
        expect(read.cutShort?.reason).toContain(
          "because the deadline passed while waiting",
        );
      } finally {
        spy.mockRestore();
      }
    });

    it("leaves a refusal more time would not mend to the caller", async () => {
      const spy = answering({ stderr: "gh: Not Found (HTTP 404)\n" });
      try {
        expect(await checkRunListing("o", "r", SHA)).toEqual({
          runs: null,
          cutShort: null,
        });
      } finally {
        spy.mockRestore();
      }
    });
  });

  it("stops on a final status re-read that found the listing cut short, and on no other answer", () => {
    try {
      expect(
        finalReadListingStop(CHECK_RUNS_UNREADABLE_EXIT, {
          reason: "cut short",
          listingPagesRead: 14,
        }),
      ).toBe(CHECK_RUNS_UNREADABLE_EXIT);
      expect(driverRuntime.stopListingPages).toBe(14);
      expect(
        finalReadListingStop(4, { state: "AWAITING_REVIEWER" }),
      ).toBeNull();
    } finally {
      driverRuntime.stopListingPages = null;
    }
  });

  it("keeps the pages read on a stop event, and on no other kind", () => {
    const event = { at: "2026-11-18T00:00:00.000Z", round: 1, cause: "24" };
    expect(isDriveEvent({ ...event, kind: "stop", listingPages: 14 })).toBe(
      true,
    );
    expect(isDriveEvent({ ...event, kind: "stop", listingPages: -1 })).toBe(
      false,
    );
    expect(
      isDriveEvent({
        ...event,
        kind: "restart",
        cause: "stall",
        listingPages: 14,
      }),
    ).toBe(false);
  });
});

describe("a listing cut short ends the round and the drive by name", () => {
  useDrivePrSuite();
  const env = { GH_CALL_TIMEOUT: "1" };

  it("drive-status.ts reports CHECK_RUNS_UNREADABLE, not INDETERMINATE", async () => {
    const r = await probe({ threads: [], checkRunsHang: true }, [], { env });
    expect(r.state).toBe("CHECK_RUNS_UNREADABLE");
    expectSpawnExit(
      { exitCode: r.exitCode, stdout: JSON.stringify(r.json), stderr: "" },
      CHECK_RUNS_UNREADABLE_EXIT,
    );
    expect(String(r.json.reason)).toContain(HEAD);
    expect(String(r.json.reason)).toContain("an unknown number of pages");
    expect(r.json).toHaveProperty("listingPagesRead", null);
  }, 60_000);

  it("ci-hold.ts final-ready answers with it and the pages read", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [],
      checkRunsHang: true,
    });
    const child = Bun.spawn(
      [
        process.execPath,
        join(LIB, "../ci-hold.ts"),
        "final-ready",
        "999",
        "--expect-head",
        HEAD,
      ],
      {
        env: {
          ...process.env,
          ...env,
          PATH: `${binDir}${delimiter}${process.env.PATH}`,
          DRIVE_PR_FIXTURES: dir,
          DRIVE_PR_STATE_DIR: stateDir,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expectSpawnExit({ stdout, stderr, exitCode }, CHECK_RUNS_UNREADABLE_EXIT);
    expect(JSON.parse(stdout)).toEqual({ listingPagesRead: null });
    expect(stderr).toContain("check-runs listing");
  }, 60_000);

  it("drive.ts exits with it instead of 1", async () => {
    const r = await runDrive(
      { threads: [], checkRunsHang: true },
      [
        "--keep-draft",
        "--no-head-sync",
        "--interval",
        "5",
        "--",
        "sh",
        "-c",
        ": pass for 999",
      ],
      undefined,
      { env },
    );
    expectSpawnExit({ ...r, stdout: null }, CHECK_RUNS_UNREADABLE_EXIT);
    expect(r.stderr).toContain("check-runs listing");
  }, 120_000);
});
