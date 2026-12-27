import { describe, expect, test } from "bun:test";
import {
  closeAccepted,
  settleFollowups,
} from "../../../../packages/harness/src/skills/do-item/lib/epic-sweep-accepted.ts";
import type { ScopeAssessment } from "../../../../packages/harness/src/shared/pickup/epic-sweep-plan.ts";
import {
  prepareSweepTracker,
  validateSweepRemainder,
} from "../../../../packages/harness/src/skills/do-item/lib/epic-sweep-tracker.ts";
import { issue } from "../../../../plugin/shared/__tests__/tracker/epic-acceptance-world.ts";
import {
  around,
  AT,
  confirm,
  confirmed,
  context,
  count,
  finished,
  recordVerdict,
  withFollowups,
  type World,
} from "./epic-sweep-accepted-fixture.ts";

describe("--close-accepted", () => {
  test("closes a clean ACCEPT once a person confirms the printed binding", async () => {
    const w = finished();
    const verdictUrl = await recordVerdict(w, "ACCEPT");
    const dry = await closeAccepted(context(w), "#1", undefined);
    expect(dry).toMatchObject({ closed: false, verdict: { url: verdictUrl } });
    expect(String(dry.confirmation)).toMatch(
      /^Confirm close-accepted #1 sha256:[0-9a-f]{64}$/,
    );
    expect(w.actions).toEqual([]);
    const reply = w.reply("#1", String(dry.confirmation));
    expect(await closeAccepted(context(w), "#1", reply)).toMatchObject({
      closed: true,
    });
    expect(w.actions).toEqual(["comment #1", "state #1 done"]);
    expect(w.epic.state.type).toBe("completed");
    expect(await closeAccepted(context(w), "#1", reply)).toMatchObject({
      alreadyClosed: true,
    });
  });

  test("refuses ACCEPT-WITH-FOLLOWUPS, REJECT and no verdict", async () => {
    for (const verdict of ["ACCEPT-WITH-FOLLOWUPS", "REJECT"] as const) {
      const w = finished();
      await recordVerdict(w, verdict);
      await expect(closeAccepted(context(w), "#1", undefined)).rejects.toThrow(
        `is ${verdict}, not ACCEPT`,
      );
    }
    await expect(
      closeAccepted(context(finished()), "#1", undefined),
    ).rejects.toThrow("no acceptance verdict");
  });

  test("refuses an invalid newest verdict, even behind an older ACCEPT", async () => {
    const edited = finished();
    await recordVerdict(edited, "ACCEPT");
    await recordVerdict(edited, "REJECT", {
      editedAt: "2026-12-30T00:00:00.000Z",
    });
    await expect(
      closeAccepted(context(edited), "#1", undefined),
    ).rejects.toThrow("invalid newest acceptance verdict");
    const unverifiable = finished();
    await recordVerdict(unverifiable, "ACCEPT");
    await recordVerdict(unverifiable, "ACCEPT", {
      authorRepositoryWriter: null,
    });
    await expect(
      closeAccepted(context(unverifiable), "#1", undefined),
    ).rejects.toThrow("invalid newest acceptance verdict");
  });

  test("skips a verified non-writer's verdict instead of trusting it", async () => {
    const w = finished();
    await recordVerdict(w, "ACCEPT", {
      trusted: false,
      authorRepositoryWriter: false,
    });
    await expect(closeAccepted(context(w), "#1", undefined)).rejects.toThrow(
      "no acceptance verdict",
    );
  });

  test("refuses while tails, open children, operator checks or plan leftovers remain", async () => {
    const tails = finished();
    tails.addChild("#5", "todo", ["pr-followup"]);
    const open = finished();
    open.addChild("#5", "in_progress");
    const manual = finished({
      labels: ["epic", "manual-ops"],
      description: "## Operator Checklist\n\n- [ ] Rotate the key",
    });
    const leftover = finished();
    leftover.present.add("design/plan.md");
    const cases: [World, string][] = [
      [tails, "tails"],
      [open, "open children"],
      [manual, "operator check"],
      [leftover, "design/plan.md"],
    ];
    for (const [w, reason] of cases) {
      await recordVerdict(w, "ACCEPT");
      await expect(closeAccepted(context(w), "#1", undefined)).rejects.toThrow(
        reason,
      );
      expect(w.actions).toEqual([]);
    }
  });

  test("reads the epic again after the confirmation and refuses what changed", async () => {
    const w = finished();
    await recordVerdict(w, "ACCEPT");
    const reply = await confirm(w, closeAccepted);
    let reads = 0;
    around(w, "issueComments", "before", (key) => {
      if (key === "#1" && ++reads === 2) w.addChild("#8", "in_progress");
    });
    await expect(closeAccepted(context(w), "#1", reply)).rejects.toThrow(
      "children changed",
    );
    expect(w.epic.state.type).toBe("started");
  });

  test("refuses an epic that was canceled", async () => {
    const w = finished();
    await recordVerdict(w, "ACCEPT");
    await w.tracker.transition("#1", "canceled");
    await expect(closeAccepted(context(w), "#1", undefined)).rejects.toThrow(
      "canceled",
    );
  });

  test("re-checks the status pages on the integration branch at closing time", async () => {
    const w = finished();
    await recordVerdict(w, "ACCEPT");
    w.present.add("ROADMAP.md");
    await expect(closeAccepted(context(w), "#1", undefined)).rejects.toThrow(
      'ROADMAP.md still carries "61."',
    );
  });

  test("refuses a verdict recorded before the children or description changed", async () => {
    const children = finished();
    await recordVerdict(children, "ACCEPT");
    children.addChild("#5", "done");
    await expect(
      closeAccepted(context(children), "#1", undefined),
    ).rejects.toThrow("children changed");
    const description = finished();
    await recordVerdict(description, "ACCEPT");
    description.epic.description += "\n\n- [ ] A new criterion";
    await expect(
      closeAccepted(context(description), "#1", undefined),
    ).rejects.toThrow("description changed");
  });

  test("refuses a confirmation that is unbound, edited, early, untrusted or elsewhere", async () => {
    const w = finished();
    await recordVerdict(w, "ACCEPT");
    const dry = await closeAccepted(context(w), "#1", undefined);
    const line = String(dry.confirmation);
    const attempts: [string, string][] = [
      [w.reply("#1", "Confirm close-accepted #1 sha256:00"), "last line"],
      [w.reply("#1", line, { editedAt: AT }), "edited"],
      [
        w.reply("#1", line, { createdAt: "2026-11-01T00:00:00.000Z" }),
        "after the verdict",
      ],
      [
        w.reply("#1", line, { trusted: false, authorRepositoryWriter: false }),
        "trusted person",
      ],
      [w.reply("#2", line), "reply on #1"],
    ];
    for (const [reply, reason] of attempts)
      await expect(closeAccepted(context(w), "#1", reply)).rejects.toThrow(
        reason,
      );
    // A confirmation of one scope input does not authorize another.
    const reply = w.reply("#1", line);
    const other = w.scope({ roadmap: { path: "ROADMAP.md", heading: "61." } });
    await expect(closeAccepted(context(w, other), "#1", reply)).rejects.toThrow(
      "last line",
    );
    expect(w.actions).toEqual([]);
  });
});

describe("--settle-followups", () => {
  test("extracts the bound tails, records the operator steps and closes on one confirmation", async () => {
    const w = withFollowups();
    await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
    const dry = await settleFollowups(context(w), "#1", undefined);
    expect(dry).toMatchObject({
      binding: {
        personTails: ["#5"],
        ordinaryTails: ["#6"],
        openChildren: [],
        operatorSteps: ["Rotate the key"],
      },
      closed: false,
    });
    expect(w.actions).toEqual([]);
    const result = await confirmed(w, settleFollowups);
    expect(result).toMatchObject({ closed: true, statusLeftovers: [] });
    expect(w.actions).toEqual([
      "comment #9",
      "link #5 #1",
      "comment #5",
      "parent #5 #9",
      "link #6 #1",
      "comment #6",
      "parent #6 null",
      "state #6 backlog",
      "comment #1",
      "state #1 done",
    ]);
    expect(w.epic.state.type).toBe("completed");
    expect(w.comments.get("#1")?.at(-1)?.body).toContain(
      "Moved to the standing person-checks list #9: #5.\n\nMoved out of the epic: #6.",
    );
    expect(w.issues.get("#6")?.parent).toBeNull();
    expect(w.relations.get("#6")).toEqual([{ type: "related", issue: "#1" }]);
    expect(await settleFollowups(context(w), "#1", undefined)).toMatchObject({
      alreadyClosed: true,
    });
  });

  test("moves open ordinary children out with a link, keeping work under way in its state", async () => {
    const w = finished();
    w.addChild("#5", "in_progress");
    w.addChild("#6", "todo");
    await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
    const dry = await settleFollowups(context(w), "#1", undefined);
    expect(dry).toMatchObject({
      binding: { ordinaryTails: [], openChildren: ["#5", "#6"] },
    });
    expect(w.actions).toEqual([]);
    expect(await confirmed(w, settleFollowups)).toMatchObject({ closed: true });
    expect(w.actions).toEqual([
      "link #5 #1",
      "comment #5",
      "parent #5 null",
      "link #6 #1",
      "comment #6",
      "parent #6 null",
      "state #6 backlog",
      "comment #1",
      "state #1 done",
    ]);
    expect(w.issues.get("#5")?.state.type).toBe("started");
    expect(w.epic.state.type).toBe("completed");
  });

  test("closes with nothing to move, naming the status-page entries left", async () => {
    const w = finished();
    w.present.add("ROADMAP.md");
    await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
    const dry = await settleFollowups(context(w), "#1", undefined);
    expect(dry).toMatchObject({ statusLeftovers: ['ROADMAP.md "61."'] });
    expect(await confirmed(w, settleFollowups)).toMatchObject({ closed: true });
    expect(w.comments.get("#1")?.at(-1)?.body).toContain(
      'Status-page entries still to remove: ROADMAP.md "61.".',
    );
  });

  test("names the filed follow-ups, a started bug among them, and refuses an abandoned or unlinked one", async () => {
    const w = finished();
    w.issues.set(
      "#20",
      issue("#20", {
        title: "Export drops the last row",
        state: { name: "In Progress", type: "started" },
      }),
    );
    const scope = w.scope({
      remainder: [{ title: "Export drops the last row", issue: "#20" }],
    });
    await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
    await expect(
      settleFollowups(context(w, scope), "#1", undefined),
    ).rejects.toThrow("must be related to #1");
    w.relations.set("#20", [{ type: "related", issue: "#1" }]);
    expect(
      await settleFollowups(context(w, scope), "#1", undefined),
    ).toMatchObject({
      followUps: [{ title: "Export drops the last row", issue: "#20" }],
    });
    await w.tracker.transition("#20", "canceled");
    await expect(
      settleFollowups(context(w, scope), "#1", undefined),
    ).rejects.toThrow("not canceled");
  });

  test("moves what was confirmed but does not close when a child joins meanwhile", async () => {
    const w = withFollowups();
    await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
    const reply = await confirm(w, settleFollowups);
    around(w, "updateIssue", "after", (key) => {
      if (key === "#6") w.addChild("#8", "done");
    });
    await expect(settleFollowups(context(w), "#1", reply)).rejects.toThrow(
      "children changed while its follow-ups were moved",
    );
    expect(w.epic.state.type).toBe("started");
  });

  test("does not close when a newer verdict lands while the children move", async () => {
    const w = withFollowups();
    await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
    const reply = await confirm(w, settleFollowups);
    around(w, "updateIssue", "after", (key) =>
      key === "#6" ? recordVerdict(w, "REJECT") : undefined,
    );
    await expect(settleFollowups(context(w), "#1", reply)).rejects.toThrow(
      "rejecting acceptance verdict",
    );
    expect(w.epic.state.type).toBe("started");
  });

  test("stops moving children when a rejection lands between two of them", async () => {
    const w = withFollowups();
    await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
    const reply = await confirm(w, settleFollowups);
    around(w, "updateIssue", "after", (key) =>
      key === "#5" ? recordVerdict(w, "REJECT") : undefined,
    );
    await expect(settleFollowups(context(w), "#1", reply)).rejects.toThrow(
      "rejecting acceptance verdict",
    );
    expect(w.issues.get("#6")?.parent).toEqual({ identifier: "#1" });
    expect(count(w, "comment #6")).toBe(0);
  });

  test("keeps a started ordinary tail in its state", async () => {
    const w = finished();
    w.addChild("#6", "in_progress", ["pr-followup"]);
    await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
    expect(await confirmed(w, settleFollowups)).toMatchObject({ closed: true });
    expect(w.issues.get("#6")).toMatchObject({
      parent: null,
      state: { type: "started" },
    });
  });

  test("names in the closing comment a status page it could not check", async () => {
    const w = finished({
      title: "Deliver the feature",
      description: "## Goal\n\nShip it. See ROADMAP.md.",
    });
    await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
    const dry = await settleFollowups(context(w), "#1", undefined);
    expect(dry).toMatchObject({ statusSource: "ambiguous" });
    expect(await confirmed(w, settleFollowups)).toMatchObject({ closed: true });
    expect(w.comments.get("#1")?.at(-1)?.body).toContain(
      "mentions a status page without naming its own entry",
    );
  });

  test("a confirmation names the standing list the person checks go to", async () => {
    const w = withFollowups();
    w.issues.set("#10", issue("#10", { title: "Another list" }));
    await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
    const reply = await confirm(w, settleFollowups);
    await expect(
      settleFollowups({ ...context(w), personChecks: "#10" }, "#1", reply),
    ).rejects.toThrow("last line");
    expect(w.actions).toEqual([]);
  });

  const changes: [string, Partial<World["epic"]>][] = [
    ["title", { title: "Deliver something else" }],
    ["labels", { labels: ["epic", "manual-ops"] }],
    ["state", { state: { name: "Paused", type: "unstarted" } }],
  ];
  for (const [what, change] of changes)
    test(`does not close when the epic's ${what} changes while the children move`, async () => {
      const w = finished();
      w.addChild("#6", "todo");
      await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
      const reply = await confirm(w, settleFollowups);
      around(w, "transition", "after", (key) =>
        key === "#6" ? Object.assign(w.epic, change) : undefined,
      );
      await expect(settleFollowups(context(w), "#1", reply)).rejects.toThrow(
        "the epic changed since the confirmation",
      );
      expect(count(w, "state #1 done")).toBe(0);
    });

  test("reports an epic someone else closed meanwhile only when it matches", async () => {
    for (const joined of [false, true]) {
      const w = finished();
      w.addChild("#6", "todo");
      await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
      const reply = await confirm(w, settleFollowups);
      around(w, "transition", "after", (key) => {
        if (key !== "#6") return;
        w.epic.state = { name: "Done", type: "completed" };
        if (joined) w.addChild("#8", "todo");
      });
      const run = settleFollowups(context(w), "#1", reply);
      if (joined)
        await expect(run).rejects.toThrow("cannot be reported as settled");
      else expect(await run).toMatchObject({ alreadyClosed: true });
    }
  });

  test("refuses, rather than reporting success, when the epic closes mid-settlement", async () => {
    const w = withFollowups();
    await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
    const reply = await confirm(w, settleFollowups);
    around(w, "getIssue", "before", (key) => {
      if (key === "#9") w.epic.state = { name: "Done", type: "completed" };
    });
    await expect(settleFollowups(context(w), "#1", reply)).rejects.toThrow(
      "closed before its follow-ups were settled",
    );
    expect(w.actions).toEqual([]);
  });

  test("refuses ACCEPT, REJECT, an invalid newest verdict and a stale watermark", async () => {
    for (const verdict of ["ACCEPT", "REJECT"] as const) {
      const w = withFollowups();
      await recordVerdict(w, verdict);
      await expect(
        settleFollowups(context(w), "#1", undefined),
      ).rejects.toThrow(`is ${verdict}, not ACCEPT-WITH-FOLLOWUPS`);
    }
    const invalid = withFollowups();
    await recordVerdict(invalid, "ACCEPT-WITH-FOLLOWUPS");
    await recordVerdict(invalid, "ACCEPT-WITH-FOLLOWUPS", {
      editedAt: "2026-12-30T00:00:00.000Z",
    });
    await expect(
      settleFollowups(context(invalid), "#1", undefined),
    ).rejects.toThrow("invalid newest");
    const stale = withFollowups();
    await recordVerdict(stale, "ACCEPT-WITH-FOLLOWUPS");
    stale.addChild("#7", "todo", ["pr-followup"]);
    await expect(
      settleFollowups(context(stale), "#1", undefined),
    ).rejects.toThrow("children changed");
  });

  test("a confirmation of one mode does not authorize the other", async () => {
    const w = withFollowups();
    await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
    const dry = await settleFollowups(context(w), "#1", undefined);
    const forged = String(dry.confirmation).replace(
      "settle-followups",
      "close-accepted",
    );
    const reply = w.reply("#1", forged);
    await expect(settleFollowups(context(w), "#1", reply)).rejects.toThrow(
      "last line",
    );
    expect(w.actions).toEqual([]);
  });
});

describe("what may change before the epic closes", () => {
  const modes = [
    ["ACCEPT", closeAccepted],
    ["ACCEPT-WITH-FOLLOWUPS", settleFollowups],
  ] as const;
  /** Act on the epic just as the closing comment lands, after every other check. */
  const atTheEnd = (w: World, act: () => unknown) =>
    around(w, "postComment", "after", (key) =>
      key === "#1" ? act() : undefined,
    );
  for (const [verdict, run] of modes) {
    test(`${verdict}: a rejection just before the close stops it`, async () => {
      const w = finished();
      await recordVerdict(w, verdict);
      const reply = await confirm(w, run);
      atTheEnd(w, () => recordVerdict(w, "REJECT"));
      await expect(run(context(w), "#1", reply)).rejects.toThrow(
        "verdict changed since the confirmation",
      );
      expect(w.epic.state.type).toBe("started");
    });

    test(`${verdict}: a confirmation edited or removed before the close stops it`, async () => {
      for (const [withdraw, reason] of [
        [
          (comment: { editedAt?: string | null }) => {
            comment.editedAt = AT;
            return true;
          },
          "edited",
        ],
        [() => false, "confirmation was removed"],
      ] as const) {
        const w = finished();
        await recordVerdict(w, verdict);
        const reply = await confirm(w, run);
        atTheEnd(w, () =>
          w.comments.set(
            "#1",
            (w.comments.get("#1") ?? []).filter(
              (comment) => comment.url !== reply || withdraw(comment),
            ),
          ),
        );
        await expect(run(context(w), "#1", reply)).rejects.toThrow(reason);
        expect(w.epic.state.type).toBe("started");
      }
    });
  }
});

describe("an epic changed between the confirmation and the run", () => {
  for (const [verdict, run] of [
    ["ACCEPT", closeAccepted],
    ["ACCEPT-WITH-FOLLOWUPS", settleFollowups],
  ] as const)
    test(`${verdict}: a new title or label needs a new confirmation`, async () => {
      for (const change of [
        { title: "Item 61: Deliver something else" },
        { labels: ["epic", "security"] },
      ]) {
        const w = finished();
        await recordVerdict(w, verdict);
        const reply = await confirm(w, run);
        Object.assign(w.epic, change);
        await expect(run(context(w), "#1", reply)).rejects.toThrow("last line");
        expect(w.actions).toEqual([]);
      }
    });
});

describe("the follow-ups the verdict proposes", () => {
  test("must be accounted for in the report itself", async () => {
    const w = finished();
    await recordVerdict(
      w,
      "ACCEPT-WITH-FOLLOWUPS",
      {},
      "## Gaps\n\n- Criterion 2 is unmet: no tests",
    );
    await expect(settleFollowups(context(w), "#1", undefined)).rejects.toThrow(
      "does not account for what is left",
    );
  });

  const TITLE = "Export drops the last row";
  const REPORT = `## Report\n\nMet.\n\n## Proposed follow-ups\n\n1. **${TITLE}**: small gap.`;

  function proposed(): Promise<World> {
    const w = finished();
    w.issues.set(
      "#20",
      issue("#20", {
        title: TITLE,
        state: { name: "In Progress", type: "started" },
      }),
    );
    w.relations.set("#20", [{ type: "related", issue: "#1" }]);
    return recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS", {}, REPORT).then(() => w);
  }

  test("must each be filed or declined", async () => {
    const w = await proposed();
    await expect(settleFollowups(context(w), "#1", undefined)).rejects.toThrow(
      `the verdict proposes "${TITLE}"`,
    );
    await expect(
      settleFollowups(
        context(w, w.scope({ declined: [TITLE, "Unheard of"] })),
        "#1",
        undefined,
      ),
    ).rejects.toThrow('declined names "Unheard of"');
    const filed = w.scope({ remainder: [{ title: TITLE, issue: "#20" }] });
    const declined = w.scope({ declined: [TITLE] });
    const confirmation = async (scope: ScopeAssessment) =>
      (await settleFollowups(context(w, scope), "#1", undefined)).confirmation;
    expect(await confirmation(filed)).not.toBe(await confirmation(declined));
    expect(await confirmed(w, settleFollowups, declined)).toMatchObject({
      closed: true,
      declined: [TITLE],
    });
  });

  test("need an answer on an earlier version's clean ACCEPT too", async () => {
    const w = finished();
    await recordVerdict(w, "ACCEPT", {}, REPORT);
    await expect(closeAccepted(context(w), "#1", undefined)).rejects.toThrow(
      `the verdict proposes "${TITLE}"`,
    );
    const declined = w.scope({ declined: [TITLE] });
    expect(await confirmed(w, closeAccepted, declined)).toMatchObject({
      closed: true,
      declined: [TITLE],
    });
    for (const [report, reason] of [
      ["## Proposed bugs\n\nExport loses a row.", "without a title"],
      ["### Follow-ups\n- Export loses a row", "without a title"],
      [
        `### Proposed gap sub-issues\n1. **${TITLE}**: scope.`,
        `the verdict proposes "${TITLE}"`,
      ],
    ] as const) {
      const earlier = finished();
      await recordVerdict(earlier, "ACCEPT", {}, report);
      await expect(
        closeAccepted(context(earlier), "#1", undefined),
      ).rejects.toThrow(reason);
    }
  });

  test("keep the epic open when one is canceled while the children move", async () => {
    const w = await proposed();
    const scope = w.scope({ remainder: [{ title: TITLE, issue: "#20" }] });
    const reply = await confirm(w, settleFollowups, scope);
    let reads = 0;
    around(w, "issueComments", "before", (key) => {
      if (key === "#1" && ++reads === 4)
        w.issues.set("#20", {
          ...(w.issues.get("#20") as ReturnType<typeof issue>),
          state: { name: "Canceled", type: "canceled" },
        });
    });
    await expect(
      settleFollowups(context(w, scope), "#1", reply),
    ).rejects.toThrow("not canceled");
    expect(w.epic.state.type).toBe("started");
  });
});

describe("the waiver sweep beside the verdict modes", () => {
  test("takes no closed issue as remaining backlog work, whatever its state is called", async () => {
    const w = finished();
    w.relations.set("#20", [{ type: "related", issue: "#1" }]);
    const check = (type: "backlog" | "canceled" | "completed") => {
      w.issues.set("#20", issue("#20", { state: { name: "Backlog", type } }));
      return validateSweepRemainder(w.tracker, w.epic, [
        { title: "Issue #20", issue: "#20" },
      ]);
    };
    await check("backlog");
    for (const type of ["canceled", "completed"] as const)
      await expect(check(type)).rejects.toThrow("in backlog");
  });

  const replyUrl =
    "https://github.com/example/project/issues/1#issuecomment-99";
  for (const [name, fields] of [
    ["a REJECT", {}],
    ["an invalid newest", { editedAt: "2026-12-30T00:00:00.000Z" }],
  ] as const) {
    test(`refuses to close on ${name} verdict`, async () => {
      const w = finished();
      await recordVerdict(w, "ACCEPT");
      await recordVerdict(w, "REJECT", fields);
      await expect(
        prepareSweepTracker(w.tracker, {
          epic: w.epic,
          personTails: [],
          ordinaryTails: [],
          operatorSteps: [],
          replyUrl,
        }),
      ).rejects.toThrow(name === "a REJECT" ? "rejecting" : "invalid newest");
      expect(w.actions).toEqual([]);
    });
  }
});
