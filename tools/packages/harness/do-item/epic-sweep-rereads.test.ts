import { describe, expect, test } from "bun:test";
import {
  closeAccepted,
  settleFollowups,
} from "../../../../packages/harness/src/skills/do-item/lib/epic-sweep-accepted.ts";
import type { issue } from "../../../../plugin/shared/__tests__/tracker/epic-acceptance-world.ts";
import {
  afterWrites,
  AT,
  around,
  confirm,
  confirmed,
  context,
  count,
  finished,
  type Method,
  recordVerdict,
  STARTED,
  TODO,
  withdraw,
  withFollowups,
  type World,
} from "./epic-sweep-accepted-fixture.ts";

/** Fail the first call of a tracker method that names `key`. */
function failOnce(w: World, method: Method, key: string): void {
  let failed = false;
  around(w, method, "before", (called) => {
    if (failed || called !== key) return;
    failed = true;
    throw new Error("transient");
  });
}

describe("the last read before the epic closes", () => {
  const modes = [
    ["ACCEPT", closeAccepted],
    ["ACCEPT-WITH-FOLLOWUPS", settleFollowups],
  ] as const;
  const late: [string, (w: World) => unknown][] = [
    ["an open child that joined", (w) => w.addChild("#11", "todo")],
    ["a finished child that joined", (w) => w.addChild("#11", "done")],
    [
      "a reopened child",
      (w) => Object.assign(w.issues.get("#2") ?? {}, { state: TODO }),
    ],
    [
      "an edited description",
      (w) => {
        w.epic.description += "\n\nA different outcome.";
      },
    ],
    [
      "another open state",
      (w) => {
        w.epic.state = TODO;
      },
    ],
  ];
  for (const [verdict, run] of modes) {
    for (const [what, change] of late)
      test(`${verdict}: ${what} after the closing comment stops the close`, async () => {
        const w = finished();
        await recordVerdict(w, verdict);
        const reply = await confirm(w, run);
        afterWrites(w, (method, key) =>
          method === "postComment" && key === "#1" ? change(w) : undefined,
        );
        await expect(run(context(w), "#1", reply)).rejects.toThrow("changed");
        expect(w.actions).toEqual(["comment #1"]);
      });

    test(`${verdict}: a child that joins while the last comments are read stops the close`, async () => {
      const w = finished();
      await recordVerdict(w, verdict);
      const reply = await confirm(w, run);
      let closing = false;
      afterWrites(w, () => {
        closing = true;
      });
      around(w, "issueComments", "after", () =>
        closing ? w.addChild("#11", "todo") : undefined,
      );
      await expect(run(context(w), "#1", reply)).rejects.toThrow("changed");
      expect(count(w, "state #1 done")).toBe(0);
    });

    test(`${verdict}: another open state before the run needs a new confirmation`, async () => {
      const w = finished();
      await recordVerdict(w, verdict);
      const reply = await confirm(w, run);
      w.epic.state = TODO;
      await expect(run(context(w), "#1", reply)).rejects.toThrow("last line");
      expect(w.actions).toEqual([]);
      expect(await confirmed(w, run)).toMatchObject({ closed: true });
    });

    test(`${verdict}: an epic someone else closes after the closing comment is not closed again`, async () => {
      const w = finished();
      await recordVerdict(w, verdict);
      const reply = await confirm(w, run);
      afterWrites(w, (method, key) => {
        if (method === "postComment" && key === "#1")
          w.epic.state = { name: "Done", type: "completed" };
      });
      expect(await run(context(w), "#1", reply)).toMatchObject({
        closed: false,
        alreadyClosed: true,
      });
      expect(w.actions).toEqual(["comment #1"]);
    });
  }

  test("a status-page entry that appears after the clean closing comment stops the close", async () => {
    const w = finished();
    await recordVerdict(w, "ACCEPT");
    const reply = await confirm(w, closeAccepted);
    afterWrites(w, () => w.present.add("design/plan.md"));
    await expect(closeAccepted(context(w), "#1", reply)).rejects.toThrow(
      "design/plan.md still carries",
    );
    expect(w.actions).toEqual(["comment #1"]);
  });
});

describe("each write of a child", () => {
  const writes = [
    ["the operator steps", "comment #9"],
    ["the link", "link #6 #1"],
    ["the child's comment", "comment #6"],
    ["the move", "parent #6 null"],
  ] as const;
  /** One operator step and one ordinary tail: five writes before the epic's own. */
  function oneTail(): World {
    const w = finished({
      labels: ["epic", "manual-ops"],
      description: "## Operator Checklist\n\n- [ ] Rotate the key",
    });
    w.addChild("#6", "todo", ["pr-followup"]);
    return w;
  }
  const changes: [string, (w: World, reply: string) => unknown, string][] = [
    ["a rejection", (w) => recordVerdict(w, "REJECT"), "rejecting"],
    ["a withdrawn confirmation", withdraw, "confirmation was removed"],
    [
      "a child someone started",
      (w) => Object.assign(w.issues.get("#6") ?? {}, { state: STARTED }),
      "changed state",
    ],
  ];
  for (const [at, [after]] of writes.entries())
    for (const [what, change, reason] of changes)
      test(`${what} after ${after} stops the next write`, async () => {
        const w = oneTail();
        await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
        const reply = await confirm(w, settleFollowups);
        afterWrites(w, (_method, _key, number) =>
          number === at + 1 ? change(w, reply) : undefined,
        );
        await expect(settleFollowups(context(w), "#1", reply)).rejects.toThrow(
          reason,
        );
        expect(w.actions).toEqual(
          writes.slice(0, at + 1).map(([, action]) => action),
        );
      });
});

describe("the standing list", () => {
  const close = (w: World) =>
    Object.assign(w.issues.get("#9") ?? {}, {
      state: { name: "Done", type: "completed" },
    });
  test("closed while its comments are read gets no operator steps", async () => {
    const w = withFollowups();
    await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
    const reply = await confirm(w, settleFollowups);
    around(w, "issueComments", "after", (key) =>
      key === "#9" ? close(w) : undefined,
    );
    await expect(settleFollowups(context(w), "#1", reply)).rejects.toThrow(
      "must still name an open issue",
    );
    expect(w.actions).toEqual([]);
  });

  test("closed between two writes gets no person check, and the epic stays open", async () => {
    for (const cut of [1, 2, 3]) {
      const w = withFollowups();
      await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
      const reply = await confirm(w, settleFollowups);
      afterWrites(w, (_method, _key, writes) =>
        writes === cut ? close(w) : undefined,
      );
      await expect(settleFollowups(context(w), "#1", reply)).rejects.toThrow(
        "must still name an open issue",
      );
      expect(w.actions).toEqual(["comment #9", "link #5 #1", "comment #5"]);
      expect(w.epic.state.type).toBe("started");
    }
  });
});

describe("an interrupted settlement", () => {
  const interruptions: [string, Method, string][] = [
    ["before the first link", "relate", "#5"],
    ["before a child leaves the epic", "updateIssue", "#5"],
    ["after one child moved out", "relate", "#6"],
    ["between leaving the epic and entering the backlog", "transition", "#6"],
    ["before the closing comment", "postComment", "#1"],
    ["before the epic closes", "transition", "#1"],
  ];
  for (const [when, method, key] of interruptions)
    test(`${when} is finished by the same confirmation, writing nothing twice`, async () => {
      const w = withFollowups();
      await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
      const reply = await confirm(w, settleFollowups);
      failOnce(w, method, key);
      await expect(settleFollowups(context(w), "#1", reply)).rejects.toThrow(
        "transient",
      );
      expect(await settleFollowups(context(w), "#1", reply)).toMatchObject({
        closed: true,
      });
      expect([...w.actions].sort()).toEqual([
        "comment #1",
        "comment #5",
        "comment #6",
        "comment #9",
        "link #5 #1",
        "link #6 #1",
        "parent #5 #9",
        "parent #6 null",
        "state #1 done",
        "state #6 backlog",
      ]);
    });

  for (const [verdict, run] of [
    ["ACCEPT", closeAccepted],
    ["ACCEPT-WITH-FOLLOWUPS", settleFollowups],
  ] as const)
    test(`${verdict}: is finished after a cut behind any write, in the same order and once, also when a person ticked the steps or edited a note meanwhile`, async () => {
      const start = async () => {
        const w = verdict === "ACCEPT" ? finished() : withFollowups();
        if (verdict !== "ACCEPT") {
          w.addChild("#7", "in_progress");
          w.addChild("#8", "todo");
        }
        await recordVerdict(w, verdict);
        return { w, reply: await confirm(w, run) };
      };
      const whole = await start();
      await run(context(whole.w), "#1", whole.reply);
      const all = whole.w.actions;
      expect(all).toHaveLength(verdict === "ACCEPT" ? 2 : 17);
      /** Tick the steps, and add a word behind every comment of a child. */
      const edit = (w: World) => {
        for (const key of ["#5", "#6", "#7", "#8", "#9"])
          for (const comment of w.comments.get(key) ?? [])
            Object.assign(comment, {
              body: `Seen.\n${comment.body.replaceAll("- [ ]", "- [x]")} Thanks.`,
              editedAt: AT,
            });
      };
      const cuts = [...all.keys()].flatMap((cut) =>
        [undefined, edit].map((meanwhile) => [cut, meanwhile] as const),
      );
      for (const [cut, meanwhile] of cuts) {
        const { w, reply } = await start();
        afterWrites(w, (_method, _key, writes) => {
          if (writes === cut + 1) throw new Error("cut");
        });
        await expect(run(context(w), "#1", reply)).rejects.toThrow("cut");
        expect(w.actions).toEqual(all.slice(0, cut + 1));
        meanwhile?.(w);
        await run(context(w), "#1", reply);
        expect(w.actions).toEqual(all);
      }
    });

  test("finds its closing comment by the marker, whatever the text says now", async () => {
    const w = finished();
    await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
    const reply = await confirm(w, settleFollowups);
    failOnce(w, "transition", "#1");
    await expect(settleFollowups(context(w), "#1", reply)).rejects.toThrow(
      "transient",
    );
    const closing = w.comments.get("#1")?.at(-1) as { body: string };
    closing.body = closing.body.replace(/^.*$/m, "Reworded by a person.");
    w.present.add("design/plan.md");
    expect(await settleFollowups(context(w), "#1", reply)).toMatchObject({
      closed: true,
      statusLeftovers: ['design/plan.md "61."'],
    });
    expect(count(w, "comment #1")).toBe(1);
  });

  test("takes no marker from somebody without write access for its own", async () => {
    const whole = withFollowups();
    await recordVerdict(whole, "ACCEPT-WITH-FOLLOWUPS");
    const confirmation = await confirm(whole, settleFollowups);
    await settleFollowups(context(whole), "#1", confirmation);
    const w = withFollowups();
    await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
    const reply = await confirm(w, settleFollowups);
    expect(reply).toBe(confirmation);
    for (const key of ["#1", "#5", "#6", "#9"])
      w.addComment(key, whole.comments.get(key)?.at(-1)?.body ?? "", {
        trusted: false,
        authorRepositoryWriter: false,
      });
    expect(await settleFollowups(context(w), "#1", reply)).toMatchObject({
      closed: true,
    });
    expect(w.actions).toEqual(whole.actions);
  });

  test("a started child found in the backlog on a repeat needs a new review", async () => {
    const w = withFollowups();
    w.addChild("#7", "in_progress");
    await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
    const reply = await confirm(w, settleFollowups);
    failOnce(w, "postComment", "#1");
    await expect(settleFollowups(context(w), "#1", reply)).rejects.toThrow(
      "transient",
    );
    Object.assign(w.issues.get("#7") ?? {}, {
      state: { name: "Backlog", type: "backlog" },
    });
    await expect(settleFollowups(context(w), "#1", reply)).rejects.toThrow(
      "approved tail #7 changed state",
    );
    expect(w.epic.state.type).toBe("started");
  });

  test("a move comment is no proof that this run moved the child", async () => {
    for (const [state, closes] of [
      [STARTED, true],
      [TODO, false],
      [{ name: "Done", type: "completed" }, false],
    ] as const) {
      const w = withFollowups();
      await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
      const reply = await confirm(w, settleFollowups);
      failOnce(w, "updateIssue", "#5");
      await expect(settleFollowups(context(w), "#1", reply)).rejects.toThrow(
        "transient",
      );
      // Someone else moves it to the same list; only the approved result counts.
      Object.assign(w.issues.get("#5") ?? {}, {
        parent: { identifier: "#9" },
        state,
      });
      const again = settleFollowups(context(w), "#1", reply);
      if (closes) expect(await again).toMatchObject({ closed: true });
      else await expect(again).rejects.toThrow("changed state");
      expect(w.epic.state.type).toBe(closes ? "completed" : "started");
    }
  });

  test("does not count a child someone else moved out as its own", async () => {
    const w = withFollowups();
    await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
    const reply = await confirm(w, settleFollowups);
    (w.issues.get("#6") as ReturnType<typeof issue>).parent = null;
    await expect(settleFollowups(context(w), "#1", reply)).rejects.toThrow(
      "children changed since the verdict",
    );
    expect(w.actions).toEqual([]);
  });
});
