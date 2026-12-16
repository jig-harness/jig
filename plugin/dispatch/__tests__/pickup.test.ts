/**
 * dispatch --apply: pickups. An item assigned to the factory identity gets
 * one workspace and one headless `do-item` pass, once, on Orca's own answer
 * that it cannot bind an interactive session: the wrapper binds the pass.
 * The pass keeps the agent's own model, runs under the pickup's deadline,
 * and a pass that stops on a question is notified with it. Stalled pickups
 * and double claims are reported, never launched.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { readEnded, readRecord, readResult } from "../lib/launches.ts";
import type { LineSnapshot } from "../lib/dashboard-contract.ts";
import { existingStateDb } from "../lib/state.ts";
import type { TickReceipt } from "../receipts.ts";
import { readRows } from "../lib/log.ts";
import { updateIdle } from "../lib/idle.ts";
import { passUsageOf } from "../lib/pass-usage.ts";
import { assignedIssue, openPr, SLUG, type World, world } from "./fixtures.ts";
import {
  account,
  dispatchState,
  exitWritten,
  machineFile,
  recordIds,
  waitFor,
} from "./launch-fixtures.ts";
import {
  applyTick,
  claudeRuns,
  orcaCalls,
  withOrigin,
} from "./pickup-fixtures.ts";

const CONFIG = `issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
dispatch:
  identity: factory-bot
`;

let current: World | null = null;
afterEach(() => {
  if (current !== null) writeFileSync(join(current.dir, "claude-exit"), "");
  current?.close();
  current = null;
});

/** Issue #12 assigned to the factory identity by a writer, one account, `pickup` enabled. */
function fixture(): World {
  const w = world();
  current = w;
  w.setConfig(CONFIG);
  w.setIssues([assignedIssue(12, "factory-bot", [])]);
  w.setAssigner(12, "maintainer", "WRITE");
  withOrigin(w);
  machineFile(w, [account(w, "a", "a@example.com")], {}, ["pickup"]);
  return w;
}

const launches = (r: { repos: Array<{ launches: unknown[] }> }) =>
  (r.repos[0]?.launches ?? []) as Array<Record<string, unknown>>;

/** The branch checked out at `path`. */
function branchOf(path: string): string {
  const r = Bun.spawnSync(["git", "-C", path, "branch", "--show-current"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(r, 0);
  return r.stdout.toString().trim();
}

describe("jig dispatch --apply picks up assigned items", () => {
  it("starts served work without a factory identity and preserves the claim context", async () => {
    const w = fixture();
    w.setConfig(`issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
`);
    w.setIssues([assignedIssue(12, "maintainer", [])]);
    machineFile(
      w,
      [account(w, "a", "a@example.com")],
      {
        serve: [
          {
            name: "Maintainer",
            forge: ["maintainer"],
            tracker: { github: "maintainer" },
          },
        ],
      },
      ["pickup"],
    );
    const receipt = await applyTick(w, false);
    const [started] = launches(receipt);
    expect(started?.outcome).toBe("launched");
    const record = readRecord(String(started?.record), dispatchState(w));
    expect(record?.servedPerson).toBe("maintainer");
    expect(record?.item).toBe("#12");
    await waitFor("served pass", () => claudeRuns(w).length === 1);
    const runs = claudeRuns(w);
    expect(JSON.stringify(runs)).toContain("--for");
  });

  it("names the item's new workspace and its tab as dispatched, and keeps the mark on its record", async () => {
    const w = fixture();
    const id = String(launches(await applyTick(w, false))[0]?.record);
    const mark = `⚙ dispatched · pickup #12 · launch ${id}`;
    const [create] = orcaCalls(w, "worktree", "create");
    expect(create?.[create.indexOf("--name") + 1]).toBe(
      "⚙ dispatched · pickup #12",
    );
    expect(create?.[create.indexOf("--comment") + 1]).toBe(mark);
    const record = readRecord(id, dispatchState(w));
    expect(record?.mark).toBe(mark);
    // The branch is still the one the repository's branch rule names.
    expect(branchOf(record?.workspace?.path ?? "")).toBe("12-issue-12");
    // Without it the dispatcher cannot arm the pickup's first drive.
    expect(record?.workspace?.branch).toBe("12-issue-12");
    const [tab] = orcaCalls(w, "terminal", "create");
    expect(tab?.[tab.indexOf("--title") + 1]).toBe("jig dispatch · pickup #12");
    // The comment the create gave it already carries the mark: the launch writes nothing more.
    expect(orcaCalls(w, "worktree", "set")).toEqual([]);
  });

  it("gives an assigned todo item exactly one headless do-item pass across three ticks, on Orca's own answer", async () => {
    const w = fixture();
    w.env.CLAUDE_CODE_OAUTH_TOKEN = "a-token-for-another-account";
    // The host's own setting does not turn the pass's background tasks back on.
    w.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "0";

    const first = await applyTick(w, false);
    const [launched] = launches(first);
    expect(launched).toMatchObject({
      action: "pickup",
      target: "#12",
      outcome: "launched",
      account: "a",
      detail: expect.stringContaining(
        "a headless do-item pass bound to account a",
      ),
    });
    const id = String(launched?.record);
    const record = readRecord(id, dispatchState(w));
    expect(record).toMatchObject({
      item: "#12",
      headless: true,
      passTimeoutSec: 3 * 3600,
      codexBypass: false,
      agentId: null,
    });
    const [create] = orcaCalls(w, "worktree", "create");
    expect(create).toContain("--issue");
    expect(create?.[create.indexOf("--issue") + 1]).toBe("12");
    expect(branchOf(record?.workspace?.path ?? "")).toBe("12-issue-12");

    await waitFor("the pass", () => claudeRuns(w).length === 1);
    const [pass] = claudeRuns(w);
    // Bound through the account's directory, with the other account's token gone.
    expect(pass?.configDir).toBe(join(w.root, "config-a"));
    expect(pass?.token).toBeNull();
    // A headless pass has no next turn to receive a background task's result.
    expect(pass?.backgroundTasksOff).toBe("1");
    const argv = pass?.argv ?? [];
    expect(argv.at(-2)).toBe("-p");
    // The pass keeps the agent's own model and effort.
    expect(argv).not.toContain("--model");
    expect(argv).not.toContain("--effort");
    const prompt = argv.at(-1) ?? "";
    expect(prompt.startsWith("/jig:do-item\nroute: rules\n")).toBe(true);
    expect(prompt).toContain("Target item: #12");
    expect(prompt).toContain("nobody can answer a question while it runs");
    expect(prompt).toContain(
      'end your output with one line that starts "Question:"',
    );
    expect(prompt).toContain(`dispatch result ${id} ${record?.token}`);
    expect(prompt).toContain("<result-cmd> done --pr");

    // The pass runs: its wrapper holds the item and its slot.
    const second = await applyTick(w, false);
    expect(launches(second)).toEqual([]);
    expect(second.repos[0]?.running.map((r) => r.target)).toEqual(["#12"]);

    // Orca reports the wrapper's terminal working in the item's workspace.
    w.setWorkspaces([
      {
        branch: "12-issue-12",
        path: record?.workspace?.path ?? "",
        agents: [{ state: "working", paneKey: "tab-1:leaf-1" }],
      },
    ]);
    const third = await applyTick(w, false);
    expect(launches(third)).toEqual([]);
    expect(third.repos[0]?.running.map((r) => r.target)).toEqual(["#12"]);

    expect(orcaCalls(w, "worktree", "create")).toHaveLength(1);
    expect(orcaCalls(w, "terminal", "create")).toHaveLength(1);
    expect(claudeRuns(w)).toHaveLength(1);
    expect(recordIds(w)).toEqual([id]);
  });

  it("keeps the route on the record for the implementer, and runs the pass without it", async () => {
    const w = fixture();
    const routed = `${CONFIG}routing: {}\n`;
    w.setConfig(routed);
    // The configuration the route is derived from in the item's workspace.
    const overlay = join(w.root, "routing.yaml");
    writeFileSync(overlay, routed);
    w.env.JIG_OVERLAY = overlay;
    const [launched] = launches(await applyTick(w, false));
    // An item of no known type takes the strictest row: the complex tier.
    expect(String(launched?.detail)).toContain("route complex for Claude Code");
    const id = String(launched?.record);
    expect(readRecord(id, dispatchState(w))).toMatchObject({
      model: "opus",
      effort: "high",
    });
    await waitFor("the pass", () => claudeRuns(w).length === 1);
    const argv = claudeRuns(w)[0]?.argv ?? [];
    expect(argv).not.toContain("--model");
    expect(argv).not.toContain("opus");
    expect(argv.at(-1)?.split("\n")[1]).toBe("route: rules");
  });

  it("runs the pass under dispatch.pickup_deadline", async () => {
    const w = fixture();
    w.setConfig(`${CONFIG}  pickup_deadline: 2s\n`);
    writeFileSync(join(w.dir, "claude-stubborn"), "");
    const id = String(launches(await applyTick(w, false))[0]?.record);
    expect(readRecord(id, dispatchState(w))?.passTimeoutSec).toBe(2);
    await waitFor("the pass", () => claudeRuns(w).length === 1);
    await waitFor("the exit", () => exitWritten(w, id), 40_000);
    const row = existingStateDb(dispatchState(w))
      ?.query("SELECT exit FROM launches WHERE id = ?")
      .get(id) as { exit: string };
    expect(JSON.parse(row.exit)).toMatchObject({ signal: "SIGKILL" });
    // The wrapper stop at the deadline also marks the pass interrupted, so
    // its stored per-pass usage row records it as timed out, not interrupted.
    expect(passUsageOf(id, dispatchState(w))?.outcome).toBe("timed-out");
  }, 60_000);

  it.skipIf(process.platform === "win32")(
    "records a pass the host interrupted as interrupted, not timed out",
    async () => {
      const w = fixture();
      const id = String(launches(await applyTick(w, false))[0]?.record);
      await waitFor("the pass", () => claudeRuns(w).length === 1);
      const claimRow = () =>
        existingStateDb(dispatchState(w))
          ?.query("SELECT claim FROM launches WHERE id = ?")
          .get(id) as { claim: string | null } | null | undefined;
      await waitFor(
        "the wrapper claim",
        () => typeof claimRow()?.claim === "string",
      );
      const claim = JSON.parse(claimRow()?.claim ?? "null") as { pid: number };
      process.kill(claim.pid, "SIGTERM");
      await waitFor("the exit", () => exitWritten(w, id), 40_000);
      expect(passUsageOf(id, dispatchState(w))?.outcome).toBe("interrupted");
    },
    60_000,
  );

  it("notifies a pass that stopped on a question, with the question, as a need, and starts nothing again", async () => {
    const w = fixture();
    const id = String(launches(await applyTick(w, false))[0]?.record);
    const path = readRecord(id, dispatchState(w))?.workspace?.path ?? "";
    await waitFor("the pass", () => claudeRuns(w).length === 1);
    writeFileSync(
      join(w.dir, "claude-said"),
      "The scouts are done.\nQuestion: should the export keep the old column?\n",
    );
    writeFileSync(join(w.dir, "claude-exit"), "1");
    await waitFor("the exit", () => exitWritten(w, id));

    const after = await applyTick(w, false);
    expect(launches(after)).toEqual([]);
    const question = "should the export keep the old column?";
    const asked = (after.repos[0]?.actions ?? []).find(
      (a) => a.cause === "pickup-question",
    );
    expect(asked).toMatchObject({
      stage: "notify",
      target: "#12",
      evidence: { record: id, stage: "pickup", question },
      workspace: path,
    });
    expect(asked?.notice?.text).toContain(question);
    const answer = await w.dispatch(["line", "--json"]);
    expectSpawnExit(answer, 0);
    const parsed = JSON.parse(answer.stdout) as {
      value: { line: LineSnapshot };
    };
    expect(parsed.value.line.needs).toContainEqual(
      expect.objectContaining({
        target: "#12",
        cause: "pickup-question",
        stage: "pickup",
      }),
    );
    expect(claudeRuns(w)).toHaveLength(1);
    expect(orcaCalls(w, "terminal", "create")).toHaveLength(1);
  });

  it("notifies a pass that framed its question with its result, as a need carrying that decision", async () => {
    const w = fixture();
    const id = String(launches(await applyTick(w, false))[0]?.record);
    const token = readRecord(id, dispatchState(w))?.token ?? "";
    await waitFor("the pass", () => claudeRuns(w).length === 1);
    writeFileSync(join(w.dir, "claude-said"), "The scouts are done.\n");
    writeFileSync(join(w.dir, "claude-exit"), "1");
    await waitFor("the exit", () => exitWritten(w, id));
    const decision = {
      schema: "parked-decision/v1",
      class: "scope",
      call: {
        id: "a",
        question: "Should the export keep the old column?",
        options: [
          {
            id: "keep",
            name: "Keep it",
            summary: "The column stays.",
            pay: ["A wider export."],
          },
          {
            id: "drop",
            name: "Drop it",
            summary: "The column goes.",
            pay: ["Readers of it break."],
          },
        ],
        recommended: "keep",
        why: "Readers of the column still exist.",
      },
      steps: [],
      alreadyDone: "The scouts ran.",
    };
    const file = join(w.root, "decision.json");
    writeFileSync(file, JSON.stringify(decision));
    expectSpawnExit(
      await w.dispatch(["result", id, token, "failed", "--decision", file]),
      0,
    );

    const after = await applyTick(w, false);
    expect(launches(after)).toEqual([]);
    expect(after.repos[0]?.actions).toContainEqual(
      expect.objectContaining({
        target: "#12",
        cause: "pickup-question",
        evidence: expect.objectContaining({
          question: "Should the export keep the old column?",
        }),
      }),
    );
    const answer = await w.dispatch(["line", "--json"]);
    expectSpawnExit(answer, 0);
    const parsed = JSON.parse(answer.stdout) as {
      value: { line: LineSnapshot };
    };
    const need = parsed.value.line.needs.find((n) => n.target === "#12");
    expect(need?.act).toBe("Decide");
    expect(need?.decisions[0]).toMatchObject({
      key: "pickup",
      kind: "finding",
      question: "Should the export keep the old column?",
      decisionClass: "scope",
      answer: { station: "pickup", framedBy: "session", on: "issue" },
    });
  });

  it("notifies the question of a pass that claimed the item before it stopped", async () => {
    const w = fixture();
    const id = String(launches(await applyTick(w, false))[0]?.record);
    await waitFor("the pass", () => claudeRuns(w).length === 1);
    writeFileSync(
      join(w.dir, "claude-said"),
      "Question: which of the two schemas is meant?\n",
    );
    writeFileSync(join(w.dir, "claude-exit"), "1");
    await waitFor("the exit", () => exitWritten(w, id));
    // do-item's claim moved the item to in progress.
    w.setIssues([assignedIssue(12, "factory-bot", ["In Progress"])]);
    const after = await applyTick(w, false);
    expect(after.repos[0]?.actions).toContainEqual(
      expect.objectContaining({
        target: "#12",
        cause: "pickup-question",
        reason: expect.stringContaining("which of the two schemas is meant?"),
      }),
    );
    expect(launches(after)).toEqual([]);
    // The record outlives the tick that reported it: the question is still a
    // need on the next, since nobody answered it.
    const later = await applyTick(w, false);
    expect(later.repos[0]?.actions).toContainEqual(
      expect.objectContaining({ target: "#12", cause: "pickup-question" }),
    );
    // Settling the question and returning the item to the dispatch states
    // releases the record, so the item is picked up again.
    w.setIssues([assignedIssue(12, "factory-bot", ["Todo"])]);
    await applyTick(w, false);
    const again = await applyTick(w, false);
    expect(launches(again)).toHaveLength(1);
  });

  it("remembers a claim seen while the pass runs, so the item's return releases the record", async () => {
    const w = fixture();
    const id = String(launches(await applyTick(w, false))[0]?.record);
    await waitFor("the pass", () => claudeRuns(w).length === 1);
    // A tick sees the running pickup's claim.
    w.setIssues([assignedIssue(12, "factory-bot", ["In Progress"])]);
    await applyTick(w, false);
    writeFileSync(
      join(w.dir, "claude-said"),
      "Question: which of the two schemas is meant?\n",
    );
    writeFileSync(join(w.dir, "claude-exit"), "1");
    await waitFor("the exit", () => exitWritten(w, id));
    // The operator settles the question and returns the item before the next tick.
    w.setIssues([assignedIssue(12, "factory-bot", ["Todo"])]);
    await applyTick(w, false);
    const again = await applyTick(w, false);
    expect(launches(again)).toHaveLength(1);
  });

  it("records a pickup's opened pull request though the merged listing fails", async () => {
    const w = fixture();
    w.setConfig(`${CONFIG}  followup_command: /followup\n`);
    const id = String(launches(await applyTick(w, false))[0]?.record);
    const path = readRecord(id, dispatchState(w))?.workspace?.path ?? "";
    w.setPrs("open", [
      {
        ...openPr(31, "12-issue-12"),
        createdAt: new Date(Date.now() + 60_000).toISOString(),
      },
    ]);
    w.setWorkspaces([
      {
        branch: "12-issue-12",
        linkedPR: 31,
        path,
        agents: [{ state: "working", paneKey: "tab-1:leaf-1" }],
      },
    ]);
    writeFileSync(join(w.dir, "prs-merged-fail"), "");
    await waitFor("the wrapper", () => claudeRuns(w).length === 1);
    const r = await w.dispatch(["--apply", "--json"]);
    expectSpawnExit(r, 1);
    const receipt = JSON.parse(r.stdout) as TickReceipt;
    expect(receipt.repos[0]?.records).toContainEqual(
      expect.objectContaining({ record: "forge", ok: false }),
    );
    expect(readRecord(id, dispatchState(w))?.openedAt).toBeDefined();
  });

  it("says why nothing was started when the rotation cursor cannot be kept", async () => {
    const w = fixture();
    mkdirSync(join(dispatchState(w), "tick-index"), { recursive: true });
    const r = await w.dispatch(["--apply", "--json"]);
    expectSpawnExit(r, 1);
    const receipt = JSON.parse(r.stdout) as TickReceipt;
    expect(receipt.apply).toBe(false);
    expect(receipt.applyWithheld).toContain("rotation cursor cannot be kept");
    expect(launches(receipt)).toEqual([]);
    const text = await w.dispatch(["--apply"]);
    expect(text.stdout).toContain("--apply withheld, nothing was started");
  });

  it("asks a person, once, whether to pick an item up again once its pass ended without claiming it", async () => {
    const w = fixture();
    const id = String(launches(await applyTick(w, false))[0]?.record);
    await waitFor("the pass", () => claudeRuns(w).length === 1);
    writeFileSync(join(w.dir, "claude-exit"), "1");
    await waitFor("the exit", () => exitWritten(w, id));
    const needOf = async () => {
      const tick = await applyTick(w, false);
      expect(launches(tick)).toEqual([]);
      const ended = (tick.repos[0]?.actions ?? []).filter(
        (a) => a.cause === "pickup-ended",
      );
      expect(ended).toHaveLength(1);
      expect(ended[0]).toMatchObject({
        stage: "notify",
        target: "#12",
        evidence: { record: id, stage: "pickup" },
      });
      const answer = await w.dispatch(["line", "--json"]);
      expectSpawnExit(answer, 0);
      const { line } = (
        JSON.parse(answer.stdout) as { value: { line: LineSnapshot } }
      ).value;
      const needs = line.needs.filter((n) => n.target === "#12");
      expect(needs).toHaveLength(1);
      expect(needs[0]).toMatchObject({
        cause: "pickup-ended",
        stage: "pickup",
      });
      const options = needs[0]?.decisions[0]?.options?.map((o) => o.name);
      expect(options).toEqual([
        "Release the claim",
        "I'll handle it — hide this card",
      ]);
      return {
        digest: needs[0]?.decisions[0]?.digest,
        notice: ended[0]?.notice?.key,
      };
    };
    const first = await needOf();
    // The next tick raises the same need on the same facts, not a second one.
    expect(await needOf()).toEqual(first);
    expect(orcaCalls(w, "terminal", "create")).toHaveLength(1);
  });

  it("holds a pickup its start rules refused, with the reason, until the item changes", async () => {
    const w = fixture();
    const id = String(launches(await applyTick(w, false))[0]?.record);
    const token = readRecord(id, dispatchState(w))?.token ?? "";
    await waitFor("the pass", () => claudeRuns(w).length === 1);
    const refused = await w.dispatch([
      "result",
      id,
      token,
      "failed",
      "--refused",
      "2026-01-02T00:00:00Z",
      "--reason",
      "#12 names another repository",
    ]);
    expectSpawnExit(refused, 0);
    writeFileSync(join(w.dir, "claude-exit"), "1");
    await waitFor("the exit", () => exitWritten(w, id));
    const held = await applyTick(w, false);
    expect(launches(held)).toEqual([]);
    expect(held.repos[0]?.quiet).toContainEqual(
      expect.objectContaining({
        target: "#12",
        class: "pickup-refused",
        why: expect.stringContaining("#12 names another repository"),
      }),
    );
    // A person changes the item: it is picked up again.
    w.setIssues([
      {
        ...assignedIssue(12, "factory-bot", []),
        updatedAt: "2026-02-01T00:00:00Z",
      },
    ]);
    const again = await applyTick(w, false);
    expect(launches(again)).toHaveLength(1);
    expect(launches(again)[0]?.record).not.toBe(id);
  });

  it("launches nothing for an item unassigned between the report and the launch", async () => {
    const w = fixture();
    // The shared queue sees it; the fresh read before launch does not.
    w.setIssuesAfter(1, []);
    const [waiting] = launches(await applyTick(w, false));
    expect(waiting).toMatchObject({
      action: "pickup",
      outcome: "waits",
      detail: "it is no longer assigned to factory-bot in todo",
    });
    expect(orcaCalls(w, "worktree", "create")).toEqual([]);
    expect(orcaCalls(w, "terminal", "create")).toEqual([]);
    expect(recordIds(w)).toEqual([]);
  });

  it("launches nothing for an item moved back to the backlog before the launch", async () => {
    const w = fixture();
    w.setIssuesAfter(1, [assignedIssue(12, "factory-bot", ["Backlog"])]);
    expect(launches(await applyTick(w, false))[0]).toMatchObject({
      outcome: "waits",
      detail: "it is no longer assigned to factory-bot in todo",
    });
    expect(orcaCalls(w, "terminal", "create")).toEqual([]);
    expect(recordIds(w)).toEqual([]);
  });

  it("reports a stalled pickup and never relaunches it", async () => {
    const w = fixture();
    // No launch record took the item: the wider watch reads it as a pickup.
    w.setConfig(`${CONFIG}  stalled_scope: assigned\n`);
    w.setIssues([assignedIssue(12, "factory-bot", ["In Progress"])]);
    // Idle since an hour ago: past the 30-minute default.
    updateIdle(SLUG, ["#12"], Date.now() - 3_600_000, dispatchState(w));
    const receipt = await applyTick(w, false);
    const [stalled] = receipt.repos[0]?.actions ?? [];
    expect(stalled).toMatchObject({
      stage: "notify",
      target: "#12",
      cause: "stalled",
    });
    expect(stalled?.reason).toContain("stalled pickup");
    expect(launches(receipt)).toEqual([]);
    expect(orcaCalls(w, "terminal", "create")).toEqual([]);
  });

  it("keeps a stall notification through a fallback listing without link details", async () => {
    const w = fixture();
    w.setConfig(`${CONFIG}  stalled_scope: assigned\n`);
    w.setIssues([assignedIssue(12, "factory-bot", ["In Progress"])]);
    machineFile(w, [account(w, "a", "a@example.com")], {}, [
      "pickup",
      "notify",
    ]);
    updateIdle(SLUG, ["#12"], Date.now() - 3_600_000, dispatchState(w));

    const first = (await applyTick(w, false)).repos[0];
    const sent = first?.notifications.find((n) => n.cause === "stalled");
    expect(sent).toMatchObject({ target: "#12", outcome: "sent" });

    w.failCall("query DispatchRepository", "gh: HTTP 422");
    const fallback = (await applyTick(w, false)).repos[0];
    expect(fallback?.records.every((r) => r.ok)).toBe(true);
    expect(fallback?.quiet).toContainEqual(
      expect.objectContaining({ target: "#12", class: "claimed-unread" }),
    );
    expect(fallback?.noticesWorkspace).toMatchObject({
      workspace: sent?.workspace,
      outcome: "kept",
    });

    rmSync(join(w.dir, "forge-fails.json"));
    const recovered = (await applyTick(w, false)).repos[0];
    expect(recovered?.notifications).toContainEqual(
      expect.objectContaining({ key: sent?.key, outcome: "suppressed" }),
    );
  });

  it("starts the stall clock the first time a claimed item is idle", async () => {
    const w = fixture();
    // No launch record took the item: the wider watch reads it as a pickup.
    w.setConfig(`${CONFIG}  stalled_scope: assigned\n`);
    w.setIssues([assignedIssue(12, "factory-bot", ["In Progress"])]);
    const receipt = await applyTick(w, false);
    expect(receipt.repos[0]?.actions).toEqual([]);
    expect(receipt.repos[0]?.quiet).toContainEqual(
      expect.objectContaining({ target: "#12", class: "claimed-idle" }),
    );
  });

  it("reports a double claim and starts nothing for it", async () => {
    const w = fixture();
    w.setWorkspaces([
      { branch: "12-issue-12", agents: [{ state: "working" }] },
      { branch: "12-another-try", agents: [{ state: "waiting" }] },
    ]);
    const receipt = await applyTick(w, false);
    expect(receipt.repos[0]?.actions).toEqual([
      expect.objectContaining({
        stage: "notify",
        target: "#12",
        cause: "double-claim",
      }),
    ]);
    expect(launches(receipt)).toEqual([]);
  });
});

describe("jig dispatch result", () => {
  it("requires a nonempty no-PR reason and rejects contradictory or invalid handoffs", async () => {
    const w = fixture();
    const id = String(launches(await applyTick(w, false))[0]?.record);
    const token = readRecord(id, dispatchState(w))?.token ?? "";
    for (const args of [
      ["--none", " "],
      ["--pr", "0"],
      ["--pr", "42", "--none", "duplicate"],
    ]) {
      expectSpawnExit(
        await w.dispatch(["result", id, token, "done", ...args]),
        2,
      );
      expect(readResult(id, dispatchState(w))).toBeNull();
    }
    const r = await w.dispatch([
      "result",
      id,
      token,
      "done",
      "--none",
      "duplicate",
    ]);
    expectSpawnExit(r, 0);
    expect(JSON.parse(r.stdout).next).toEqual({ none: "duplicate" });
    writeFileSync(join(w.dir, "claude-exit"), "");
    await waitFor("the exit", () => exitWritten(w, id));
    expect(readEnded(id, dispatchState(w))?.next).toEqual({
      none: "duplicate",
    });
  });
  it("takes --refused only on a pickup's failed, with a time and a reason", async () => {
    const w = fixture();
    const id = String(launches(await applyTick(w, false))[0]?.record);
    const token = readRecord(id, dispatchState(w))?.token ?? "";
    for (const args of [
      ["done", "--refused", "2026-01-02T00:00:00Z", "--reason", "why"],
      ["failed", "--refused", "not a time", "--reason", "why"],
      ["failed", "--refused", "2026-01-02T00:00:00Z", "--reason", " "],
      ["failed", "--refused", "2026-01-02T00:00:00Z"],
      [
        "failed",
        "--refused",
        "2026-01-02T00:00:00Z",
        "--reason",
        "why",
        "--none",
        "x",
      ],
    ]) {
      expectSpawnExit(await w.dispatch(["result", id, token, ...args]), 2);
      expect(readResult(id, dispatchState(w))).toBeNull();
    }
    const r = await w.dispatch([
      "result",
      id,
      token,
      "failed",
      "--refused",
      "2026-01-02T00:00:00Z",
      "--reason",
      "other  repository",
    ]);
    expectSpawnExit(r, 0);
    expect(JSON.parse(r.stdout).refused).toEqual({
      reason: "other repository",
      updatedAt: "2026-01-02T00:00:00Z",
    });
    expect(readResult(id, dispatchState(w))).toBe("failed");
  });

  it("takes --key beside --refused only for the pickup's own items, paired", async () => {
    const w = fixture();
    const id = String(launches(await applyTick(w, false))[0]?.record);
    const token = readRecord(id, dispatchState(w))?.token ?? "";
    const time = "2026-01-02T00:00:00Z";
    for (const args of [
      ["--key", "#12", "--reason", "why"],
      ["--refused", time, "--key", "#99", "--reason", "why"],
      ["--refused", time, "--key", "#12", "--key", "#12", "--reason", "why"],
      ["--refused", time, "--refused", time, "--key", "#12", "--reason", "w"],
      ["--refused", time, "--refused", time, "--reason", "why"],
      ["--refused", time, "--reason", "a", "--reason", "b"],
    ]) {
      const r = await w.dispatch(["result", id, token, "failed", ...args]);
      expectSpawnExit(r, 2);
      expect(readResult(id, dispatchState(w))).toBeNull();
    }
    const r = await w.dispatch([
      "result",
      id,
      token,
      "failed",
      "--refused",
      time,
      "--key",
      "#12",
      "--reason",
      "names another  repository",
    ]);
    expectSpawnExit(r, 0);
    const member = {
      key: "#12",
      updatedAt: time,
      reason: "names another repository",
    };
    expect(JSON.parse(r.stdout).refused).toEqual({
      reason: member.reason,
      updatedAt: time,
      members: [member],
    });
    expect(readResult(id, dispatchState(w))).toBe("failed");
  });

  it("records a session's answer once, under its own record's token only", async () => {
    const w = fixture();
    const id = String(launches(await applyTick(w, false))[0]?.record);
    const token = readRecord(id, dispatchState(w))?.token ?? "";

    const foreign = await w.dispatch(["result", id, "not-its-token", "done"]);
    expectSpawnExit(foreign, 2);
    expect(foreign.stderr).toContain("is not a launch record with that token");

    const missing = await w.dispatch(["result", id, token, "done"]);
    expectSpawnExit(missing, 2);
    expect(missing.stderr).toContain("--pr");
    expect(readResult(id, dispatchState(w))).toBeNull();

    const first = await w.dispatch(["result", id, token, "done", "--pr", "42"]);
    expectSpawnExit(first, 0);
    const second = await w.dispatch(["result", id, token, "failed"]);
    expectSpawnExit(second, 3);
    expect(second.stderr).toContain("already has a result (done)");
    expect(readResult(id, dispatchState(w))).toBe("done");

    writeFileSync(join(w.dir, "claude-exit"), "");
    await waitFor("the exit", () => exitWritten(w, id));
    expect(readEnded(id, dispatchState(w))?.next).toEqual({
      address: `drive@${SLUG}#42`,
    });
    await applyTick(w, false);
    expect(readRows(undefined, undefined, dispatchState(w))).toContainEqual(
      expect.objectContaining({
        kind: "ended",
        record: id,
        next: { address: `drive@${SLUG}#42` },
      }),
    );
  });
});
