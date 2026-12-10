/**
 * The need a merged pull request's follow-up raises when a joined workspace
 * holds terminals the runtime cannot report carries a decision a person
 * answers with `jig send`: choosing to start the follow-up records a waiver
 * for that pull request and workspace, and the next tick's follow-up starts
 * under its usual checks, never beside an agent the runtime reports working
 * and never for another workspace or pull request.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok } from "../../shared/outcome.ts";
import type { CommentLike } from "../../skills/drive-pr/scripts/lib/answer-forms.ts";
import { holding } from "../lib/holding.ts";
import {
  readTerminalWaivers,
  recordTerminalWaiver,
  waivedFor,
} from "../lib/followup-waivers.ts";
import { stationContextOf, stationDecision } from "../lib/line-station.ts";
import { type PlanInput, planTick } from "../lib/plan.ts";
import type { SessionsReport, Workspace } from "../lib/runtime/port.ts";
import { settleStationAnswers } from "../lib/station-answers.ts";
import { stationPorts, type StationInputs } from "../lib/station-ports.ts";
import { closeStateDb } from "../lib/state.ts";
import type { Action, DispatchSection, MarkedPr } from "../lib/types.ts";
import { DEFAULT_LABELS } from "../lib/labels.ts";
import type { SharedContext } from "../lib/shared-launches.ts";
import { SLUG } from "./fixtures.ts";
import { report } from "./line-fixtures.ts";
import { planInput } from "./plan-input-fixtures.ts";

const NOW = Date.parse("2026-11-23T13:37:00Z");
const WORKSPACE = "/work/merged-5";
const CONTEXT = stationContextOf(SLUG, { tracker: { adapter: "github" } });
const START = "Ignore the terminals: start the follow-up";

const merged = (number: number): MarkedPr => ({
  number,
  url: `https://github.com/${SLUG}/pull/${number}`,
  title: `Pull request ${number}`,
  head: `feature/${number}`,
  mergedAt: "2026-11-22T09:00:00Z",
  markers: [],
});

function workspace(over: Partial<Workspace> = {}): Workspace {
  return {
    id: "w-5",
    path: WORKSPACE,
    branch: "feature/5",
    items: [],
    prs: [5],
    agents: [],
    unverifiableTerminals: 2,
    comment: "",
    unread: null,
    name: "",
    ...over,
  };
}

const listed = (...workspaces: Workspace[]): SessionsReport => ({
  ok: true,
  source: "test",
  workspaces,
});

const plan = (
  sessions: SessionsReport,
  over: Partial<PlanInput> = {},
  prs: MarkedPr[] = [merged(5)],
) => planTick(planInput(NOW, { merged: prs, sessions, ...over }));

type Need = Action & { cause: "needs-person" };

function needOf(sessions: SessionsReport, prs?: MarkedPr[]): Need {
  const need = plan(sessions, {}, prs).actions.find(
    (a) => a.stage === "notify" && a.target === "PR #5",
  );
  if (need === undefined) throw new TypeError("no need was raised");
  return need as Need;
}

let roots: string[] = [];
afterEach(() => {
  for (const root of roots) {
    closeStateDb(root);
    rmSync(root, { recursive: true, force: true });
  }
  roots = [];
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "followup-waiver-"));
  roots.push(dir);
  return dir;
}

function stationInputs(dir: string): StationInputs {
  return {
    repo: { path: "/srv/work/web", slug: SLUG, defaultBranch: "main" },
    enabled: new Set(["followup"]),
    section: {
      states: ["todo"],
      labels: { ...DEFAULT_LABELS, enabled: false },
    } as unknown as DispatchSection,
    shared: {
      records: { list: async () => ok([]) },
    } as unknown as SharedContext,
    login: "drive-bot",
    tracker: null,
    issueRepository: SLUG,
    links: { itemsOf: () => null, prsOf: () => [] },
    sessions: async () => listed(workspace()),
    root: dir,
  };
}

function said(body: string): CommentLike {
  return {
    author: "maintainer",
    association: "OWNER",
    authorRepositoryWriter: true,
    at: "2026-11-23T14:00:00Z",
    editedAt: null,
    url: `https://github.com/${SLUG}/pull/5#issuecomment-9`,
    body,
  };
}

/** Answer the need `action` with `option` and settle it through the real ports. */
async function answer(action: Need, dir: string, option: string) {
  const framed = stationDecision(action, CONTEXT);
  const base = stationPorts(stationInputs(dir));
  const ports = {
    ...base,
    comments: async () =>
      ok([said(`answer terminals: choose ${option} [${framed?.digest}]`)]),
  };
  const line = report({ actions: [action] });
  await settleStationAnswers(SLUG, line, CONTEXT, ports, dir);
  return line.actions[0]?.answered;
}

describe("the follow-up need beside unreportable terminals", () => {
  it("carries a decision whose start option `jig send` can answer", () => {
    const decision = stationDecision(needOf(listed(workspace())), CONTEXT);
    expect(decision?.answer).toMatchObject({
      station: "followup",
      address: `followup@${SLUG}#5`,
      framedBy: "dispatcher",
    });
    expect(decision?.key).toBe("terminals");
    expect(decision?.options?.map((o) => o.name)).toEqual([
      START,
      "I'll handle it — hide this card",
    ]);
    expect(decision?.options?.find((o) => o.recommended)?.name).toBe(START);
  });

  it("has a digest that holds across ticks and differs for another workspace", () => {
    const first = stationDecision(needOf(listed(workspace())), CONTEXT);
    const again = stationDecision(needOf(listed(workspace())), CONTEXT);
    const other = stationDecision(
      needOf(listed(workspace({ path: "/work/other-5" }))),
      CONTEXT,
    );
    expect(first?.digest).toBeTruthy();
    expect(again?.digest).toBe(first?.digest ?? "");
    expect(other?.digest).not.toBe(first?.digest ?? "");
  });
});

describe("choosing to start the follow-up", () => {
  it("runs its step once, records the waiver, and the next tick starts the follow-up", async () => {
    const dir = root();
    const need = needOf(listed(workspace()));
    const answered = await answer(need, dir, START);
    expect(answered?.acted).toMatchObject({ option: START, outcome: "done" });
    expect(readTerminalWaivers(SLUG, dir).has(`5 ${WORKSPACE}`)).toBe(true);

    const next = plan(listed(workspace()), {
      terminalWaivers: readTerminalWaivers(SLUG, dir),
    });
    expect(next.actions).toEqual([
      expect.objectContaining({ stage: "followup", target: "PR #5" }),
    ]);
    // A second tick reads the same answer and writes nothing more.
    await answer(need, dir, START);
    expect(readTerminalWaivers(SLUG, dir).size).toBe(1);
  });

  it("refuses, recording nothing, while the follow-up stage is off", async () => {
    const dir = root();
    const need = needOf(listed(workspace()));
    const framed = stationDecision(need, CONTEXT);
    const ports = {
      ...stationPorts({ ...stationInputs(dir), enabled: new Set() }),
      comments: async () =>
        ok([said(`answer terminals: choose ${START} [${framed?.digest}]`)]),
    };
    const line = report({ actions: [need] });
    await settleStationAnswers(SLUG, line, CONTEXT, ports, dir);
    expect(line.actions[0]?.answered?.acted?.outcome).toBe("refused");
    expect(readTerminalWaivers(SLUG, dir).size).toBe(0);
  });

  it("still waits beside an agent the runtime reports working", () => {
    const waivers = new Set([`5 ${WORKSPACE}`]);
    const busy = workspace({
      id: "w-6",
      path: "/work/merged-5-agent",
      unverifiableTerminals: 0,
      agents: [{ id: "a", agentType: "claude", state: "working", since: 0 }],
    });
    const result = plan(listed(busy, workspace()), {
      terminalWaivers: waivers,
    });
    expect(result.actions.filter((a) => a.target === "PR #5")).toEqual([]);
    expect(result.running).toEqual([
      expect.objectContaining({ target: "PR #5", stage: "followup" }),
    ]);
    const working = workspace({
      agents: [{ id: "a", agentType: "claude", state: "working", since: 0 }],
    });
    expect(
      holding(listed(working), (w) => w.prs.includes(5), waivedFor(waivers, 5))
        .kind,
    ).toBe("running");
  });

  it("covers only the waived workspace and pull request", () => {
    const waivers = new Set([`5 ${WORKSPACE}`]);
    const otherWorkspace = plan(listed(workspace({ path: "/work/other-5" })), {
      terminalWaivers: waivers,
    });
    expect(otherWorkspace.actions).toEqual([
      expect.objectContaining({ stage: "notify", cause: "needs-person" }),
    ]);
    const otherPr = plan(
      listed(workspace({ prs: [6] })),
      { terminalWaivers: waivers },
      [merged(6)],
    );
    expect(otherPr.actions).toEqual([
      expect.objectContaining({ stage: "notify", target: "PR #6" }),
    ]);
    const second = plan(
      listed(workspace(), workspace({ id: "w-7", path: "/work/other-5" })),
      { terminalWaivers: waivers },
    );
    expect(second.actions.map((a) => a.stage)).toEqual(["notify"]);
  });

  it("records a waiver once per pull request and workspace", () => {
    const dir = root();
    expect(recordTerminalWaiver(SLUG, 5, WORKSPACE, "a", dir).ok).toBe(true);
    expect(recordTerminalWaiver(SLUG, 5, WORKSPACE, "b", dir).ok).toBe(true);
    expect([...readTerminalWaivers(SLUG, dir)]).toEqual([`5 ${WORKSPACE}`]);
    expect(readTerminalWaivers("example-org/other", dir).size).toBe(0);
  });
});
