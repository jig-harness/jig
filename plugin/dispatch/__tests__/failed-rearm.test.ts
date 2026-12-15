/**
 * dispatch --apply: a re-arm that failed without moving its ledger is not
 * started again at the same pull request head, branch head and ledger
 * generation; it is notified once, naming the recovery when the pull request
 * is behind its branch, and re-armed once either head or the ledger moves.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import type { ClosingReport } from "../../shared/closing-report.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { recordReport } from "../lib/closing-report-store.ts";
import { readEnded, recordExit } from "../lib/launches.ts";
import { readRows } from "../lib/log.ts";
import { statePath } from "../lib/state.ts";
import type { TickReceipt } from "../receipts.ts";
import {
  BASE_SHA,
  HEAD_SHA,
  ledgerComment,
  openPr,
  SLUG,
  stoppedLedger,
  type World,
  world,
} from "./fixtures.ts";
import {
  account,
  dispatchState,
  driveRuns,
  earlierRecord,
  exitWritten,
  machineFile,
  waitFor,
} from "./launch-fixtures.ts";
import { withOrigin } from "./pickup-fixtures.ts";

const HEAD = "feature/7-attach";

let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

/** A drive of PR #7 stopped `NOT_SETTLED`, whose every re-arm exits `INDETERMINATE` without moving its ledger; its branch's head is `branch`. */
function fixture(branch: string): World {
  const w = world();
  current = w;
  w.setConfig(
    `issue_tracker:\n  adapter: github\n  github:\n    repository: ${SLUG}\ndispatch:\n  renotify_after: 1h\n`,
  );
  withOrigin(w);
  w.setPrs("open", [openPr(7, HEAD)]);
  w.setComments(7, [
    ledgerComment(701, stoppedLedger(7, DRIVE_EXIT.NOT_SETTLED)),
  ]);
  w.setBaseHead(branch);
  const ws = join(w.root, "ws-7");
  mkdirSync(ws, { recursive: true });
  w.setWorkspaces([{ branch: HEAD, linkedPR: 7, path: ws }]);
  writeFileSync(join(w.dir, "drive-exit"), String(DRIVE_EXIT.INDETERMINATE));
  machineFile(w, [account(w, "a", "a@example.com")], {}, ["rearm", "notify"]);
  return w;
}

async function tick(w: World): Promise<TickReceipt> {
  const r = await w.dispatch(["--apply", "--json"]);
  expectSpawnExit(r, 0);
  return JSON.parse(r.stdout) as TickReceipt;
}

/** A tick that re-arms PR #7, waited on until the re-arm's exit is recorded. */
async function rearmed(w: World): Promise<TickReceipt> {
  const receipt = await tick(w);
  const launch = receipt.repos[0]?.launches?.[0];
  expect(launch).toMatchObject({ action: "rearm", outcome: "launched" });
  await waitFor("the re-arm's exit", () =>
    exitWritten(w, launch?.record ?? ""),
  );
  return receipt;
}

/** Every notice's suppression record, as if it was sent two hours ago: past `renotify_after`. */
function sentLongAgo(w: World): void {
  const db = new Database(statePath(dispatchState(w)));
  try {
    const at = new Date(Date.now() - 2 * 3_600_000).toISOString();
    db.query("UPDATE notices SET at = ?, sent_at = ?").run(at, at);
  } finally {
    db.close();
  }
}

/** Mark the notices workspace read, so a cause due again would be sent rather than appended. */
function readNotices(w: World, path: string | null | undefined): void {
  const file = join(w.dir, "orca-ps.json");
  const ps = JSON.parse(readFileSync(file, "utf8")) as {
    worktrees: Array<{ path: string; unread: boolean }>;
  };
  for (const row of ps.worktrees) if (row.path === path) row.unread = false;
  writeFileSync(file, JSON.stringify(ps));
}

describe("a failed re-arm", () => {
  it("re-arms exit 1 when the launch that wrote the stop reported a tool failure", async () => {
    const w = fixture(HEAD_SHA);
    const exit = DRIVE_EXIT.INDETERMINATE;
    const ledger = stoppedLedger(7, exit);
    w.setComments(7, [ledgerComment(701, ledger)]);
    const old = earlierRecord(w, { id: "earlier-tool-stop", account: "a" });
    const ended = { at: ledger.driver.heartbeat, code: exit, signal: null };
    recordExit(old.id, ended, dispatchState(w));
    const report: ClosingReport = {
      schema: "closing-report/v1",
      concluded:
        "A tool stopped the drive before the pull request was settled.",
      suggested_next: { step: "Re-arm the drive.", owner: "line" },
      cause: "tool-failed",
      retry_safe: true,
    };
    recordReport(old.id, report, "driver", dispatchState(w));

    const receipt = await rearmed(w);
    expect(
      receipt.repos[0]?.actions.filter((a) => a.target === "PR #7"),
    ).toMatchObject([
      { stage: "rearm", reason: expect.stringContaining("re-armable") },
    ]);

    const launched = receipt.repos[0]?.launches[0]?.record ?? "";
    const last = readEnded(launched, dispatchState(w));
    if (last?.state.kind !== "ended")
      throw new Error("re-arm exit was missing");
    const { at } = last.state.exit;
    recordReport(launched, report, "driver", dispatchState(w));
    w.setComments(7, [
      ledgerComment(701, {
        ...ledger,
        generation: ledger.generation + 1,
        driver: { ...ledger.driver, heartbeat: at },
      }),
    ]);

    const repeated = await tick(w);
    expect(repeated.repos[0]?.actions).toMatchObject([
      {
        stage: "notify",
        cause: "needs-person",
        reason: expect.stringContaining("automatic re-arm already ran"),
      },
    ]);
    expect(repeated.repos[0]?.launches).toEqual([]);

    w.setPrs("open", [openPr(7, HEAD, { headRefOid: BASE_SHA })]);
    const planned = await w.dispatch(["--json"]);
    expectSpawnExit(planned, 0);
    const afterHeadChange = JSON.parse(planned.stdout) as TickReceipt;
    expect(afterHeadChange.repos[0]?.actions).toMatchObject([
      { stage: "rearm", reason: expect.stringContaining("re-armable") },
    ]);
  }, 120_000);

  it("re-arms an isolated transient provider transport reset while its budget is unspent", async () => {
    const w = fixture(HEAD_SHA);
    writeFileSync(
      join(w.dir, "drive-stderr"),
      '{"type":"error","error":{"type":"unknown","message":"Transport: ECONNRESET: The socket connection was closed unexpectedly"}}\n',
    );
    await rearmed(w);
    const second = await tick(w);
    expect(
      second.repos[0]?.actions.filter((action) => action.stage === "notify"),
    ).toEqual([]);
    expect(second.repos[0]?.launches).toMatchObject([
      { action: "rearm", outcome: "launched" },
    ]);
    expect(second.repos[0]?.notifications ?? []).toEqual([]);
    await waitFor("the second re-arm's run", () => driveRuns(w).length === 2);
  }, 120_000);

  it("holds as needs-person once the transport retry budget was spent", async () => {
    const w = fixture(HEAD_SHA);
    writeFileSync(
      join(w.dir, "drive-stderr"),
      [
        'API Error: 502 {"status":502,"transport":"ECONNRESET","error":{"type":"jig_upstream_error","message":"Jig could not reach provider host"}}',
        "  The provider transport retry budget is spent (2, drive.pass_transport_retries; 2 restart(s) already taken by this drive): stopping.",
        "",
      ].join("\n"),
    );
    await rearmed(w);
    const second = await tick(w);
    expect(second.repos[0]?.launches).toEqual([]);
    expect(second.repos[0]?.actions).toMatchObject([
      { stage: "notify", cause: "needs-person" },
    ]);
  }, 120_000);

  it("keeps an account refusal with a transport line as existing needs-person behavior", async () => {
    const w = fixture(HEAD_SHA);
    writeFileSync(
      join(w.dir, "drive-stderr"),
      [
        "API Error: 429 Too Many Requests",
        "Transport: ECONNRESET: The socket connection was closed unexpectedly",
        "",
      ].join("\n"),
    );
    await rearmed(w);
    const second = await tick(w);
    expect(second.repos[0]?.launches).toEqual([]);
    expect(second.repos[0]?.actions).toMatchObject([
      { stage: "notify", cause: "needs-person" },
    ]);
  }, 120_000);

  it("of a pull request behind its branch is held, notified once with both heads and the recovery", async () => {
    const w = fixture(BASE_SHA);
    const probe = {
      code: DRIVE_EXIT.INDETERMINATE,
      state: "INDETERMINATE",
      reason: "cannot read the current review state",
    };
    writeFileSync(
      join(w.dir, "drive-stderr"),
      `drive.ts: status probe stopped: ${JSON.stringify(probe)}\n`,
    );
    await rearmed(w);

    const second = await tick(w);
    const repo = second.repos[0];
    expect(repo?.launches).toEqual([]);
    expect(driveRuns(w)).toHaveLength(1);
    const [action] = repo?.actions ?? [];
    expect(action).toMatchObject({
      stage: "notify",
      target: "PR #7",
      cause: "needs-person",
    });
    expect(action?.reason).toContain(
      `PR #7 is behind its branch '${HEAD}' (the pull request's head is ${HEAD_SHA.slice(0, 12)}, the branch's ${BASE_SHA.slice(0, 12)})`,
    );
    expect(action?.evidence).toMatchObject({
      rearmExit: DRIVE_EXIT.INDETERMINATE,
      prHead: HEAD_SHA,
      branchHead: BASE_SHA,
    });
    const text = action?.notice?.text ?? "";
    expect(text).toContain(HEAD_SHA);
    expect(text).toContain(BASE_SHA);
    expect(text).toContain(probe.reason);
    expect(text).toContain("Close and reopen the pull request");
    expect(repo?.notifications).toMatchObject([
      { cause: "needs-person", outcome: "sent" },
    ]);

    readNotices(w, repo?.notifications?.[0]?.workspace);
    sentLongAgo(w);
    const third = await tick(w);
    expect(third.repos[0]?.launches).toEqual([]);
    expect(third.repos[0]?.notifications).toMatchObject([
      { cause: "needs-person", outcome: "suppressed" },
    ]);
    expect(driveRuns(w)).toHaveLength(1);
  }, 120_000);

  it("at heads that agree is held and names its exit, without the reopen", async () => {
    const w = fixture(HEAD_SHA);
    await rearmed(w);

    const second = await tick(w);
    expect(second.repos[0]?.launches).toEqual([]);
    const [action] = second.repos[0]?.actions ?? [];
    expect(action).toMatchObject({ stage: "notify", cause: "needs-person" });
    expect(action?.reason).toContain(
      `ended ${DRIVE_EXIT.INDETERMINATE} without moving its ledger`,
    );
    expect(action?.notice?.text).toContain(
      "until the pull request's head, its branch's head or the ledger's generation changes",
    );
    expect(action?.notice?.text).not.toContain("Close and reopen");
  }, 120_000);

  it.each([
    [
      "read",
      "INDETERMINATE",
      "cannot enumerate review threads on #7",
      "read failed",
      "environment",
    ],
    [
      "tool",
      "FINAL_CI_FAILURE",
      "ci-hold.ts final-ready: could not start",
      "tool failed",
      "tool-failed",
    ],
  ] as const)(
    "keeps a %s failure in the re-arm outcome and need",
    async (failure, state, reason, cls, cause) => {
      const w = fixture(HEAD_SHA);
      const probe = {
        code: DRIVE_EXIT.INDETERMINATE,
        state,
        failure,
        reason,
      };
      writeFileSync(
        join(w.dir, "drive-stderr"),
        `drive.ts: status probe stopped: ${JSON.stringify(probe)}\n`,
      );
      await rearmed(w);

      const second = await tick(w);
      const [need] = second.repos[0]?.actions ?? [];
      expect(need?.notice?.text).toContain(probe.reason);
      const row = readRows(undefined, undefined, dispatchState(w)).find(
        (entry) => entry.kind === "ended",
      );
      expect(row).toMatchObject({
        class: cls,
        by: "wrapper",
        concluded: expect.stringContaining(probe.reason),
        cause,
      });
      expect(row?.reason).toContain(`${probe.state}: ${probe.reason}`);
      expect(JSON.stringify(row)).not.toContain("no handoff was recorded");

      const asked = await w.dispatch(
        ["ask", `drive@${SLUG}#7`],
        fileURLToPath(new URL("../../jig.ts", import.meta.url)),
      );
      expectSpawnExit(asked, 0);
      expect(
        asked.stdout.split("\n").find((line) => line.includes("last.run")),
      ).toContain(probe.reason);
    },
    120_000,
  );

  const changes: Array<[string, (w: World) => void]> = [
    [
      "the pull request's head changes",
      (w) => w.setPrs("open", [openPr(7, HEAD, { headRefOid: BASE_SHA })]),
    ],
    ["the branch's head changes", (w) => w.setBaseHead("d".repeat(40))],
    [
      "the ledger's generation changes",
      (w) =>
        w.setComments(7, [
          ledgerComment(
            701,
            stoppedLedger(7, DRIVE_EXIT.NOT_SETTLED, { generation: 4 }),
          ),
        ]),
    ],
    ["its branch's head does not read", (w) => w.setBaseHead(null)],
  ];
  it.each(changes)(
    "is re-armed again when %s",
    async (_what, change) => {
      const w = fixture(BASE_SHA);
      await rearmed(w);
      const held = await tick(w);
      expect(held.repos[0]?.launches).toEqual([]);
      change(w);
      await rearmed(w);
      expect(driveRuns(w)).toHaveLength(2);
    },
    120_000,
  );
});
