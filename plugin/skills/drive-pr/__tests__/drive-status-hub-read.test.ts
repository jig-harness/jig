/**
 * drive-pr suite: drive-status.ts reading its waits from the hub's copy of
 * its pull request (`lib/status/hub-copy.ts`), against a fake hub on the
 * loopback address: the families the copy serves make no forge read, a copy
 * the hub cannot serve sends the evaluation to the forge, and a verdict that
 * ends the wait is never the copy's.
 */
import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { ledgerReport } from "../../../shared/outbound/ledger.ts";
import { isoFromMs } from "../../../shared/time.ts";
import { STALLED_MIN_AGE_SEC } from "../scripts/lib/status/evaluate.ts";
import {
  BASE,
  DORMANT_ARM,
  HEAD,
  PREV,
  probeIn,
  REVIEWER_RUN,
  stickyBody,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import {
  fakeHub,
  home,
  lines,
  REPOSITORY,
  useHubFixtures,
  WATCH_CREDENTIAL,
  waitingDrive,
} from "./drive-status-hub-fixture.ts";

useDrivePrSuite();
useHubFixtures();

/** A copy of pull request 999 holding `facts`, confirmed at `confirmedAt`. */
function copyOf(facts: Record<string, unknown>, confirmedAt = Date.now()) {
  return {
    target: "pull:999",
    open: facts.state === "open",
    active: true,
    confirmedAt,
    facts: Object.fromEntries(
      Object.entries(facts).map(([name, value]) => [
        name,
        { value, version: 1, copiedAt: confirmedAt, confirmedAt },
      ]),
    ),
  };
}

/** The header the fixture's forge also gives: open, mergeable, at `HEAD` over `BASE`. */
const HEADER = {
  state: "open",
  merged: false,
  draft: false,
  head: HEAD,
  headRef: "feature/ENG-9999-probe",
  baseHead: BASE,
  baseRef: "develop",
  mergeable: true,
  mergeStateStatus: "clean",
  mergeableHead: HEAD,
  mergeableBase: BASE,
  pullReadIncomplete: false,
  commentsHeld: true,
};

/** The reviewer's run on `HEAD`, still in progress, as the copy keeps it. */
const RUNNING = {
  "check:1": {
    name: "AI review (shadow)",
    status: "in_progress",
    conclusion: null,
    head: HEAD,
    url: null,
    suite: "1",
    app: "example-review",
    title: null,
    summary: null,
    summaryGaveUp: false,
    startedAt: isoFromMs(Date.now() - 60_000),
    completedAt: null,
  },
};

/** The forge reads of the families the copy serves: the opening snapshot, the head's check runs and statuses, the reviews and the conversation. */
const SERVED_FAMILIES =
  /X-Drive-Pr-Caller: snapshot|\/check-runs|\/commits\/[0-9a-f]+\/status|\/pulls\/999\/reviews|\/issues\/999\/comments/;

const forgeReads = (args: string) =>
  lines(args).filter((line) => SERVED_FAMILIES.test(line));

/** The ledger's rows the drive wrote, by operation: the cost each counted. */
function ledger(homeDir: string): Map<string, number> {
  const report = ledgerReport({
    path: join(homeDir, ".local/state/jig/tracker/budget.sqlite"),
    since: 0,
  });
  const out = new Map<string, number>();
  for (const row of report.rows)
    out.set(row.operation, (out.get(row.operation) ?? 0) + row.cost);
  return out;
}

const probeExit = (
  r: Awaited<ReturnType<typeof waitingDrive>["run"]>,
  code: number,
) => expectSpawnExit({ ...r, stdout: JSON.stringify(r.json) }, code);

describe("drive-status.ts reads its waits from the hub's copy", () => {
  it("serves a wait for its reviewer with no forge read of the pull request, its checks, statuses or comments, under the watch credential, counted in the ledger", async () => {
    const hub = fakeHub(() => ({
      body: { targets: [copyOf({ ...HEADER, ...RUNNING })] },
    }));
    const homeDir = home(hub);
    const drive = waitingDrive(homeDir, ["--timeout", "5", "--interval", "1"]);
    const r = await drive.run;
    probeExit(r, 4);
    expect(r.state).toBe("AWAITING_REVIEWER");
    expect(r.json.ci).toBe("green");
    const reads = hub.calls("read");
    expect(reads.length).toBeGreaterThanOrEqual(1);
    for (const read of reads) {
      expect(read).toMatchObject({
        authorization: `Bearer ${WATCH_CREDENTIAL}`,
        body: {
          targets: [{ kind: "pull", repository: REPOSITORY, pull: 999 }],
        },
      });
      // The hub's active bound: ten minutes before the read.
      expect(
        Math.abs(Number(read.body.notOlderThan) - (read.at - 600_000)),
      ).toBeLessThan(5_000);
    }
    expect(forgeReads(drive.args)).toEqual([]);
    const counted = ledger(homeDir);
    expect(counted.get("drive-status hub evaluation served")).toBe(
      reads.length,
    );
    for (const family of ["pull", "checks", "statuses", "comments"])
      expect(counted.get(`drive-status hub read served ${family}`)).toBe(
        reads.length,
      );
  }, 60_000);

  it("serves a reviewer's stale review from the copy's reviews, with no forge read of them", async () => {
    const completed = Date.now() - 120_000;
    const hub = fakeHub(() => ({
      body: {
        targets: [
          copyOf({
            ...HEADER,
            "check:2": {
              name: "CodeRabbit",
              status: "completed",
              conclusion: "success",
              head: HEAD,
              url: null,
              suite: "2",
              app: "coderabbitai",
              title: "Review completed",
              summary: null,
              summaryGaveUp: false,
              startedAt: isoFromMs(completed - 60_000),
              completedAt: isoFromMs(completed),
            },
            // Its newest review, submitted after that run, is of the earlier head.
            "review:5": {
              state: "commented",
              author: "coderabbitai[bot]",
              commit: PREV,
              submittedAt: isoFromMs(completed + 30_000),
              body: "Actionable comments posted: 1",
            },
          }),
        ],
      },
    }));
    const homeDir = home(hub);
    const drive = waitingDrive(
      homeDir,
      ["--timeout", "4", "--interval", "1"],
      {},
      { DRIVE_PR_REVIEWER_APP: "coderabbitai" },
    );
    const r = await drive.run;
    probeExit(r, 4);
    expect(r.state).toBe("STALE_REVIEW");
    expect(forgeReads(drive.args)).toEqual([]);
    expect(
      ledger(homeDir).get("drive-status hub read served reviews"),
    ).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it("judges a failed reviewer check from the copy's summary: a gave-up summary ends the wait as the reviewer's failure, not a stale review", async () => {
    const completed = Date.now() - 120_000;
    const hub = fakeHub(() => ({
      body: {
        targets: [
          copyOf({
            ...HEADER,
            "check:2": {
              name: "AI review (shadow)",
              status: "completed",
              conclusion: "neutral",
              head: HEAD,
              url: null,
              suite: "2",
              app: "example-review",
              title: "Review failed",
              summary: "The reviewer failed and will not retry automatically.",
              summaryGaveUp: true,
              startedAt: isoFromMs(completed - 60_000),
              completedAt: isoFromMs(completed),
            },
            // The reviewer's newest sticky is of the earlier head: without the
            // check's gave-up summary, the wait would read as a stale review.
            "comment:5165287731": {
              author: "example-review[bot]",
              association: "NONE",
              body: stickyBody({ sha: PREV, backlog: false }),
              createdAt: isoFromMs(completed + 30_000),
              updatedAt: isoFromMs(completed + 30_000),
              url: "https://github.com/example-org/example-repo/pull/999#issuecomment-5165287731",
            },
          }),
        ],
      },
    }));
    const homeDir = home(hub);
    const { dir, stateDir } = writeFixture({
      threads: [],
      reviewedSha: PREV,
      checkRuns: [
        {
          name: "AI review (shadow)",
          status: "completed",
          conclusion: "neutral",
          app: "example-review",
          title: "Review failed",
          summary: "The reviewer failed and will not retry automatically.",
        },
        DORMANT_ARM,
      ],
    });
    // A counting waiting pass: a verdict that ends the drive needs the
    // replied-thread reconciliation sweep, which `--no-count` suppresses.
    const r = await probeIn(
      dir,
      stateDir,
      HEAD,
      ["--timeout", "4", "--interval", "1"],
      {
        once: false,
        env: {
          HOME: homeDir,
          USERPROFILE: homeDir,
          JIG_HOME: join(homeDir, ".jig"),
          JIG_GH_CACHE: "off",
          DRIVE_PR_STUB_GH_TIMES: join(dir, "poll-times.log"),
          DRIVE_PR_STUB_GH_LOG: join(dir, "gh-calls.log"),
          DRIVE_PR_STUB_GH_ARGS: join(dir, "gh-args.log"),
          DRIVE_PR_STATUS_MIN_INTERVAL: "1",
          JIG__REVIEW__REVIEWER_POLL_MAX_SECONDS: "600",
          DRIVE_PR_REVIEWER_APP: "example-review",
        },
      },
    );
    probeExit(r, 7);
    expect(r.state).toBe("REVIEWER_FAILED");
    // The verdict that ends the wait is gathered again from the forge.
    expect(
      ledger(homeDir).get("drive-status hub evaluation ends-wait"),
    ).toBeGreaterThanOrEqual(1);
    expect(
      ledger(homeDir).get("drive-status hub read served checks"),
    ).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it("reads the forge when the hub's copy is stale past the bound, held at its limits, absent, or not answered", async () => {
    const answers: Array<[string, () => { body: unknown } | undefined]> = [
      [
        "stale",
        () => ({
          body: {
            targets: [
              copyOf({ ...HEADER, ...RUNNING }, Date.now() - 11 * 60_000),
            ],
            failures: [
              { index: 0, code: "unreachable", cause: "refresh-late" },
            ],
          },
        }),
      ],
      [
        "incomplete",
        () => ({
          body: {
            targets: [
              copyOf({
                ...HEADER,
                ...RUNNING,
                pullReadIncomplete: "the check runs passed the page cap",
              }),
            ],
          },
        }),
      ],
      ["absent", () => ({ body: { targets: [null] } })],
      ["unanswered", () => undefined],
    ];
    for (const [why, answer] of answers) {
      const hub = fakeHub(answer);
      const homeDir = home(hub);
      const drive = waitingDrive(homeDir, [
        "--timeout",
        "3",
        "--interval",
        "1",
      ]);
      const r = await drive.run;
      probeExit(r, 4);
      expect({ why, state: r.state }).toEqual({
        why,
        state: "AWAITING_REVIEWER",
      });
      expect(hub.calls("read").length).toBeGreaterThanOrEqual(1);
      const forge = forgeReads(drive.args);
      expect({
        why,
        snapshot: forge.some((line) => line.includes("Caller: snapshot")),
      }).toEqual({ why, snapshot: true });
      expect({
        why,
        counted:
          (ledger(homeDir).get(`drive-status hub evaluation direct (${why})`) ??
            0) >= 1,
      }).toEqual({ why, counted: true });
      expect(r.stderr).toContain("reading #999 on the forge");
    }
  }, 120_000);

  it("reads the conversation on the forge when the copy does not hold it, and the rest from the copy", async () => {
    const { commentsHeld: _held, ...header } = HEADER;
    const hub = fakeHub(() => ({
      body: { targets: [copyOf({ ...header, ...RUNNING })] },
    }));
    const homeDir = home(hub);
    const drive = waitingDrive(homeDir, ["--timeout", "3", "--interval", "1"]);
    const r = await drive.run;
    probeExit(r, 4);
    expect(r.state).toBe("AWAITING_REVIEWER");
    const forge = forgeReads(drive.args);
    expect(forge.length).toBeGreaterThanOrEqual(1);
    expect(forge.every((line) => line.includes("/issues/999/comments"))).toBe(
      true,
    );
    expect(
      ledger(homeDir).get(
        "drive-status hub read direct comments (comments-not-held)",
      ),
    ).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it("never takes a verdict that ends the wait from the copy: a copy that says the pull request merged is read again on the forge, which says it is open", async () => {
    const hub = fakeHub(() => ({
      body: {
        targets: [
          copyOf({ ...HEADER, ...RUNNING, state: "closed", merged: true }),
        ],
      },
    }));
    const homeDir = home(hub);
    const drive = waitingDrive(homeDir, ["--timeout", "3", "--interval", "1"]);
    const r = await drive.run;
    probeExit(r, 4);
    expect(r.state).toBe("AWAITING_REVIEWER");
    expect(
      forgeReads(drive.args).some((line) => line.includes("Caller: snapshot")),
    ).toBe(true);
    expect(
      ledger(homeDir).get("drive-status hub evaluation ends-wait"),
    ).toBeGreaterThanOrEqual(1);
    expect(ledger(homeDir).get("drive-status hub evaluation served")).toBe(
      undefined,
    );
  }, 60_000);

  it("gathers a verdict that ends the wait from the forge: a converged head the copy serves is enumerated and confirmed there, its snapshot and still-on-head reads on the forge", async () => {
    // The copy holds a converged head whole: the reviewer's run completed
    // with its stamp for this head, nothing left to enumerate. A served
    // evaluation answers only a wait, so it stops where the work enumeration
    // begins, and the verdict is gathered again from the forge — which must
    // be observed reaching GitHub, the proof the design rests on.
    const stickyAt = isoFromMs(Date.now() - STALLED_MIN_AGE_SEC * 2 * 1000);
    const hub = fakeHub(() => ({
      body: {
        targets: [
          copyOf({
            ...HEADER,
            "check:1": {
              name: "AI review (shadow)",
              status: "completed",
              conclusion: "neutral",
              head: HEAD,
              url: null,
              suite: "1",
              app: "example-review",
              title: "Review completed",
              summary: null,
              summaryGaveUp: false,
              startedAt: isoFromMs(Date.now() - STALLED_MIN_AGE_SEC * 3 * 1000),
              completedAt: stickyAt,
            },
            "comment:5165287731": {
              author: "example-review[bot]",
              association: "NONE",
              body: stickyBody({ sha: HEAD, backlog: false }),
              createdAt: stickyAt,
              updatedAt: stickyAt,
              url: "https://github.com/example-org/example-repo/pull/999#issuecomment-5165287731",
            },
          }),
        ],
      },
    }));
    const homeDir = home(hub);
    const drive = waitingDrive(homeDir, ["--timeout", "4", "--interval", "1"], {
      threads: [],
      reviewedSha: HEAD,
      checkRuns: [REVIEWER_RUN, DORMANT_ARM],
    });
    const r = await drive.run;
    probeExit(r, 3);
    expect(r.state).toBe("CONVERGED");
    // The re-gather reached the forge: both the snapshot a verdict is built
    // on and the still-on-head re-read a terminal claim rests on landed on
    // `gh`, not the hub.
    const forge = lines(drive.args);
    expect(
      forge.some((line) => line.includes("X-Drive-Pr-Caller: snapshot")),
    ).toBe(true);
    expect(
      forge.some((line) => line.includes("X-Drive-Pr-Caller: still-on-head")),
    ).toBe(true);
    const counted = ledger(homeDir);
    expect(
      counted.get("drive-status hub evaluation ends-wait"),
    ).toBeGreaterThanOrEqual(1);
    expect(
      counted.get("drive-status hub read served pull"),
    ).toBeGreaterThanOrEqual(1);
    expect(counted.get("drive-status hub evaluation served")).toBe(undefined);
  }, 60_000);
});
