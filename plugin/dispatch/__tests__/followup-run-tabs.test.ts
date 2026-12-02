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

let current: World | null = null;
let shells: ChildProcess[] = [];
let scratch: string | null = null;
afterEach(() => {
  for (const shell of shells) shell.kill("SIGKILL");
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
    ? spawn("sh", ["-c", "sleep 600; true"], { stdio: "ignore" })
    : spawn("sleep", ["600"], { stdio: "ignore" });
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

/** Record the tab `handle` for PR #9 in `worktree`, as the opener of a run on it would. */
async function recorded(
  root: string,
  worktree: string,
  busy: boolean,
): Promise<RunTab> {
  const pid = await shell(busy);
  const done = await recordRunTab(
    {
      orca: "orca-ide",
      result: { terminal: { handle: HANDLE, tabId: "tab-9", processId: pid } },
      worktree,
      subject: "pr:9",
      title: TITLE,
    },
    { root, table: (sec) => processTable(sec), now: currentMs },
  );
  if (!("tab" in done)) throw new Error(done.unrecorded);
  return done.tab;
}

/** PR #9 merged, its workspace holding `terminals` terminals the runtime cannot report, one of them the run tab its earlier run left. */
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

describe("closing a merged pull request's run tabs, when the process table does not read", () => {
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
    items: [],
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

  /** A run tab recorded for PR #9 in the workspace, with a shell nothing checks. */
  function tabsWithOne(): string {
    scratch = mkdtempSync(join(tmpdir(), "followup-run-tabs-"));
    const root = join(scratch, "tabs");
    mkdirSync(root);
    const tab: RunTab = {
      version: 1,
      handle: HANDLE,
      tabId: null,
      shellPid: 4242,
      shellStart: "Sun Nov  1 10:00:00 2026",
      worktree: WS,
      subject: "pr:9",
      title: TITLE,
      orca: "orca-ide",
      openedAt: "2026-11-01T10:00:00.000Z",
    };
    writeFileSync(join(root, `${HANDLE}.json`), JSON.stringify(tab));
    return root;
  }

  it("counts the tab as busy: nothing is closed, and the need stays in the follow-up's place", async () => {
    const root = tabsWithOne();
    const report = planned();
    const orca: string[][] = [];
    await releaseHeldFollowups(
      report,
      async () => listed(1),
      (subject, path) =>
        orcaCloseIdleTabs({ subject, worktree: path }, "orca-ide", 5_000, {
          root,
          orca: async (_command, args) => {
            orca.push(args);
            return { code: 0, stdout: CLOSED, stderr: "" };
          },
          table: async () => null,
        }),
      () => null,
    );
    expect(orca).toEqual([]);
    expect(report.actions.filter((a) => a.stage === "followup")).toEqual([]);
    expect(report.actions).toEqual([
      expect.objectContaining({
        stage: "notify",
        target: "PR #9",
        cause: "needs-person",
        evidence: expect.objectContaining({
          runTabs: `run tab ${HANDLE} (${TITLE}): busy in ${WS}`,
        }),
      }),
    ]);
  });

  it("starts the follow-up in the need's place once the closed tab leaves the workspace free", async () => {
    const root = tabsWithOne();
    const report = planned();
    let terminals = 1;
    await releaseHeldFollowups(
      report,
      async () => listed(terminals),
      (subject, path) =>
        orcaCloseIdleTabs({ subject, worktree: path }, "orca-ide", 5_000, {
          root,
          orca: async () => {
            terminals = 0;
            return { code: 0, stdout: CLOSED, stderr: "" };
          },
          table: async () => [
            {
              pid: 4242,
              ppid: 1,
              pgid: 4242,
              start: "Sun Nov  1 10:00:00 2026",
              stat: "S",
              args: "-zsh",
            },
          ],
        }),
      () => null,
    );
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
});
