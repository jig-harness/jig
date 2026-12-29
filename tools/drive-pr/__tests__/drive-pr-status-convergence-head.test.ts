/**
 * drive-pr suite: drive-status.ts: terminal states, drafts, conflicts and the measured false-convergence modes.
 * Shared fixtures and probes live in drive-pr-harness.ts.
 */

import { describe, expect, it, setDefaultTimeout } from "bun:test";

import { writeFileSync } from "node:fs";

import { join, delimiter } from "node:path";

import {
  SCRIPTS,
  type Fixture,
  HEAD,
  PREV,
  realHead,
  STICKY_ROUND,
  REVIEWER_RUN,
  DORMANT_ARM,
  binDir,
  writeFixture,
  probe,
  park,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";

import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";

import { writeState } from "./state-rows.ts";

useDrivePrSuite();

// These cases spawn drive-status through real subprocesses and stub forges.
// Measured on an idle machine, the slowest case takes about 0.5 s; a shared
// runner starved of CPU has taken process-heavy cases past 10 s and near the
// suite's 30s per-test default. This is the end-to-end budget the suite's
// other driver cases declare.
setDefaultTimeout(120_000);

describe("drive-status.ts refuses to converge — the measured false-convergence modes", () => {
  it("mode 12b: EVERY terminal return re-checks the head, not just CONVERGED", async () => {
    // The first version of this guard covered CONVERGED alone. HITL_PARKED is
    // also terminal, also stops drive.ts, and returns a few lines earlier — so
    // a parked drive could hand back against a head another actor had already
    // replaced, and the newer head would go unreviewed until a human looked.
    // Guarding per-site means remembering it again at the next terminal state
    // anyone adds, which is the class of guard this skill exists to mechanize.
    const { dir, stateDir } = writeFixture({
      threads: [{ id: "PRRT_parked", path: "a.ts", bot: true }],
      backlog: false,
      anchored: [".claude/agents/review-arbiter.md:31"],
      headMovesTo: PREV,
    });
    await park(stateDir, "PRRT_parked", "thread");
    const proc = Bun.spawn(
      scriptArgv(
        join(SCRIPTS, "drive-status.ts"),
        "999",
        "--json",
        "--once",
        "--head",
        HEAD,
      ),
      {
        env: {
          ...process.env,
          PATH: `${binDir}${delimiter}${process.env.PATH}`,
          DRIVE_PR_FIXTURES: dir,
          DRIVE_PR_STATE_DIR: stateDir,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [out, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    // Without the guard this is HITL_PARKED / 8 — terminal, on a stale head.
    expect(JSON.parse(out).state).toBe("HEAD_MOVED");
    expect(exitCode).toBe(4);
  });

  it("an unreadable PARKED set is indeterminate, not an empty one", async () => {
    // `|| true` here undid the fail-closed state reader one layer up: state
    // that becomes malformed after startup would report zero parked items, so
    // a thread a human parked reads as live work and the drive re-arms it.
    const { dir, stateDir } = writeFixture({
      threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
    });
    writeState(stateDir, "999", "not json at all");
    const proc = Bun.spawn(
      scriptArgv(
        join(SCRIPTS, "drive-status.ts"),
        "999",
        "--json",
        "--once",
        "--head",
        HEAD,
      ),
      {
        env: {
          ...process.env,
          PATH: `${binDir}${delimiter}${process.env.PATH}`,
          DRIVE_PR_FIXTURES: dir,
          DRIVE_PR_STATE_DIR: stateDir,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [out, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    expect(exitCode).toBe(1);
    const json = JSON.parse(out);
    expect(json.state).toBe("INDETERMINATE");
    // The REASON, not just the state. Malformed state also breaks the round-count
    // persist a few lines later, which reports the same exit and the same state —
    // so asserting only those lets this pass while the parked read still swallows
    // its error, which is precisely the defect.
    expect(json.reason).toContain("parked set");
  });

  it("reads EVERY page of legacy commit statuses before calling CI green", async () => {
    // A commit can carry more than one page of status contexts. Reading only
    // the first drops the rest from the verdict entirely, so a failing context
    // on page 2 leaves `ci_verdict: green` — and announce-merge-ready.ts, which
    // refuses on anything but exactly `green`, then tells a human every
    // non-reviewer check succeeded over one nobody looked at.
    const r = await probe({
      threads: [],
      statuses: [{ context: "page-1/ok", state: "success", description: "" }],
      statusesPage2: [
        { context: "page-2/broken", state: "failure", description: "" },
      ],
    });
    expect(r.json.ci).toContain("failing");
    expect(r.json.ci).toContain("page-2/broken");
  });

  it("an UNREADABLE commit-status API is unknown, not green", async () => {
    // A timeout or 403 must not read as "no legacy statuses exist".
    const r = await probe({ threads: [], statusesUnreadable: true });
    expect(String(r.json.ci)).toStartWith("unknown:");
  });

  it("two apps sharing a check NAME do not mask each other", async () => {
    // Grouping by name alone lets one app's newer success discard the other's
    // failure, and announce-merge-ready.ts then claims everything is green.
    const r = await probe({
      threads: [],
      checkRuns: [
        {
          name: "lint",
          status: "completed",
          conclusion: "success",
          app: "app-a",
          started: "2026-08-03T13:05:00Z",
        },
        {
          name: "lint",
          status: "completed",
          conclusion: "failure",
          app: "app-b",
          started: "2026-08-03T13:00:00Z",
        },
        REVIEWER_RUN,
      ],
    });
    expect(String(r.json.ci)).toStartWith("failing:");
    expect(String(r.json.ci)).toContain("lint");
  });

  it("a completed run with a NULL conclusion is pending, not green", async () => {
    // It matched neither the failing nor the pending predicate and so vanished
    // from the verdict entirely, leaving `green` over an indeterminate run.
    const r = await probe({
      threads: [],
      checkRuns: [
        {
          name: "flaky",
          status: "completed",
          conclusion: null,
          app: "github-actions",
        },
        REVIEWER_RUN,
      ],
    });
    expect(String(r.json.ci)).toStartWith("pending:");
    expect(String(r.json.ci)).toContain("flaky");
  });

  it("a QUEUED reviewer rerun is not superseded by the completed run it replaces", async () => {
    // A queued attempt has no `started_at`. Ordering on that timestamp sorted
    // it BEFORE the old completed run, so `last` picked the stale success and
    // declared CONVERGED while a fresh review was pending. Ordering is on the
    // monotonic run id instead — the queued rerun is listed first (newest) and
    // therefore carries the higher id.
    const r = await probe({
      threads: [],
      checkRuns: [
        { ...REVIEWER_RUN, status: "queued", conclusion: null, started: null },
        { ...REVIEWER_RUN, started: "2026-08-03T13:00:00Z" },
      ],
    });
    expect(r.state).toBe("AWAITING_REVIEWER");
    expect(r.exitCode).toBe(4);
  });

  it("a FAILING sibling check from the reviewer app still counts against CI", async () => {
    // Excluding the whole app from the verdict — rather than just the posting
    // review check — dropped its siblings entirely, so a failing one read green.
    const r = await probe({
      threads: [],
      checkRuns: [
        {
          name: "coverage telemetry",
          status: "completed",
          conclusion: "failure",
          app: "example-review",
        },
        REVIEWER_RUN,
      ],
    });
    expect(String(r.json.ci)).toStartWith("failing:");
    expect(String(r.json.ci)).toContain("coverage telemetry");
  });

  it("a sibling check from the reviewer APP does not attest that review completed", async () => {
    // The app slug alone is not an identity: an app may publish several checks
    // on one SHA. Only the named reviewer check counts.
    const r = await probe({
      threads: [],
      checkRuns: [
        {
          name: "coverage telemetry",
          status: "completed",
          conclusion: "success",
          app: "example-review",
        },
      ],
    });
    expect(r.state).toBe("AWAITING_REVIEWER");
  });

  it("judges the reviewer on its NEWEST run, not the API’s first-listed one", async () => {
    // A re-run superseding a failed attempt. Taking the array's `last` would
    // read the older FAILURE and report REVIEWER_FAILED on a clean re-review.
    const r = await probe({
      threads: [],
      checkRuns: [
        { ...REVIEWER_RUN, started: "2026-08-03T13:05:00Z" },
        {
          ...REVIEWER_RUN,
          conclusion: "failure",
          started: "2026-08-03T13:00:00Z",
        },
      ],
    });
    expect(r.state).toBe("CONVERGED");
  });

  it("still reports REVIEWER_FAILED when the NEWEST reviewer run failed", async () => {
    const r = await probe({
      threads: [],
      checkRuns: [
        {
          ...REVIEWER_RUN,
          conclusion: "failure",
          started: "2026-08-03T13:05:00Z",
        },
        { ...REVIEWER_RUN, started: "2026-08-03T13:00:00Z" },
      ],
    });
    expect(r.state).toBe("REVIEWER_FAILED");
    expect(r.exitCode).toBe(7);
  });

  it("an inline comment from an EARLIER round does not hide a new summary finding", async () => {
    // Anchoring is a per-round property. Matching against every inline comment
    // the PR ever received means one thread on `a.ts` in round 1 hides every
    // later summary-only finding on `a.ts`, permanently.
    const r = await probe({
      threads: [],
      backlog: false,
      anchored: [".claude/agents/review-arbiter.md"],
      anchoredRound: STICKY_ROUND - 1,
    });
    expect(r.state).toBe("ROUND_READY");
    expect((r.json.work as Record<string, unknown>).summaryUnaddressed).toBe(1);
  });

  it("a sticky with NO round marker anchors nothing, rather than anchoring everything", async () => {
    // With no round to scope by, admitting every inline comment the reviewer
    // ever posted lets a long-resolved comment at the same `path:line` consume
    // a current bullet — the live finding vanishes from `summaryUnaddressed`
    // while thread count reads zero, which is the false convergence reached
    // through the one input nobody controls. Fail closed: nothing anchors, so
    // the bullet stays open work.
    const r = await probe({
      threads: [],
      backlog: false,
      stickyRound: null,
      // An inline comment anchored EXACTLY to the bullet, which would cover it
      // if the historical set were still trusted.
      anchored: [".claude/agents/review-arbiter.md:31"],
      anchoredRound: 1,
    });
    expect(r.state).toBe("ROUND_READY");
    expect((r.json.work as Record<string, unknown>).summaryUnaddressed).toBe(1);
  });

  it("records the round for a ready head, and refuses to proceed when it cannot", async () => {
    // `|| true` here returned ROUND_READY having recorded nothing. Since the
    // per-process pass counter resets, every restart then granted another full
    // `--max-rounds` on a counter that never advanced.
    const { dir } = writeFixture({
      threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
    });
    // A regular FILE where the state dir belongs: `mkdir -p` cannot create it,
    // which is what an unwritable state dir looks like from here.
    const blocked = join(dir, "unwritable-state");
    writeFileSync(blocked, "not a directory");
    const proc = Bun.spawn(
      scriptArgv(
        join(SCRIPTS, "drive-status.ts"),
        "999",
        "--json",
        "--once",
        "--head",
        HEAD,
      ),
      {
        env: {
          ...process.env,
          PATH: `${binDir}${delimiter}${process.env.PATH}`,
          DRIVE_PR_FIXTURES: dir,
          DRIVE_PR_STATE_DIR: blocked,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [out, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    expect(exitCode).toBe(1);
    expect(JSON.parse(out).state).toBe("INDETERMINATE");
  });

  it("reads the reviewed-SHA witness only from the STICKY comment", async () => {
    // A non-sticky reviewer comment carrying a marker for an older head must
    // not override the real witness — the contract names the sticky.
    const r = await probe({
      threads: [],
      reviewedSha: HEAD,
      decoyReviewerComments: [`chatter\n<!-- ai-reviewed-sha: ${PREV} -->`],
    });
    expect(r.state).toBe("CONVERGED");
    expect((r.json.reviewer as Record<string, unknown>).reviewedSha).toBe(HEAD);
  });

  it("one anchored finding does not suppress a second finding on the SAME file", async () => {
    // Reducing anchoring to a set of PATHS meant a neighbour's thread hid this
    // finding entirely. The inline comment here is anchored to line 31; the
    // body bullet in the fixture is also line 31, so a line-99 anchor must NOT
    // cover it.
    const r = await probe({
      threads: [],
      backlog: false,
      anchored: [".claude/agents/review-arbiter.md:99"],
    });
    expect(r.state).toBe("ROUND_READY");
    expect((r.json.work as Record<string, unknown>).summaryUnaddressed).toBe(1);
  });

  it("an inline comment anchored to the finding DOES cover it", async () => {
    const r = await probe({
      threads: [],
      backlog: false,
      anchored: [".claude/agents/review-arbiter.md:31"],
    });
    expect(r.state).toBe("CONVERGED");
  });

  it("converges with only non-blocking wind-down backlog and reports what it skipped", async () => {
    const r = await probe({
      threads: [],
      backlog: "winddown-only",
      anchored: [".claude/agents/review-arbiter.md:31"],
    });
    expect(r.state).toBe("CONVERGED");
    expectSpawnExit({ ...r, stdout: JSON.stringify(r.json) }, 3);
    expect(r.json.work).toMatchObject({
      summaryUnaddressed: 0,
      summaryIgnoredBacklogKeys: ["b9a7a18089043564"],
    });
  });

  it("names a held entry the not-blocking section renders, which still counts as work", async () => {
    const r = await probe({
      threads: [],
      backlog: "held-not-blocking",
      anchored: [".claude/agents/review-arbiter.md:31"],
    });
    expect(r.state).toBe("ROUND_READY");
    expect(r.json.work).toMatchObject({
      summaryUnaddressed: 1,
      summaryUnaddressedKeys: ["c773d9fdb7974e6d"],
      summaryNotBlockingKeys: ["c773d9fdb7974e6d"],
    });
  });

  it("counts a declared shortfall even when wind-down backlog explains no blocking findings", async () => {
    const r = await probe({
      threads: [],
      backlog: "winddown-only",
      unanchoredSummary: 1,
      anchored: [".claude/agents/review-arbiter.md:31"],
    });
    expect(r.state).toBe("ROUND_READY");
    expect(r.json.work).toMatchObject({
      summaryUnaddressed: 1,
      summaryUnaddressedKeys: [expect.stringMatching(/^unaccounted-/)],
      summaryIgnoredBacklogKeys: ["b9a7a18089043564"],
    });
  });

  it("an addressed marker from an untrusted commenter does not permit convergence", async () => {
    const r = await probe({
      threads: [],
      backlog: true,
      anchored: [".claude/agents/review-arbiter.md"],
      addressed: ["c773d9fdb7974e6d"],
      addressedBy: "NONE",
    });
    expect(r.state).toBe("ROUND_READY");
    expect(r.json.work).toMatchObject({
      summaryUnaddressed: 1,
      summaryUnaddressedKeys: ["c773d9fdb7974e6d"],
      summaryIgnoredBacklogKeys: ["b9a7a18089043564"],
    });
  });

  it("a blocking backlog fix marker at the reviewed head permits convergence", async () => {
    const head = await realHead();
    const r = await probe({
      threads: [],
      backlog: true,
      anchored: [".claude/agents/review-arbiter.md"],
      head,
      reviewedSha: head,
      fixDependentAddressed: [{ fingerprint: "c773d9fdb7974e6d", sha: head }],
    });
    expect(r.state).toBe("CONVERGED");
    expect(r.json.work).toMatchObject({ summaryUnaddressed: 0 });
  });

  it("reports re-detected and carried-forward backlog evidence without letting an old fix answer hide a current re-detection", async () => {
    const r = await probe({
      threads: [],
      backlogEntries: [
        {
          fingerprint: "redetected-current",
          path: "AGENTS.md",
          line: null,
          severity: "medium",
          dimension: "correctness",
          category: "drift",
          comment: "The current head still has this problem.",
          redetection: "re-detected",
          lastConfirmedSha: HEAD,
          blocking: true,
        },
        {
          fingerprint: "carried-unverified",
          path: "AGENTS.md",
          line: null,
          severity: "low",
          dimension: "maintainability",
          category: "drift",
          comment: "This older entry has not been checked again.",
          redetection: "carried-forward",
          lastConfirmedSha: PREV,
          blocking: true,
        },
      ],
      anchored: [".claude/agents/review-arbiter.md:31"],
      fixDependentAddressed: [{ fingerprint: "redetected-current", sha: HEAD }],
    });
    expect(r.state).toBe("ROUND_READY");
    expect(r.json.work).toMatchObject({
      summaryUnaddressedKeys: ["carried-unverified", "redetected-current"],
      summaryRedetectedKeys: ["redetected-current"],
      summaryCarriedForwardUnverifiedKeys: ["carried-unverified"],
      summaryCarriedForwardVerifiedFixedKeys: [],
      summaryDeferredKeys: [],
    });
  });

  it("emits only current-head, unparked carried work for one uncounted verification pass", async () => {
    const fixture = {
      threads: [],
      backlogEntries: [
        {
          fingerprint: "carry-verify",
          path: "AGENTS.md",
          line: null,
          severity: "low",
          dimension: "maintainability",
          category: "drift",
          comment: "This entry needs a current-tree check.",
          redetection: "carried-forward",
          lastConfirmedSha: PREV,
          blocking: true,
        },
      ],
      anchored: [".claude/agents/review-arbiter.md:31"],
    } satisfies Fixture;
    const first = await probe(fixture, ["--backlog-verify"]);
    expectSpawnExit({ ...first, stdout: JSON.stringify(first.json) }, 0);
    expect(
      (first.json.work as Record<string, unknown>).backlogVerification,
    ).toEqual({
      head: HEAD,
      keys: ["carry-verify"],
    });

    const repeated = await probe(fixture, [
      "--backlog-verify",
      "--backlog-verify-after",
      HEAD,
    ]);
    expectSpawnExit({ ...repeated, stdout: JSON.stringify(repeated.json) }, 0);
    expect(
      (repeated.json.work as Record<string, unknown>).backlogVerification,
    ).toBeNull();
  });

  it("reports a carried-forward current-head fix answer separately from live work", async () => {
    const head = await realHead();
    const fixture = {
      threads: [],
      head,
      reviewedSha: head,
      backlogEntries: [
        {
          fingerprint: "carried-fixed",
          path: "AGENTS.md",
          line: null,
          severity: "medium",
          dimension: "correctness",
          category: "drift",
          comment: "The earlier fix is present at this head.",
          redetection: "carried-forward",
          lastConfirmedSha: PREV,
          blocking: true,
        },
      ],
      anchored: [".claude/agents/review-arbiter.md:31"],
    } satisfies Fixture;
    const before = await probe(fixture);
    expect(before.state).toBe("ROUND_READY");
    const r = await probe({
      ...fixture,
      fixDependentAddressed: [{ fingerprint: "carried-fixed", sha: head }],
    });
    expect(r.state).toBe("CONVERGED");
    expect((r.json.head as Record<string, unknown>).api).toBe(
      (before.json.head as Record<string, unknown>).api,
    );
    expect(r.json.work).toMatchObject({
      summaryUnaddressed: 0,
      summaryRedetectedKeys: [],
      summaryCarriedForwardUnverifiedKeys: [],
      summaryCarriedForwardVerifiedFixedKeys: ["carried-fixed"],
      summaryDeferredKeys: [],
    });
  });

  it("keeps a deferred backlog answer settled when the reviewer re-emits it", async () => {
    const fixture = {
      threads: [],
      backlogEntries: [
        {
          fingerprint: "deferred-reemitted",
          path: "AGENTS.md",
          line: null,
          severity: "medium",
          dimension: "correctness",
          category: "drift",
          comment: "This is tracked in the linked follow-up issue.",
          redetection: "re-detected",
          lastConfirmedSha: HEAD,
          blocking: true,
        },
      ],
      anchored: [".claude/agents/review-arbiter.md:31"],
      durableAddressed: [
        { fingerprint: "deferred-reemitted", outcome: "deferred" },
      ],
    } satisfies Fixture;
    expect((await probe(fixture)).state).toBe("CONVERGED");
    const laterHead = await realHead();
    const r = await probe({
      ...fixture,
      head: laterHead,
      reviewedSha: laterHead,
      backlogEntries: fixture.backlogEntries.map((entry) => ({
        ...entry,
        lastConfirmedSha: laterHead,
      })),
    });
    expect(r.state).toBe("CONVERGED");
    expect(r.json.work).toMatchObject({
      summaryUnaddressed: 0,
      summaryDeferredKeys: ["deferred-reemitted"],
    });
  });

  it("no marker at all falls back to the check-run, and SAYS the witness is weaker", async () => {
    // The fallback survives for a ROUND: evidence of live work is positive
    // there, so a weak SHA witness costs nothing.
    const r = await probe({
      threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
      reviewedSha: null,
    });
    expect(r.state).toBe("ROUND_READY");
    expect((r.json.reviewer as Record<string, unknown>).reviewedShaSource).toBe(
      "check-run",
    );
  });

  it("mode 7: a completed reviewer that published NO sticky cannot converge", async () => {
    // Both zeroes convergence rests on are read out of the sticky comment's
    // neighbourhood — summary-findings.ts reads a missing sticky as zero
    // findings, and a review that posted nothing leaves zero threads. So a
    // completed check-run with no published sticky makes "nothing left to say"
    // and "nothing was ever said" the same observation, and the weaker witness
    // cannot tell them apart.
    const r = await probe({ threads: [], reviewedSha: null });
    expect(r.state).toBe("AWAITING_REVIEWER");
    expect(r.exitCode).toBe(4);
  });

  it("mode 8: a reviewer-app sibling whose NAME merely contains the pattern does not attest", async () => {
    // The (app, name) pair only splits siblings if the name half is anchored.
    // Unanchored it is a substring match, so `AI review telemetry` from the
    // reviewer's own app rejoins the set the pair exists to exclude — and the
    // newest-run reduction then lets its success stand in for a posting check
    // that never ran.
    const r = await probe({
      threads: [],
      reviewedSha: HEAD,
      checkRuns: [
        {
          name: "AI review telemetry",
          status: "completed",
          conclusion: "success",
          app: "example-review",
        },
        DORMANT_ARM,
      ],
    });
    expect(r.state).toBe("AWAITING_REVIEWER");
    expect(r.exitCode).toBe(4);
  });
});
