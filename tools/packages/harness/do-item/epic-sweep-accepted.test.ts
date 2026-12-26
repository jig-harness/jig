import { describe, expect, test } from "bun:test";
import type { EpicVerdict } from "../../../../packages/harness/src/shared/epic-closure.ts";
import {
  formatVerdictComment,
  readAcceptance,
} from "../../../../packages/harness/src/shared/pickup/epic-acceptance.ts";
import {
  type AcceptedContext,
  closeAccepted,
  settleFollowups,
} from "../../../../packages/harness/src/skills/do-item/lib/epic-sweep-accepted.ts";
import type { ScopeAssessment } from "../../../../packages/harness/src/shared/pickup/epic-sweep-plan.ts";
import { prepareSweepTracker } from "../../../../packages/harness/src/skills/do-item/lib/epic-sweep-tracker.ts";
import {
  issue,
  world,
} from "../../../../plugin/shared/__tests__/tracker/epic-acceptance-world.ts";

const WRITER = { host: "sha256:0123456789abcdef" };
const AT = "2026-12-14T00:00:00.000Z";

type World = ReturnType<typeof world>;

/** Record a verdict comment for the epic as it stands, bypassing the poster's checks. */
async function recordVerdict(
  w: World,
  verdict: EpicVerdict,
  fields: Parameters<World["addComment"]>[2] = {},
): Promise<string> {
  const { snapshot } = await readAcceptance(w.tracker, "#1", {
    ...w.options,
    scope: w.scope(),
  });
  return w.addComment(
    "#1",
    formatVerdictComment(snapshot, verdict, "## Report\n\nMet.", WRITER, AT),
    fields,
  );
}

function context(
  w: World,
  scope: ScopeAssessment = w.scope(),
): AcceptedContext {
  return {
    tracker: w.tracker,
    vocabulary: w.vocabulary,
    personChecks: "#9",
    scope,
    integration: w.integration,
  };
}

function finished(options: Parameters<typeof world>[0] = {}): World {
  const w = world(options);
  w.addChild("#2", "done");
  w.addChild("#3", "canceled");
  w.issues.set("#9", issue("#9", { title: "Standing person checks" }));
  return w;
}

/** Dry-run the mode, then confirm with the printed line and run it. */
async function confirmed(
  w: World,
  run: typeof closeAccepted,
  scope?: ScopeAssessment,
) {
  const dry = await run(context(w, scope), "#1", undefined);
  const reply = w.reply("#1", `Looks right.\n${String(dry.confirmation)}`);
  return run(context(w, scope), "#1", reply);
}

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
    const dry = await closeAccepted(context(w), "#1", undefined);
    const reply = w.reply("#1", String(dry.confirmation));
    const issueComments = w.tracker.issueComments;
    let reads = 0;
    w.tracker.issueComments = async (key) => {
      if (key === "#1" && ++reads === 2) w.addChild("#8", "in_progress");
      return issueComments(key);
    };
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

/** An epic whose designed scope is delivered with a person check, an ordinary tail and operator steps. */
function withFollowups(): World {
  const w = finished({
    labels: ["epic", "manual-ops"],
    description:
      "## Goal\n\nShip.\n\n## Operator Checklist\n\n- [ ] Rotate the key",
  });
  w.addChild("#5", "in_progress", ["hitl"]);
  w.addChild("#6", "todo", ["pr-followup"]);
  return w;
}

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
    const dry = await settleFollowups(context(w), "#1", undefined);
    const reply = w.reply("#1", String(dry.confirmation));
    const updateIssue = w.tracker.updateIssue;
    w.tracker.updateIssue = async (key, patch) => {
      await updateIssue(key, patch);
      if (key === "#6") w.addChild("#8", "done");
    };
    await expect(settleFollowups(context(w), "#1", reply)).rejects.toThrow(
      "children changed while its follow-ups were moved",
    );
    expect(w.epic.state.type).toBe("started");
  });

  test("does not close when a newer verdict lands while the children move", async () => {
    const w = withFollowups();
    await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
    const dry = await settleFollowups(context(w), "#1", undefined);
    const reply = w.reply("#1", String(dry.confirmation));
    const updateIssue = w.tracker.updateIssue;
    w.tracker.updateIssue = async (key, patch) => {
      await updateIssue(key, patch);
      if (key === "#6") await recordVerdict(w, "REJECT");
    };
    await expect(settleFollowups(context(w), "#1", reply)).rejects.toThrow(
      "verdict changed since the confirmation",
    );
    expect(w.epic.state.type).toBe("started");
  });

  test("records the operator steps once when a settlement is repeated", async () => {
    const w = withFollowups();
    await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
    const dry = await settleFollowups(context(w), "#1", undefined);
    const reply = w.reply("#1", String(dry.confirmation));
    const relate = w.tracker.relate;
    let failOnce = true;
    w.tracker.relate = async (...args) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("transient");
      }
      return relate(...args);
    };
    await expect(settleFollowups(context(w), "#1", reply)).rejects.toThrow(
      "transient",
    );
    await settleFollowups(context(w), "#1", reply);
    expect(w.comments.get("#9")).toHaveLength(1);
    expect(w.actions.filter((action) => action === "comment #9")).toHaveLength(
      1,
    );
  });

  test("refuses, rather than reporting success, when the epic closes mid-settlement", async () => {
    const w = withFollowups();
    await recordVerdict(w, "ACCEPT-WITH-FOLLOWUPS");
    const dry = await settleFollowups(context(w), "#1", undefined);
    const reply = w.reply("#1", String(dry.confirmation));
    const getIssue = w.tracker.getIssue;
    w.tracker.getIssue = async (key) => {
      if (key === "#9") w.epic.state = { name: "Done", type: "completed" };
      return getIssue(key);
    };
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

describe("the waiver sweep beside the verdict modes", () => {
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
