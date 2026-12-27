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
import {
  prepareSweepTracker,
  validateSweepRemainder,
} from "../../../../packages/harness/src/skills/do-item/lib/epic-sweep-tracker.ts";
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
  report = verdict === "ACCEPT"
    ? "## Report\n\nMet."
    : "## Report\n\nMet.\n\n### Nothing proposed",
): Promise<string> {
  const { snapshot } = await readAcceptance(w.tracker, "#1", {
    ...w.options,
    scope: w.scope(),
  });
  return w.addComment(
    "#1",
    formatVerdictComment(snapshot, verdict, report, WRITER, AT),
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

type Run = typeof closeAccepted;

/** Dry-run the mode and post the printed line as a person; the reply's link. */
async function confirm(
  w: World,
  run: Run,
  scope?: ScopeAssessment,
): Promise<string> {
  const dry = await run(context(w, scope), "#1", undefined);
  return w.reply("#1", `Looks right.\n${String(dry.confirmation)}`);
}

/** Dry-run the mode, then confirm with the printed line and run it. */
async function confirmed(w: World, run: Run, scope?: ScopeAssessment) {
  const reply = await confirm(w, run, scope);
  return run(context(w, scope), "#1", reply);
}

type Method = Exclude<
  {
    [K in keyof World["tracker"]]: World["tracker"][K] extends (
      ...args: never[]
    ) => Promise<unknown>
      ? K
      : never;
  }[keyof World["tracker"]],
  undefined
>;

/** Run `act` around every call of a tracker method, before it or after it. */
function around(
  w: World,
  method: Method,
  when: "before" | "after",
  act: (key: string, calls: number) => unknown,
): void {
  const tracker = w.tracker as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  const original = tracker[method] as (typeof tracker)[string];
  let calls = 0;
  tracker[method] = async (...args) => {
    calls += 1;
    const key = String(args[0]);
    if (when === "before") await act(key, calls);
    const result = await original(...args);
    if (when === "after") await act(key, calls);
    return result;
  };
}

/** Fail the first call of a tracker method that names `key`. */
function failOnce(w: World, method: Method, key: string): void {
  let failed = false;
  around(w, method, "before", (called) => {
    if (failed || called !== key) return;
    failed = true;
    throw new Error("transient");
  });
}

const count = (w: World, action: string) =>
  w.actions.filter((entry) => entry === action).length;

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

/** Act after every tracker write, numbered from 1 across all of them. */
function afterWrites(
  w: World,
  act: (method: Method, key: string, writes: number) => unknown,
): void {
  let writes = 0;
  for (const method of [
    "relate",
    "postComment",
    "updateIssue",
    "transition",
  ] as const)
    around(w, method, "after", (key) => {
      writes += 1;
      return act(method, key, writes);
    });
}

const TODO = { name: "Todo", type: "unstarted" } as const;
const STARTED = { name: "In Progress", type: "started" } as const;

/** Remove one comment of the epic, as a person deletes it. */
const withdraw = (w: World, url: string) =>
  w.comments.set(
    "#1",
    (w.comments.get("#1") ?? []).filter((comment) => comment.url !== url),
  );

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
    const untitled = finished();
    await recordVerdict(
      untitled,
      "ACCEPT",
      {},
      "## Proposed bugs\n\nExport loses a row.",
    );
    await expect(
      closeAccepted(context(untitled), "#1", undefined),
    ).rejects.toThrow("without a title");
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
    test(`${verdict}: is finished after a cut behind any write, in the same order and once`, async () => {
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
      for (const cut of all.keys()) {
        const { w, reply } = await start();
        afterWrites(w, (_method, _key, writes) => {
          if (writes === cut + 1) throw new Error("cut");
        });
        await expect(run(context(w), "#1", reply)).rejects.toThrow("cut");
        expect(w.actions).toEqual(all.slice(0, cut + 1));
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
