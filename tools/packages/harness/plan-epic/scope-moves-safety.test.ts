/**
 * What keeps a move from writing what it should not: every move checked
 * before the run's first write, a record withdrawn when the move is refused
 * late, comments and issues only trusted when the planner can vouch for them,
 * a destination that is a real open epic, the follow-up epic found again by
 * the key the epic recorded, and a relation a move leaves behind.
 */
import { describe, expect, it } from "bun:test";
import {
  applyPlan,
  MoveRefusedError,
  PartialApplyError,
} from "../../../../packages/harness/src/skills/plan-epic/lib/apply.ts";
import { computeChangeset } from "../../../../packages/harness/src/skills/plan-epic/lib/changeset.ts";
import { moveToken } from "../../../../packages/harness/src/skills/plan-epic/lib/move.ts";
import {
  markerLine,
  movesMarkers,
} from "../../../../packages/harness/src/skills/plan-epic/lib/move-record.ts";
import {
  PENDING_HOLD_REASON,
  PENDING_MOVE_LANE,
} from "../../../../packages/harness/src/skills/plan-epic/lib/placement.ts";
import { checkPlan } from "../../../../packages/harness/src/skills/plan-epic/lib/plan.ts";
import type { StartEvidence } from "../../../../packages/harness/src/skills/plan-epic/lib/start-evidence.ts";
import { readExecutionPlan } from "../../../../packages/harness/src/shared/pickup/execution-plan.ts";
import { ctx, descriptionOf, now } from "./apply-fixtures.ts";
import {
  followUps,
  has,
  movePlan,
  NEW_EPIC,
  read,
  records,
  waiting,
  withEvidence,
} from "./move-fixtures.ts";
import { memoryIssue, memoryState } from "./memory-tracker.ts";
import { addChild } from "./placement-fixtures.ts";

const TOKEN = moveToken("ENG-1", "ENG-3", NEW_EPIC);

describe("every move is checked before the run writes anything", () => {
  it("writes nothing at all, not even a closure, when a moved child has an open pull request", async () => {
    const t = await waiting();
    addChild(t, "ENG-4");
    const p = movePlan(NEW_EPIC, {
      closures: [{ issue: "ENG-4", as: "canceled", reason: "not needed" }],
    });
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    t.writes.length = 0;
    const open: StartEvidence = async (key) =>
      key === "ENG-3" ? "a linked pull request of ENG-3 is open" : null;
    await expect(
      applyPlan(
        t,
        "ENG-1",
        p,
        first.digest,
        withEvidence(undefined, open),
        now,
      ),
    ).rejects.toBeInstanceOf(MoveRefusedError);
    expect(t.writes).toEqual([]);
    expect(t.issue("ENG-4").state.type).toBe("unstarted");
  });
});

describe("a move refused after its record was posted", () => {
  it("withdraws the record, and a rerun records the move again and completes it", async () => {
    const t = await waiting();
    const p = movePlan();
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    // The third look at the child is the one before the reparenting.
    let looks = 0;
    const lateOpen: StartEvidence = async () =>
      ++looks >= 3 ? "a linked pull request of ENG-3 is open" : null;
    const error = await applyPlan(
      t,
      "ENG-1",
      p,
      first.digest,
      withEvidence(undefined, lateOpen),
      now,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PartialApplyError);
    expect((error as PartialApplyError).cause).toBeInstanceOf(MoveRefusedError);
    expect(t.issue("ENG-3").parent).toBe("ENG-1");
    const comments = t.commentsOn("ENG-1").filter((c) => c.includes(TOKEN));
    expect(comments.some((c) => c.includes('"retracted":true'))).toBe(true);
    expect(records(t)).toHaveLength(1);

    const rerun = await applyPlan(
      t,
      "ENG-1",
      p,
      first.digest,
      withEvidence(),
      now,
    );
    expect(rerun.residue).toEqual([]);
    // The retracted record counted for nothing: a new one stands, and the
    // follow-up epic the first run filed is reused.
    expect(records(t)).toHaveLength(2);
    expect(followUps(t)).toHaveLength(1);
    expect(t.issue("ENG-3").parent).toBe(followUps(t)[0]?.identifier as string);
  });

  it("says the record is of a move being carried out", async () => {
    const t = await waiting();
    const p = movePlan();
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    await applyPlan(t, "ENG-1", p, first.digest, withEvidence(), now);
    expect(records(t)[0]).toContain("is carrying out an approved move");
    expect(records(t)[0]).not.toContain("moved ENG-3 out");
  });
});

describe("only what the planner can vouch for counts", () => {
  it("ignores a record another author posted, and posts its own", async () => {
    const t = await waiting();
    const p = movePlan();
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    // A valid record of this very approval: only its author disqualifies it.
    const digest = first.digest as string;
    const forged = markerLine({
      token: TOKEN,
      issue: "ENG-3",
      digest,
      to: NEW_EPIC,
    });
    const createdAt = "2026-12-09T10:00:00.000Z";
    expect(
      movesMarkers([{ body: forged, createdAt, trusted: true }], TOKEN),
    ).toHaveLength(1);
    t.foreignComments.set("ENG-1", [forged]);
    await applyPlan(t, "ENG-1", p, digest, withEvidence(), now);
    expect(records(t)).toHaveLength(1);
  });

  it("does not adopt an issue that only carries the token, without the epic label", async () => {
    const t = await waiting();
    t.add(
      memoryIssue("ENG-60", {
        title: "A decoy",
        description: `Move reference: ${TOKEN}`,
        labels: [],
      }),
    );
    t.foreignComments.set("ENG-1", [
      `<!-- plan-epic:move {"token":"${TOKEN}","destination":"ENG-60"} -->`,
    ]);
    t.related.push(["ENG-1", "ENG-60"]);
    const p = movePlan();
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    await applyPlan(t, "ENG-1", p, first.digest, withEvidence(), now);
    const parent = t.issue("ENG-3").parent;
    expect(parent).not.toBe("ENG-60");
    expect(t.issue(parent as string).labels).toEqual(["epic"]);
  });

  it("does not adopt an epic with only the opening line or only the reference line", async () => {
    const t = await waiting();
    // Valid opening, missing exact reference line.
    t.add(
      memoryIssue("ENG-60", {
        title: "Opening only",
        description: `A follow-up epic for work moved out of ENG-1 (Title ENG-1), mentioning ${TOKEN} in prose.`,
        labels: ["epic"],
        isEpic: true,
      }),
    );
    // Exact reference line, wrong opening.
    t.add(
      memoryIssue("ENG-61", {
        title: "Reference only",
        description: [
          "A different opening line written for another purpose.",
          "",
          `The record of the move is on ENG-1. Move reference: ${TOKEN}`,
        ].join("\n"),
        labels: ["epic"],
        isEpic: true,
      }),
    );
    const p = movePlan();
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    await applyPlan(t, "ENG-1", p, first.digest, withEvidence(), now);
    const parent = t.issue("ENG-3").parent;
    expect(parent).not.toBe("ENG-60");
    expect(parent).not.toBe("ENG-61");
    expect(followUps(t)).toHaveLength(3);
    expect(t.issue(parent as string).description).toContain(
      `Move reference: ${TOKEN}`,
    );
  });

  it("reads the epic again after posting the record so a destination recorded meanwhile is seen", async () => {
    const t = await waiting();
    t.add(
      memoryIssue("ENG-90", {
        title: "Follow-up: outside work",
        description: [
          "A follow-up epic for work moved out of ENG-1 (Title ENG-1), whose designed scope does not need it. It is filed without a priority and unassigned: a person sets its priority and decides when it starts.",
          "",
          `The record of the move is on ENG-1. Move reference: ${TOKEN}`,
        ].join("\n"),
        labels: ["epic"],
        isEpic: true,
      }),
    );
    // The epic's relations and the search cannot answer: only a fresh read of
    // its comments can find the recorded destination.
    const relations = t.listRelations.bind(t);
    t.listRelations = async (key) => (key === "ENG-1" ? [] : relations(key));
    t.searchIssues = async () => [];
    const p = movePlan();
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    let posted = false;
    t.failOn = (operation, args) => {
      if (operation === "postComment" && args === "ENG-1" && !posted) {
        posted = true;
        t.comments.set("ENG-1", [
          ...t.commentsOn("ENG-1"),
          `<!-- plan-epic:move {"token":"${TOKEN}","destination":"ENG-90"} -->`,
        ]);
      }
      return undefined;
    };
    await applyPlan(t, "ENG-1", p, first.digest, withEvidence(), now);
    expect(posted).toBe(true);
    expect(followUps(t)).toHaveLength(1);
    expect(t.issue("ENG-3").parent).toBe("ENG-90");
    expect(t.issue("ENG-90").parent).toBeNull();
  });

  it("reports the move row unverified when re-reading comments fails after posting the record", async () => {
    const t = await waiting();
    const p = movePlan();
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    let posted = false;
    const origPost = t.postComment.bind(t);
    t.postComment = async (key, body) => {
      await origPost(key, body);
      if (key === "ENG-1") posted = true;
    };
    const origList = t.issueComments.bind(t);
    t.issueComments = async (key) => {
      if (posted && key === "ENG-1") throw new Error("read failed");
      return origList(key);
    };
    const error = await applyPlan(
      t,
      "ENG-1",
      p,
      first.digest,
      withEvidence(),
      now,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PartialApplyError);
    expect(
      (error as PartialApplyError).unverified.some((r) =>
        r.key.startsWith("move:ENG-3:"),
      ),
    ).toBe(true);
    expect(records(t)).toHaveLength(1);
  });

  it("reuses a trusted recorded destination whose opening was edited while keeping the reference line", async () => {
    const t = await waiting();
    t.add(
      memoryIssue("ENG-90", {
        title: "Edited follow-up",
        description: [
          "Human-edited opening text.",
          "",
          `The record of the move is on ENG-1. Move reference: ${TOKEN}`,
        ].join("\n"),
        labels: ["epic"],
        isEpic: true,
      }),
    );
    t.comments.set("ENG-1", [
      `<!-- plan-epic:move {"token":"${TOKEN}","destination":"ENG-90"} -->`,
    ]);
    const p = movePlan();
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    await applyPlan(t, "ENG-1", p, first.digest, withEvidence(), now);
    expect(followUps(t)).toHaveLength(1);
    expect(t.issue("ENG-3").parent).toBe("ENG-90");
  });

  it("refuses instead of duplicating when a trusted recorded destination lost its reference line", async () => {
    const t = await waiting();
    t.add(
      memoryIssue("ENG-90", {
        title: "Edited follow-up",
        description: "Rewritten without the move reference.",
        labels: ["epic"],
        isEpic: true,
      }),
    );
    t.comments.set("ENG-1", [
      `<!-- plan-epic:move {"token":"${TOKEN}","destination":"ENG-90"} -->`,
    ]);
    const p = movePlan();
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    const error = await applyPlan(
      t,
      "ENG-1",
      p,
      first.digest,
      withEvidence(),
      now,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PartialApplyError);
    expect((error as PartialApplyError).cause).toBeInstanceOf(MoveRefusedError);
    expect(followUps(t)).toHaveLength(1);
    expect(t.issue("ENG-3").parent).toBe("ENG-1");
  });

  it("keeps a recorded destination that the read after posting the record no longer lists", async () => {
    const t = await waiting();
    t.add(
      memoryIssue("ENG-90", {
        title: "Edited follow-up",
        description: [
          "Human-edited opening text.",
          "",
          `The record of the move is on ENG-1. Move reference: ${TOKEN}`,
        ].join("\n"),
        labels: ["epic"],
        isEpic: true,
      }),
    );
    const destination = `<!-- plan-epic:move {"token":"${TOKEN}","destination":"ENG-90"} -->`;
    t.comments.set("ENG-1", [destination]);
    const p = movePlan();
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    let posted = false;
    const origPost = t.postComment.bind(t);
    t.postComment = async (key, body) => {
      await origPost(key, body);
      if (key === "ENG-1") posted = true;
    };
    const origList = t.issueComments.bind(t);
    t.issueComments = async (key) => {
      const { uuid, comments } = await origList(key);
      return {
        uuid,
        comments:
          posted && key === "ENG-1"
            ? comments.filter((c) => c.body !== destination)
            : comments,
      };
    };
    await applyPlan(t, "ENG-1", p, first.digest, withEvidence(), now);
    expect(followUps(t)).toHaveLength(1);
    expect(t.issue("ENG-3").parent).toBe("ENG-90");
  });

  it("keeps the newer of two seen destinations when the read after posting drops it", async () => {
    const t = await waiting();
    for (const key of ["ENG-90", "ENG-91"])
      t.add(
        memoryIssue(key, {
          title: `Follow-up ${key}`,
          description: [
            "Human-edited opening text.",
            "",
            `The record of the move is on ENG-1. Move reference: ${TOKEN}`,
          ].join("\n"),
          labels: ["epic"],
          isEpic: true,
        }),
      );
    const older = `<!-- plan-epic:move {"token":"${TOKEN}","destination":"ENG-90"} -->`;
    const newer = `<!-- plan-epic:move {"token":"${TOKEN}","destination":"ENG-91"} -->`;
    t.comments.set("ENG-1", [older, newer]);
    const p = movePlan();
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    let posted = false;
    const origPost = t.postComment.bind(t);
    t.postComment = async (key, body) => {
      await origPost(key, body);
      if (key === "ENG-1") posted = true;
    };
    const origList = t.issueComments.bind(t);
    t.issueComments = async (key) => {
      const { uuid, comments } = await origList(key);
      return {
        uuid,
        comments:
          posted && key === "ENG-1"
            ? comments.filter((c) => c.body !== newer)
            : comments,
      };
    };
    await applyPlan(t, "ENG-1", p, first.digest, withEvidence(), now);
    expect(t.issue("ENG-3").parent).toBe("ENG-91");
  });

  it("refuses to reparent when a newer retraction stands after the record is posted", async () => {
    const t = await waiting();
    const p = movePlan();
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    const origPost = t.postComment.bind(t);
    let retracted = false;
    t.postComment = async (key, body) => {
      await origPost(key, body);
      if (key === "ENG-1" && !retracted && body.includes(`"issue":"ENG-3"`)) {
        retracted = true;
        await origPost(
          key,
          `<!-- plan-epic:move {"token":"${TOKEN}","retracted":true} -->`,
        );
      }
    };
    const error = await applyPlan(
      t,
      "ENG-1",
      p,
      first.digest,
      withEvidence(),
      now,
    ).catch((e: unknown) => e);
    expect(retracted).toBe(true);
    expect(error).toBeInstanceOf(PartialApplyError);
    expect((error as PartialApplyError).cause).toBeInstanceOf(MoveRefusedError);
    expect(followUps(t)).toHaveLength(0);
    expect(t.issue("ENG-3").parent).toBe("ENG-1");
  });

  it("refuses before writing when trusted destination markers tie at the same newest time", async () => {
    const t = await waiting();
    t.issueComments = async () => ({
      uuid: "ENG-1",
      comments: [
        {
          body: `<!-- plan-epic:move {"token":"${TOKEN}","destination":"ENG-90"} -->`,
          trusted: true,
          createdAt: "2026-12-09T10:00:00.000Z",
        },
        {
          body: `<!-- plan-epic:move {"token":"${TOKEN}","destination":"ENG-91"} -->`,
          trusted: true,
          createdAt: "2026-12-09T10:00:00.000Z",
        },
      ],
    });
    const p = movePlan();
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    t.writes.length = 0;
    const error = await applyPlan(
      t,
      "ENG-1",
      p,
      first.digest,
      withEvidence(),
      now,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PartialApplyError);
    expect((error as PartialApplyError).cause).toBeInstanceOf(MoveRefusedError);
    expect((error as PartialApplyError).applied).toEqual([]);
    expect((error as PartialApplyError).unverified).toEqual([]);
    expect(t.writes).toEqual([]);
  });
});

describe("an existing destination epic", () => {
  const refuse = async (
    setup: (t: Awaited<ReturnType<typeof waiting>>) => void,
  ) => {
    const t = await waiting();
    t.add(memoryIssue("ENG-90", { isEpic: true, labels: ["epic"] }));
    setup(t);
    const p = movePlan({ epic: "ENG-90" });
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    t.writes.length = 0;
    const error = await applyPlan(
      t,
      "ENG-1",
      p,
      first.digest,
      withEvidence(),
      now,
    ).catch((e: unknown) => e);
    // Refused before the run's first write: no record, nothing else.
    expect(error).toBeInstanceOf(MoveRefusedError);
    expect(t.writes).toEqual([]);
    expect(t.issue("ENG-3").parent).toBe("ENG-1");
  };

  it("must be an epic", () =>
    refuse((t) => {
      t.issue("ENG-90").isEpic = false;
    }));
  it("must be unassigned", () =>
    refuse((t) => {
      t.issue("ENG-90").assignee = "someone";
    }));
  it("must not have started", () =>
    refuse((t) => {
      t.issue("ENG-90").state = memoryState("in_progress");
    }));

  it("withdraws the record when it is refused after the record was posted", async () => {
    const t = await waiting();
    t.add(memoryIssue("ENG-90", { isEpic: true, labels: ["epic"] }));
    const p = movePlan({ epic: "ENG-90" });
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    // Someone takes the destination just after the record is posted.
    t.failOn = (operation) => {
      if (operation === "postComment") t.issue("ENG-90").assignee = "someone";
      return undefined;
    };
    const error = await applyPlan(
      t,
      "ENG-1",
      p,
      first.digest,
      withEvidence(),
      now,
    ).catch((e: unknown) => e);
    expect((error as PartialApplyError).cause).toBeInstanceOf(MoveRefusedError);
    const token = moveToken("ENG-1", "ENG-3", { epic: "ENG-90" });
    expect(
      t
        .commentsOn("ENG-1")
        .filter((c) => c.includes(token) && c.includes('"retracted":true')),
    ).toHaveLength(1);
    expect(t.issue("ENG-3").parent).toBe("ENG-1");
  });

  it("is refused offline when the snapshot knows it has started", async () => {
    const t = await waiting();
    t.add(memoryIssue("ENG-90", { isEpic: true, labels: ["epic"] }));
    t.issue("ENG-90").state = memoryState("in_progress");
    t.block("ENG-90", "ENG-3");
    const problems = checkPlan(await read(t), movePlan({ epic: "ENG-90" }));
    expect(problems.join("\n")).toContain("ENG-90 is In Progress");
  });
});

describe("the follow-up epic's key is recorded when it is filed", () => {
  it("is found again from the epic's own comments when the links and the search cannot answer", async () => {
    const t = await waiting();
    const p = movePlan();
    const first = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    t.failOn = (operation) =>
      operation === "relate" ? new Error("the tracker is down") : undefined;
    await applyPlan(t, "ENG-1", p, first.digest, withEvidence(), now).catch(
      () => undefined,
    );
    const filed = followUps(t)[0]?.identifier as string;
    expect(
      t.commentsOn("ENG-1").some((c) => c.includes(`"destination":"${filed}"`)),
    ).toBe(true);

    t.failOn = (operation, args) =>
      operation === "searchIssues" ||
      (operation === "listRelations" && args === "ENG-1")
        ? new Error("not to be asked")
        : undefined;
    await applyPlan(t, "ENG-1", p, first.digest, withEvidence(), now);
    expect(followUps(t)).toHaveLength(1);
    expect(t.issue("ENG-3").parent).toBe(filed);
    expect(has(t, filed, "ENG-1")).toBe(true);
  });
});

describe("a relation a moved child leaves behind", () => {
  it("keeps the run provisional and holds both ends", async () => {
    const t = await waiting();
    t.block("ENG-2", "ENG-3");
    const p = movePlan();
    const snap = await read(t);
    const cs = computeChangeset(snap, p);
    expect(cs.rows.map((r) => r.op.op).sort()).toEqual([
      "move",
      "removeRelation",
      "renderPlan",
    ]);
    const r = await applyPlan(t, "ENG-1", p, null, withEvidence(), now);
    expect(r.provisional).toBe(true);
    const block = readExecutionPlan(descriptionOf(t));
    expect(block?.gates.map((g) => [g.issue, g.reason])).toEqual([
      ["ENG-2", PENDING_HOLD_REASON],
      ["ENG-3", PENDING_HOLD_REASON],
    ]);
    expect(block?.steps.find((s) => s.issue === "ENG-3")?.lane).toBe(
      PENDING_MOVE_LANE,
    );
    expect(t.blocks).toEqual([
      ["ENG-77", "ENG-3"],
      ["ENG-2", "ENG-3"],
    ]);
    void ctx;
  });
});
