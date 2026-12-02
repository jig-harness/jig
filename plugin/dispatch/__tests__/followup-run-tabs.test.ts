/**
 * A merged pull request's follow-up held back by a run tab Jig left in its
 * workspace: `--apply` closes the tab its earlier runs recorded for the
 * pull request while that tab's shell is idle, reads the runtime again and
 * starts the follow-up, naming the tab in the receipt. A terminal Jig did
 * not record, a recorded tab whose shell runs a command and a process table
 * that does not read still hold it back, and the person's need stays.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordRunTab, type RunTab } from "../../shared/orca-tabs.ts";
import { processTable } from "../../shared/process-table.ts";
import { currentMs } from "../../shared/time.ts";
import { releaseHeldFollowups } from "../lib/followup-run-tabs.ts";
import { type PlanInput, planTick } from "../lib/plan.ts";
import { orcaCloseIdleTabs } from "../lib/runtime/orca-end-run.ts";
import type { SessionsReport, Workspace } from "../lib/runtime/port.ts";
import type { Action, MarkedPr, RepoReport } from "../lib/types.ts";
import type { TickReceipt } from "../receipts.ts";
import { mergedPr, SLUG, type World, world } from "./fixtures.ts";
import { account, machineFile } from "./launch-fixtures.ts";
import { applyTick, orcaCalls } from "./pickup-fixtures.ts";
import { planInput } from "./plan-input-fixtures.ts";

const HEAD = "feature/9-done";
const HANDLE = "term-left";
/** Orca's answer to a close it made. */
const CLOSED = JSON.stringify({
  ok: true,
  result: { close: { handle: "term-left" } },
});
const TITLE = "jig dispatch · rearm #9";
/** A run tab of another pull request in the same workspace, which nothing here closes. */
const OTHER = "term-other";

let current: World | null = null;
let shells: ChildProcess[] = [];
let scratch: string | null = null;
afterEach(() => {
  // Each stand-in leads its own process group, so its command goes with it.
  for (const shell of shells)
    if (shell.pid !== undefined) process.kill(-shell.pid, "SIGKILL");
  shells = [];
  if (current !== null) writeFileSync(join(current.dir, "claude-exit"), "");
  current?.close();
  current = null;
  if (scratch !== null) rmSync(scratch, { recursive: true, force: true });
  scratch = null;
});

/** A stand-in for a tab's login shell: idle, or running a command as its child. */
async function shell(busy: boolean): Promise<number> {
  const child = busy
    ? spawn("sh", ["-c", "sleep 600; true"], {
        stdio: "ignore",
        detached: true,
      })
    : spawn("sleep", ["600"], { stdio: "ignore", detached: true });
  shells.push(child);
  const pid = child.pid;
  if (pid === undefined) throw new Error("the stand-in shell did not start");
  const until = currentMs() + 20_000;
  for (;;) {
    const rows = (await processTable()) ?? [];
    const own = rows.find((r) => r.pid === pid);
    const settled =
      own !== undefined &&
      own.start !== "" &&
      (!busy || rows.some((r) => r.ppid === pid));
    if (settled) return pid;
    if (currentMs() > until)
      throw new Error(`the stand-in shell ${pid} is not in the process table`);
    await Bun.sleep(50);
  }
}

/** Record the tab `handle` for `subject` in `worktree`, as the opener of a run on it would. */
async function recorded(
  root: string,
  worktree: string,
  busy: boolean,
  handle = HANDLE,
  subject = "pr:9",
): Promise<RunTab> {
  const pid = await shell(busy);
  const done = await recordRunTab(
    {
      orca: "orca-ide",
      result: { terminal: { handle, tabId: "tab-9", processId: pid } },
      worktree,
      subject,
      title: TITLE,
    },
    { root, table: (sec) => processTable(sec), now: currentMs },
  );
  if (!("tab" in done)) throw new Error(done.unrecorded);
  return done.tab;
}

/** PR #9 merged, its workspace holding `terminals` terminals the runtime cannot report, one of them the run tab its earlier run left, beside an idle run tab of PR #10's. */
async function fixture(
  terminals: number,
  busy = false,
): Promise<{ w: World; ws: string; tabs: string }> {
  const w = world();
  current = w;
  w.setConfig(
    `issue_tracker:\n  adapter: github\n  github:\n    repository: ${SLUG}\ndispatch:\n  followup_command: /followup\n`,
  );
  w.setPrs("merged", [mergedPr(9, HEAD, "2026-10-31T12:00:00Z")]);
  w.setComments(9, []);
  const ws = join(w.root, "ws-9");
  mkdirSync(ws, { recursive: true });
  w.setWorkspaces([
    {
      branch: HEAD,
      linkedPR: 9,
      path: ws,
      unverifiableTerminalCount: terminals,
    },
  ]);
  machineFile(w, [account(w, "a", "a@example.com")], {}, ["followup"], {
    followup_since: "2026-10-30T00:00:00Z",
  });
  const tabs = join(w.dir, "orca-tabs");
  w.env.JIG_ORCA_TABS_DIR = tabs;
  writeFileSync(
    join(w.dir, "orca-terminal-paths.json"),
    JSON.stringify({ [HANDLE]: ws }),
  );
  await recorded(tabs, ws, busy);
  await recorded(tabs, ws, false, OTHER, "pr:10");
  return { w, ws, tabs };
}

const actions = (r: TickReceipt): Action[] => r.repos[0]?.actions ?? [];
const followups = (r: TickReceipt) =>
  (r.repos[0]?.launches ?? []).filter((l) => l.action === "followup");
const closes = (w: World) => orcaCalls(w, "terminal", "close");

/** The person's need for PR #9's follow-up, as the receipt carries it. */
const need = (r: TickReceipt) =>
  actions(r).find(
    (a) =>
      a.stage === "notify" &&
      a.target === "PR #9" &&
      a.cause === "needs-person",
  );

describe("a merged pull request's follow-up beside the run tab its earlier run left", () => {
  it("closes the recorded idle tab and starts the follow-up on that tick, naming the tab in the receipt", async () => {
    const { w, tabs } = await fixture(1);
    const receipt = await applyTick(w, false);
    expect(closes(w)).toEqual([expect.arrayContaining(["--terminal", HANDLE])]);
    expect(existsSync(join(tabs, `${HANDLE}.json`))).toBe(false);
    expect(existsSync(join(tabs, `${OTHER}.json`))).toBe(true);
    expect(need(receipt)).toBeUndefined();
    expect(followups(receipt)).toEqual([
      expect.objectContaining({
        target: "PR #9",
        outcome: "launched",
        detail: expect.stringContaining(`run tab ${HANDLE} (${TITLE}): closed`),
      }),
    ]);
    expect(
      actions(receipt).find((a) => a.stage === "followup")?.evidence.runTabs,
    ).toContain(HANDLE);
  }, 60_000);

  it("keeps the person's need, and starts nothing, beside a terminal Jig did not record", async () => {
    const { w } = await fixture(2);
    const receipt = await applyTick(w, false);
    // The idle tab Jig left is closed all the same; the other terminal holds the follow-up.
    expect(closes(w)).toHaveLength(1);
    expect(followups(receipt)).toEqual([]);
    expect(need(receipt)?.evidence).toMatchObject({
      runTabs: expect.stringContaining(`run tab ${HANDLE} (${TITLE}): closed`),
    });
  }, 60_000);

  it("leaves a recorded tab whose shell runs a command, and the follow-up held back", async () => {
    const { w, tabs } = await fixture(1, true);
    const receipt = await applyTick(w, false);
    expect(closes(w)).toEqual([]);
    expect(existsSync(join(tabs, `${HANDLE}.json`))).toBe(true);
    expect(followups(receipt)).toEqual([]);
    expect(need(receipt)?.evidence).toMatchObject({
      runTabs: expect.stringContaining(`run tab ${HANDLE} (${TITLE}): busy`),
    });
  }, 60_000);
});

describe("closing a merged pull request's run tabs, as --apply is handed its need", () => {
  const WS = "/work/merged-9";
  const merged: MarkedPr = {
    number: 9,
    url: `https://github.com/${SLUG}/pull/9`,
    title: "Pull request 9",
    head: HEAD,
    mergedAt: "2026-10-31T12:00:00Z",
    markers: [],
  };
  const workspace = (terminals: number): Workspace => ({
    id: "w-9",
    path: WS,
    branch: HEAD,
    items: ["#9"],
    prs: [9],
    agents: [],
    unverifiableTerminals: terminals,
    comment: "",
    unread: null,
    name: "",
  });
  const listed = (terminals: number): SessionsReport => ({
    ok: true,
    source: "test",
    workspaces: [workspace(terminals)],
  });
  const SHELL = {
    pid: 4242,
    ppid: 1,
    pgid: 4242,
    start: "Sun Nov  1 10:00:00 2026",
    stat: "S",
    args: "-zsh",
  };

  /** The plan's actions for PR #9 beside one unreportable terminal, as `--apply` is handed them. */
  function planned(): RepoReport {
    const plan = planTick(
      planInput(Date.parse("2026-11-01T12:00:00Z"), {
        merged: [merged],
        sessions: listed(1),
      } satisfies Partial<PlanInput>),
    );
    return { actions: plan.actions } as unknown as RepoReport;
  }

  /** Run tabs recorded in the workspace by handle and subject, each with the shell `SHELL` stands for. */
  function recordedTabs(tabs: Record<string, string>): string {
    scratch = mkdtempSync(join(tmpdir(), "followup-run-tabs-"));
    const root = join(scratch, "tabs");
    mkdirSync(root);
    for (const [handle, subject] of Object.entries(tabs)) {
      const tab: RunTab = {
        version: 1,
        handle,
        tabId: null,
        shellPid: SHELL.pid,
        shellStart: SHELL.start,
        worktree: WS,
        subject,
        title: TITLE,
        orca: "orca-ide",
        openedAt: "2026-11-01T10:00:00.000Z",
      };
      writeFileSync(join(root, `${handle}.json`), JSON.stringify(tab));
    }
    return root;
  }

  /** Release the planned need through the Orca closer, over `root`'s records and `table`; returns the handles Orca was asked to close. */
  async function release(
    report: RepoReport,
    root: string,
    table: () => Promise<(typeof SHELL)[] | null>,
    opts: {
      standsDown?: string | null;
      /** What the runtime reports once a tab closed, in place of a free workspace. */
      after?: SessionsReport;
      joined?: number[];
      /** What the runtime reports before any tab closes, in place of the plan's one terminal. */
      first?: SessionsReport;
      terminals?: number;
    } = {},
  ): Promise<string[]> {
    let terminals = opts.terminals ?? 1;
    const closed: string[] = [];
    await releaseHeldFollowups(
      report,
      async () => {
        if (opts.first !== undefined) return opts.first;
        if (terminals === 0 && opts.after !== undefined) return opts.after;
        const base = listed(terminals);
        return opts.joined === undefined || !base.ok
          ? base
          : {
              ...base,
              workspaces: base.workspaces.map((w) => ({
                ...w,
                prs: opts.joined ?? [],
              })),
            };
      },
      (subjects, path) =>
        orcaCloseIdleTabs({ subjects, worktree: path }, "orca-ide", 5_000, {
          root,
          orca: async (_command, args) => {
            closed.push(String(args[args.indexOf("--terminal") + 1]));
            terminals = 0;
            return { code: 0, stdout: CLOSED, stderr: "" };
          },
          table,
        }),
      () => null,
      {
        standsDown: async () => opts.standsDown ?? null,
        need: (launch, workspace, reason) => ({
          stage: "notify",
          target: launch.target,
          record: "forge",
          reason: `rebuilt: ${reason}`,
          evidence: { workspace },
          cause: "needs-person",
        }),
      },
    );
    return closed;
  }

  it("counts the tab as busy when the process table does not read: nothing is closed, and the need stays in the follow-up's place", async () => {
    const report = planned();
    const closed = await release(
      report,
      recordedTabs({ [HANDLE]: "pr:9" }),
      async () => null,
    );
    expect(closed).toEqual([]);
    expect(report.actions.filter((a) => a.stage === "followup")).toEqual([]);
    expect(report.actions).toEqual([
      expect.objectContaining({
        stage: "notify",
        target: "PR #9",
        cause: "needs-person",
        evidence: expect.objectContaining({
          runTabs: `run tab ${HANDLE} (${TITLE}): the process table did not read, so it counts as busy in ${WS}`,
        }),
      }),
    ]);
  });

  it("starts the follow-up in the need's place once the closed tab leaves the workspace free", async () => {
    const report = planned();
    const closed = await release(
      report,
      recordedTabs({ [HANDLE]: "pr:9" }),
      async () => [SHELL],
    );
    expect(closed).toEqual([HANDLE]);
    expect(report.actions).toEqual([
      expect.objectContaining({
        stage: "followup",
        target: "PR #9",
        evidence: expect.objectContaining({
          runTabs: `run tab ${HANDLE} (${TITLE}): closed in ${WS}`,
        }),
      }),
    ]);
  });

  it("closes the tab its pickup left under the item's subject, and never another pull request's", async () => {
    const report = planned();
    const closed = await release(
      report,
      recordedTabs({ "term-pickup": "item:#9", [OTHER]: "pr:10" }),
      async () => [SHELL],
    );
    expect(closed).toEqual(["term-pickup"]);
    expect(report.actions).toEqual([
      expect.objectContaining({ stage: "followup", target: "PR #9" }),
    ]);
  });

  it("closes no item's tab in a workspace joined to other pull requests too", async () => {
    const report = planned();
    const closed = await release(
      report,
      recordedTabs({ "term-pickup": "item:#9", [HANDLE]: "pr:9" }),
      async () => [SHELL],
      { joined: [9, 10] },
    );
    expect(closed).toEqual([HANDLE]);
  });

  it("closes nothing while a hold label or claim stands the follow-up down", async () => {
    const report = planned();
    const closed = await release(
      report,
      recordedTabs({ [HANDLE]: "pr:9" }),
      async () => [SHELL],
      { standsDown: "a person's hold label is on it now" },
    );
    expect(closed).toEqual([]);
    expect(report.actions).toEqual([
      expect.objectContaining({ stage: "notify", target: "PR #9" }),
    ]);
  });

  it("rebuilds the need from the read after closing when another workspace now holds the follow-up", async () => {
    const report = planned();
    const other: Workspace = {
      ...workspace(2),
      path: "/work/other",
      prs: [9],
    };
    const closed = await release(
      report,
      recordedTabs({ [HANDLE]: "pr:9" }),
      async () => [SHELL],
      { after: { ok: true, source: "test", workspaces: [other] } },
    );
    expect(closed).toEqual([HANDLE]);
    expect(report.actions).toEqual([
      expect.objectContaining({
        stage: "notify",
        reason: expect.stringContaining("rebuilt: workspace /work/other has 2"),
        evidence: expect.objectContaining({ workspace: "/work/other" }),
      }),
    ]);
  });

  it("starts the follow-up when the fresh read finds the workspace already free, with no tab to close", async () => {
    const report = planned();
    const closed = await release(
      report,
      recordedTabs({}),
      async () => [SHELL],
      {
        terminals: 0,
      },
    );
    expect(closed).toEqual([]);
    expect(report.actions).toEqual([
      expect.objectContaining({ stage: "followup", target: "PR #9" }),
    ]);
  });

  it("rebuilds the need when the fresh read names another workspace and no tab closes", async () => {
    const report = planned();
    const other: Workspace = { ...workspace(2), path: "/work/other", prs: [9] };
    const closed = await release(
      report,
      recordedTabs({}),
      async () => [SHELL],
      {
        first: { ok: true, source: "test", workspaces: [other] },
      },
    );
    expect(closed).toEqual([]);
    expect(report.actions).toEqual([
      expect.objectContaining({
        stage: "notify",
        evidence: expect.objectContaining({ workspace: "/work/other" }),
      }),
    ]);
  });
});
