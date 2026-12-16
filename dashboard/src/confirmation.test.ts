import { describe, expect, it } from "bun:test";
import type {
  InboxDecisionMetadata,
  LineDecision,
  LineNeed,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { buildInboxMetadata } from "../../plugin/dispatch/lib/dashboard-inbox.ts";
import { fixture } from "../fixtures.ts";
import {
  confirmationBindings,
  confirmationSignature,
  needsConfirmation,
} from "./confirmation.ts";
import { needView } from "./needs-view.ts";
import { boundToPark, decisionRows, rowAnswer, withPick } from "./picking.ts";
import { groupedNeedView } from "./question-group-view.ts";
import type { Clock } from "./view.ts";

const CLOCK: Clock = {
  nowMs: Date.parse("2026-12-15T14:32:00.000Z"),
  timeZone: "UTC",
};

function sampleNeed(inboxPatch?: Partial<InboxDecisionMetadata>): LineNeed {
  const base = fixture("picks").line?.needs[0];
  if (base === undefined) throw new Error("picks fixture missing need");
  const decision = base.decisions[0] as LineDecision;
  const built = buildInboxMetadata(decision, {
    repo: base.repo,
    target: base.target,
    pr: base.pr,
    reason: base.reason,
    host: "host-elm",
    hostName: "Elm",
  });
  return {
    ...base,
    host: "host-elm",
    hostName: "Elm",
    decisions: [
      {
        ...decision,
        inbox: {
          ...built,
          ...inboxPatch,
        },
      },
    ],
  };
}

describe("confirmation bindings and signature", () => {
  it("invalidates confirmation when a durable binding changes", () => {
    const viewA = needView(sampleNeed(), CLOCK);
    const rowA = viewA.rows[0];
    if (rowA?.options[0] === undefined) throw new Error("missing option");
    const answers = [
      rowAnswer(rowA, withPick(rowA, null, rowA.options[0], CLOCK.nowMs)),
    ];

    const sigBase = confirmationSignature(viewA, answers, "tok-a");
    const sigQuestion = confirmationSignature(
      needView(sampleNeed({ questionId: "q_changed_00000001" }), CLOCK),
      answers,
      "tok-a",
    );
    const sigOptionVersion = confirmationSignature(
      needView(sampleNeed({ optionVersion: "opt_changed_000001" }), CLOCK),
      answers,
      "tok-a",
    );
    const sigReceiver = confirmationSignature(
      needView(
        sampleNeed({
          receiver: {
            station: "drive",
            address: "drive@example-org/web#999",
            host: "host-cedar",
            hostName: "Cedar",
          },
        }),
        CLOCK,
      ),
      answers,
      "tok-a",
    );
    const sigActor = confirmationSignature(
      needView(
        sampleNeed({ actor: { viewerLogin: "other", forgeLogin: null } }),
        CLOCK,
      ),
      answers,
      "tok-a",
    );
    const sigEvidence = confirmationSignature(
      needView(sampleNeed({ evidence: ["changed evidence"] }), CLOCK),
      answers,
      "tok-a",
    );

    expect(sigQuestion).not.toBe(sigBase);
    expect(sigOptionVersion).not.toBe(sigBase);
    expect(sigReceiver).not.toBe(sigBase);
    expect(sigActor).not.toBe(sigBase);
    expect(sigEvidence).not.toBe(sigBase);
  });

  it("extracts durable questionId, optionVersion, receiver, actor, and evidence bindings", () => {
    const view = needView(
      sampleNeed({
        actor: {
          viewerLogin: "alice@example.com",
          forgeLogin: "maintainer-a",
          device: "phone",
        },
        evidence: ["Shared-device test kept prior team name after sign-out."],
      }),
      CLOCK,
    );
    const bindings = confirmationBindings(view);
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({
      repo: view.repo,
      target: view.target,
      questionId: view.rows[0]?.inbox?.questionId,
      optionVersion: view.rows[0]?.inbox?.optionVersion,
      receiver: view.rows[0]?.inbox?.receiver,
      actor: {
        viewerLogin: "alice@example.com",
        forgeLogin: "maintainer-a",
        device: "phone",
      },
      evidence: ["Shared-device test kept prior team name after sign-out."],
    });
  });

  it("invalidates group confirmation when any listed member's optionVersion changes and excludes left-out members", () => {
    const need1 = sampleNeed({ questionId: "q_one", optionVersion: "opt_v1" });
    const need2 = {
      ...sampleNeed({ questionId: "q_two", optionVersion: "opt_v1" }),
      target: "PR #509",
      pr: 509,
      url: "https://github.com/example-org/web/pull/509",
    };
    const need2Moved: LineNeed = {
      ...need2,
      decisions: need2.decisions.map((d) => ({
        ...d,
        ...(d.inbox === undefined
          ? {}
          : { inbox: { ...d.inbox, optionVersion: "opt_v2" } }),
      })),
    };
    const v1 = needView(need1, CLOCK);
    const v2 = needView(need2, CLOCK);
    const v2Moved = needView(need2Moved, CLOCK);
    const groupA = groupedNeedView(
      { need: need1, view: v1 },
      [{ need: need2, view: v2 }],
      "grp-1",
    );
    const groupB = groupedNeedView(
      { need: need1, view: v1 },
      [{ need: need2Moved, view: v2Moved }],
      "grp-1",
    );
    const row = groupA.rows[0];
    if (row?.options[0] === undefined) throw new Error("missing group option");
    const answers = [
      rowAnswer(row, withPick(row, null, row.options[0], CLOCK.nowMs)),
    ];

    expect(confirmationSignature(groupA, answers, "tok-a")).not.toBe(
      confirmationSignature(groupB, answers, "tok-a"),
    );

    const leftOut = new Set([v2.rowKey]);
    expect(confirmationBindings(groupA, leftOut)).toHaveLength(1);
    expect(confirmationBindings(groupA, leftOut)[0]?.questionId).toBe("q_one");
    // Shared group row strips single-target inbox metadata so member 1 never leaks onto the whole group.
    expect(groupA.rows[0]?.inbox).toBeUndefined();
    expect(groupA.group?.members[0]?.rows[0]?.inbox?.questionId).toBe("q_one");
    expect(groupA.group?.members[1]?.rows[0]?.inbox?.questionId).toBe("q_two");
  });

  it("drops a kept pick when questionId or optionVersion changes even with the same digest", () => {
    const firstNeed = sampleNeed({
      questionId: "q_same_digest_1",
      optionVersion: "opt_v1",
    });
    const secondNeed = sampleNeed({
      questionId: "q_same_digest_1",
      optionVersion: "opt_v2",
    });
    const [row1] = decisionRows(firstNeed.decisions);
    const [row2] = decisionRows(secondNeed.decisions);
    if (row1?.options[0] === undefined || row2 === undefined)
      throw new Error("missing rows");
    const kept = withPick(row1, null, row1.options[0], CLOCK.nowMs);
    expect(rowAnswer(row1, kept).pick?.name).toBe(row1.options[0].name);
    const afterChange = rowAnswer(row2, kept);
    expect(afterChange.pick).toBeNull();
    expect(afterChange.dropped).toContain("Framed again");
  });

  it("narrows confirmationBindings to answered decision keys on multi-decision cards", () => {
    const base = sampleNeed({
      questionId: "q_first",
      optionVersion: "opt_v1",
    });
    const first = base.decisions[0];
    if (first === undefined) throw new Error("missing decision");
    const multi: LineNeed = {
      ...base,
      decisions: [
        { ...first, key: "D1" },
        {
          ...first,
          key: "D2",
          inbox: {
            ...(first.inbox as NonNullable<typeof first.inbox>),
            questionId: "q_second",
            optionVersion: "opt_v2",
          },
        },
      ],
    };
    const view = needView(multi, CLOCK);
    expect(confirmationBindings(view)).toHaveLength(2);
    const narrowed = confirmationBindings(view, new Set(), new Set(["D1"]));
    expect(narrowed).toHaveLength(1);
    expect(narrowed[0]?.questionId).toBe("q_first");
    expect(confirmationBindings(view, new Set(), new Set())).toHaveLength(0);
  });

  it("binds newly arrived questionId and optionVersion onto pre-Relay picks that already have parkedAt", () => {
    const withRelay = sampleNeed({
      questionId: "q_bound_1",
      optionVersion: "opt_v1",
    });
    const relayRow = needView(withRelay, CLOCK).rows[0];
    if (relayRow?.options[0] === undefined) throw new Error("missing row");
    const preRelayKept = {
      ...withPick(relayRow, null, relayRow.options[0], CLOCK.nowMs),
      framing: { digest: relayRow.framing.digest, parkedAt: withRelay.since },
    };
    const bound = boundToPark(relayRow, preRelayKept);
    expect(bound).not.toBeNull();
    expect(bound?.framing.questionId).toBe("q_bound_1");
    expect(bound?.framing.optionVersion).toBe("opt_v1");
  });

  it("preserves ADR-0023 confirmation requirements for Send and guarded Copy", () => {
    expect(needsConfirmation("send", 0)).toBe(true);
    expect(needsConfirmation("copy", 1)).toBe(true);
    expect(needsConfirmation("copy", 0)).toBe(false);
  });
});
