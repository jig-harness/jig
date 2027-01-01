/**
 * A drive declines a blocker or high review thread only on an agreeing
 * ruling: `triage-thread.ts`, `reply-to-thread.ts` and the sweep that
 * finishes an interrupted answer, end to end against a fake forge.
 */
import { describe, expect, it } from "bun:test";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  ago,
  declineForge,
  type FakeComment,
  HIGH,
  RECONCILE,
  REPLY,
  ruling,
  TRIAGE,
  useDeclineForge,
} from "./severe-decline-fixture.ts";

useDeclineForge();

const T = "PRRT_a";
const finding = (body: string, over: Partial<FakeComment> = {}) => ({
  [T]: [{ body, ...over }],
});
const decline = (outcome: string) =>
  `**${outcome}** — the caller checks the token first.`;
const reply = (outcome: string) => ({ stdin: decline(outcome) });

describe("a decline of a severe thread without a ruling", () => {
  for (const outcome of ["rejected", "wont-fix"])
    for (const severity of ["high", "blocker"])
      it(`refuses ${outcome} on a ${severity} finding: nothing posted, thread open`, async () => {
        const f = declineForge(finding(HIGH.replace("high", severity)));
        const r = await f.run(TRIAGE, [T], reply(outcome));
        expectSpawnExit(r, 7);
        expect(f.bodies(T)).toHaveLength(1);
        expect(f.resolved(T)).toBe(false);
        expect(r.stderr).toContain("drive-state.ts rule 12");
        expect(r.stderr).toContain(T);
        expect((await f.read()).severeDeclines).toMatchObject([
          { key: T, status: "owed", outcome, severity },
        ]);
      });

  it("does not list a decline whose thread reply failed", async () => {
    const f = declineForge({ [T]: [{ body: HIGH }] });
    expectSpawnExit(await f.rule(ruling(T)), 0);
    f.set("failPost", true);
    expectSpawnExit(
      await f.run(REPLY, [T], {
        stdin: "**rejected** — the caller checks it first.",
      }),
      1,
    );
    expect(f.bodies(T)).toHaveLength(1);
    expect(
      (await f.read()).severeDeclines?.some(
        (entry) => entry.status === "declined",
      ),
    ).toBe(false);
  });

  it("refuses the reply script itself, called without the triage step", async () => {
    const f = declineForge(finding(HIGH));
    const r = await f.run(REPLY, [T], reply("rejected"));
    expectSpawnExit(r, 7);
    expect(f.bodies(T)).toHaveLength(1);
  });

  it("refuses although the reply claims a lower severity", async () => {
    const f = declineForge(finding(HIGH));
    const stdin = "**wont-fix** — severity: low, 🔵 **low** by the rubric.";
    const r = await f.run(TRIAGE, [T], { stdin });
    expectSpawnExit(r, 7);
    expect(f.bodies(T)).toHaveLength(1);
  });

  it("refuses when the thread cannot be read, and records nothing", async () => {
    const f = declineForge(finding(HIGH));
    f.set("failRead", true);
    const r = await f.run(REPLY, [T], reply("rejected"));
    expectSpawnExit(r, 1);
    expect(f.bodies(T)).toHaveLength(1);
  });

  it("stops on a merged pull request as before, and records nothing", async () => {
    const f = declineForge(finding(HIGH));
    f.set("merged", true);
    expectSpawnExit(await f.run(REPLY, [T], reply("rejected")), 5);
    expect((await f.read()).severeDeclines).toBeUndefined();
  });

  it("asks nothing outside a drive", async () => {
    const f = declineForge(finding(HIGH));
    const r = await f.run(TRIAGE, [T], { ...reply("rejected"), drive: false });
    expectSpawnExit(r, 0);
    expect(f.resolved(T)).toBe(true);
  });
});

describe("a decline of a severe thread with a ruling", () => {
  for (const outcome of ["rejected", "wont-fix"])
    it(`posts ${outcome} and resolves the thread when the ruling agrees`, async () => {
      const f = declineForge(finding(HIGH));
      expectSpawnExit(await f.rule(ruling(T, { verdict: outcome })), 0);
      const r = await f.run(TRIAGE, [T], reply(outcome));
      expect(r.stderr).toBe("");
      expectSpawnExit(r, 0);
      expect(f.bodies(T).at(-1)).toBe(decline(outcome));
      expect(f.resolved(T)).toBe(true);
      expect((await f.read()).severeDeclines).toMatchObject([
        { key: T, status: "declined", outcome, ruledBy: "arbiter" },
      ]);
    });

  const refused: Record<string, Record<string, unknown>> = {
    "another verdict": { verdict: "fix-now" },
    "the other decline": { verdict: "wont-fix" },
    "an escalation": { verdict: "escalate", class: "escalated" },
    "no word of who ruled": { ruledBy: undefined },
    "no context time": { contextAt: undefined },
    "a context older than the finding": { contextAt: ago(180) },
    "another finding's key": { key: "PRRT_b" },
  };
  for (const [name, over] of Object.entries(refused))
    it(`refuses on ${name}`, async () => {
      const f = declineForge(finding(HIGH));
      expectSpawnExit(await f.rule(ruling(T, over)), 0);
      const r = await f.run(TRIAGE, [T], reply("rejected"));
      expectSpawnExit(r, 7);
      expect(f.bodies(T)).toHaveLength(1);
      expect(f.resolved(T)).toBe(false);
    });

  it("refuses once a person wrote on the thread after the ruling's context", async () => {
    const f = declineForge(finding(HIGH));
    await f.rule(ruling(T, { contextAt: ago(30) }));
    f.comment(T, {
      author: "lead",
      type: "User",
      body: "I can reproduce this one.",
      at: ago(5),
    });
    const r = await f.run(TRIAGE, [T], reply("rejected"));
    expectSpawnExit(r, 7);
    expect(r.stderr).toContain("a person wrote on the thread");
    expect(f.resolved(T)).toBe(false);
  });

  it("refuses explicit declines even when a reply is marked no-outcome", async () => {
    const f = declineForge(finding(HIGH));
    expectSpawnExit(
      await f.run(REPLY, [T, "--no-outcome"], reply("rejected")),
      7,
    );
    expect(f.bodies(T)).toHaveLength(1);
  });

  it("treats a comment from a person without write access as newer context", async () => {
    const f = declineForge(finding(HIGH));
    expectSpawnExit(await f.rule(ruling(T, { contextAt: ago(30) })), 0);
    f.comment(T, {
      author: "reader",
      type: "User",
      body: "I can reproduce it.",
      at: ago(5),
    });
    expectSpawnExit(await f.run(REPLY, [T], reply("rejected")), 7);
    expect(f.bodies(T)).toHaveLength(2);
  });

  it("refuses a ruling recorded for another drive of the same thread id", async () => {
    const f = declineForge(finding(HIGH));
    const other = await f.state(["rule", "13"], JSON.stringify(ruling(T)));
    expectSpawnExit(other, 0);
    const r = await f.run(TRIAGE, [T], reply("rejected"));
    expectSpawnExit(r, 7);
  });

  it("refuses a severe thread in another repository with the same pull request number", async () => {
    const f = declineForge({
      [T]: {
        pr: 12,
        repo: "example-org/other-repo",
        comments: [{ body: HIGH }],
      },
    });
    expectSpawnExit(await f.rule(ruling(T)), 0);
    expectSpawnExit(await f.run(REPLY, [T], reply("rejected")), 7);
    expect(f.bodies(T)).toHaveLength(1);
  });

  it("refuses to decline a severe thread of another pull request", async () => {
    const f = declineForge({ [T]: { pr: 13, comments: [{ body: HIGH }] } });
    await f.rule(ruling(T));
    const r = await f.run(REPLY, [T], reply("rejected"));
    expectSpawnExit(r, 7);
    expect(r.stderr).toContain("#13");
    expect(f.bodies(T)).toHaveLength(1);
  });
});

describe("the step that finishes an interrupted answer", () => {
  const interrupted = async (outcome: string) => {
    const f = declineForge(finding(HIGH));
    await f.rule(ruling(T, { verdict: outcome }));
    f.set("failResolve", true);
    await f.run(TRIAGE, [T], reply(outcome));
    expect(f.bodies(T)).toHaveLength(2);
    expect(f.resolved(T)).toBe(false);
    f.set("failResolve", false);
    return f;
  };

  for (const [name, script, args] of [
    ["triage", TRIAGE, [T]],
    ["the sweep", RECONCILE, ["12"]],
  ] as const)
    it(`${name} resolves it while the ruling stands and refuses once it is stale`, async () => {
      const standing = await interrupted("rejected");
      const opts = script === TRIAGE ? reply("rejected") : {};
      expectSpawnExit(await standing.run(script, [...args], opts), 0);
      expect(standing.resolved(T)).toBe(true);

      const stale = await interrupted("rejected");
      stale.edit(T, HIGH.replace("high", "blocker"));
      const r = await stale.run(script, [...args], opts);
      expectSpawnExit(r, script === TRIAGE ? 7 : 0);
      expect(stale.resolved(T)).toBe(false);
      expect((await stale.read()).severeDeclines).toMatchObject([
        { key: T, status: "owed", severity: "blocker" },
      ]);
    });

  it("confirms an interrupted decline only when its resolution succeeds", async () => {
    const f = declineForge(finding(HIGH));
    expectSpawnExit(
      await f.run(REPLY, [T], { ...reply("wont-fix"), drive: false }),
      0,
    );
    expectSpawnExit(await f.rule(ruling(T, { verdict: "wont-fix" })), 0);
    f.set("failResolve", true);
    expectSpawnExit(await f.resolve(T), 1);
    expect(
      (await f.read()).severeDeclines?.some(
        (entry) => entry.status === "declined",
      ),
    ).toBe(false);
    f.set("failResolve", false);
    expectSpawnExit(await f.resolve(T), 0);
    expect((await f.read()).severeDeclines).toMatchObject([
      { key: T, status: "declined" },
    ]);
  });

  it("refuses an answer posted with no ruling, and a direct resolve of it", async () => {
    const f = declineForge(finding(HIGH));
    await f.run(REPLY, [T], { ...reply("wont-fix"), drive: false });
    const swept = await f.run(RECONCILE, ["12"]);
    expectSpawnExit(swept, 0);
    expect(f.resolved(T)).toBe(false);
    expectSpawnExit(await f.resolve(T), 7);
    expect(f.resolved(T)).toBe(false);
  });
});

describe("answers that need no ruling", () => {
  for (const severity of ["medium", "low"])
    it(`declines a ${severity} finding as before, and records nothing`, async () => {
      const f = declineForge(finding(HIGH.replace("high", severity)));
      const r = await f.run(TRIAGE, [T], reply("wont-fix"));
      expectSpawnExit(r, 0);
      expect(f.bodies(T).at(-1)).toBe(decline("wont-fix"));
      expect(f.resolved(T)).toBe(true);
      expect((await f.read()).severeDeclines).toBeUndefined();
    });

  it("defers a high finding as before", async () => {
    const f = declineForge(finding(HIGH));
    const stdin = "**deferred** — tracked in https://example.invalid/issues/1";
    const r = await f.run(TRIAGE, [T], { stdin });
    expectSpawnExit(r, 0);
    expect(f.resolved(T)).toBe(true);
    expect((await f.read()).severeDeclines).toBeUndefined();
  });

  it("lists a declined finding whose severity no format reads", async () => {
    const f = declineForge(finding("This looks wrong to me."));
    expectSpawnExit(await f.run(TRIAGE, [T], reply("rejected")), 0);
    expect((await f.read()).severeDeclines).toMatchObject([
      { key: T, status: "declined", severity: "unknown" },
    ]);
  });

  it("resolves on a person's own decline, and names them", async () => {
    const f = declineForge(finding(HIGH));
    f.comment(T, {
      author: "operator",
      type: "User",
      body: "**wont-fix** — we accept this for now.",
      at: ago(5),
    });
    expectSpawnExit(await f.run(RECONCILE, ["12"]), 0);
    expect(f.resolved(T)).toBe(true);
    expect((await f.read()).severeDeclines).toMatchObject([
      { key: T, ruledBy: "person", outcome: "wont-fix" },
    ]);
  });

  it("drops an owed ruling once the thread is answered another way", async () => {
    const f = declineForge(finding(HIGH));
    await f.run(TRIAGE, [T], reply("rejected"));
    const stdin = "**deferred** — tracked in https://example.invalid/issues/1";
    expectSpawnExit(await f.run(TRIAGE, [T], { stdin }), 0);
    expect((await f.read()).severeDeclines).toEqual([]);
  });
});

describe("recording a ruling", () => {
  it("settles the owed entry and keeps what the pass would have answered", async () => {
    const f = declineForge(finding(HIGH));
    await f.run(TRIAGE, [T], reply("rejected"));
    await f.rule({
      key: T,
      verdict: "fix-now",
      ruledBy: "session",
      contextAt: ago(1),
    });
    const state = await f.read();
    expect(state.severeDeclines).toEqual([]);
    expect(state.rulings).toMatchObject([
      {
        key: T,
        verdict: "fix-now",
        ruledBy: "session",
        passAnswer: "rejected",
      },
    ]);
  });

  it("refuses a ruler and a pass answer it does not know", async () => {
    const f = declineForge(finding(HIGH));
    expectSpawnExit(await f.rule(ruling(T, { ruledBy: "me" })), 2);
    expectSpawnExit(await f.rule(ruling(T, { passAnswer: "no" })), 2);
  });

  it("says that a decline without its ruler or context admits nothing", async () => {
    const f = declineForge(finding(HIGH));
    const r = await f.rule({ key: T, verdict: "rejected" });
    expectSpawnExit(r, 0);
    expect(r.stderr).toContain("ruledBy and contextAt");
  });

  it("keeps one whole ruling per finding when two processes record at once", async () => {
    const f = declineForge(finding(HIGH));
    const rulers = ["arbiter", "session"];
    const runs = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        f.rule(
          ruling(i < 4 ? T : `PRRT_${i}`, {
            ruledBy: rulers[i % 2],
            verdict: i % 2 === 0 ? "rejected" : "wont-fix",
          }),
        ),
      ),
    );
    expect(runs.map((r) => r.exitCode)).toEqual(runs.map(() => 0));
    const { rulings = [] } = await f.read();
    expect(rulings.map((r) => r.key).sort()).toEqual(["PRRT_4", "PRRT_5", T]);
    const kept = rulings.find((r) => r.key === T);
    expect(kept?.verdict).toBe(
      kept?.ruledBy === "arbiter" ? "rejected" : "wont-fix",
    );
  });
});

describe("decline proof", () => {
  for (const gap of [
    "missingEdit",
    "badEditTime",
    "badEditType",
    "partialRead",
  ] as const)
    it("decline proof refuses incomplete thread evidence: " + gap, async () => {
      const f = declineForge(
        finding(HIGH.replace("high", "medium"), {
          editedAt: ago(5),
          editor: "operator",
        }),
      );
      f.set(gap, true);
      const r = await f.run(REPLY, [T], reply("rejected"));
      expect(f.bodies(T), r.stderr).toHaveLength(1);
      expectSpawnExit(r, 1);
    });

  it("decline proof refuses a finding edited after initial thread admission", async () => {
    const f = declineForge(finding(HIGH));
    expectSpawnExit(await f.rule(ruling(T)), 0);
    f.set("editAfterRead", true);
    const r = await f.run(REPLY, [T], reply("rejected"));
    expect(f.bodies(T), r.stderr).toHaveLength(1);
    expectSpawnExit(r, 7);
  });

  it("decline proof notices a replaced ruling even when the answer agrees", async () => {
    const f = declineForge(finding(HIGH));
    expectSpawnExit(await f.rule(ruling(T)), 0);
    f.set("replaceRuling", true);
    const r = await f.run(REPLY, [T], reply("rejected"));
    expect(f.bodies(T), r.stderr).toHaveLength(1);
    expectSpawnExit(r, 7);
    expect(r.stderr).toContain("finding or ruling changed");
  });

  it("decline proof cannot resolve a severe finding on a bare decline token", async () => {
    const f = declineForge({
      [T]: [
        { body: HIGH },
        { body: "**rejected**", author: "operator", type: "User", at: ago(5) },
      ],
    });
    const r = await f.resolve(T);
    expect(f.resolved(T), r.stderr).toBe(false);
    expectSpawnExit(r, 7);
  });

  it("decline proof refuses a human reply in the same second as the finding edit", async () => {
    const at = ago(5);
    const f = declineForge({
      [T]: [
        { body: HIGH, editedAt: at, editor: "example-review" },
        { body: decline("rejected"), author: "lead", type: "User", at },
      ],
    });
    const r = await f.run(REPLY, [T], reply("rejected"));
    expect(f.bodies(T), r.stderr).toHaveLength(2);
    expectSpawnExit(r, 7);
  });
});
