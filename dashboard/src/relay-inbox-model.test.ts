import { describe, expect, it } from "bun:test";
import type {
  InboxDecisionMetadata,
  LineDecision,
  LineNeed,
  LineSnapshot,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { buildInboxMetadata } from "../../plugin/dispatch/lib/dashboard-inbox.ts";
import { fixture } from "../fixtures.ts";
import { needView } from "./needs-view.ts";
import { relayWorkItems } from "./relay-model.ts";
import {
  inboxSummary,
  matchInboxSelection,
  relatedWorkId,
  resolveDecisionOutcome,
} from "./relay-inbox-model.ts";
import {
  ANSWER_POLL_MS,
  ANSWER_WAIT_MS,
  answerReadInterval,
  isWatchingAnswer,
  watchAnswer,
} from "./send-watch.ts";
import { decisionSendStatus } from "./send.tsx";
import {
  finishSend,
  isDecisionUncertain,
  sendKeyOf,
  sendStateOf,
  settleSend,
  startSend,
} from "./send-record.ts";
import type { Clock } from "./view.ts";

const CLOCK: Clock = {
  nowMs: Date.parse("2026-12-15T14:32:00.000Z"),
  timeZone: "UTC",
};

function makeNeed(patch?: Partial<InboxDecisionMetadata>): LineNeed {
  const base = fixture("picks").line?.needs[0];
  if (base === undefined) throw new Error("missing picks need");
  const {
    answerState: _staleState,
    answers: _staleAnswers,
    ...fresh
  } = base.decisions[0] as LineDecision;
  const inbox = {
    ...buildInboxMetadata(fresh, {
      repo: base.repo,
      target: base.target,
      pr: base.pr,
      reason: base.reason,
      host: "host-elm",
      hostName: "Elm",
    }),
    ...patch,
  };
  return {
    ...base,
    host: "host-elm",
    hostName: "Elm",
    decisions: [{ ...fresh, inbox }],
  };
}

describe("Relay Inbox model", () => {
  it("keeps browser send submission strictly distinct from station receipt until the station reports an outcome", () => {
    const need = makeNeed({
      questionId: "q_distinct_0001",
      optionVersion: "opt_distinct_0001",
      actor: { viewerLogin: "alice@example.com", forgeLogin: null },
    });
    const view = needView(need, CLOCK);
    const row = view.rows[0];
    if (row === undefined) throw new Error("missing decision row");

    const afterSend = resolveDecisionOutcome({
      row,
      sent: {
        text: "answer PRRT_one: approve [abc]",
        urls: ["https://github.com/example-org/web/pull/501#issuecomment-77"],
        at: CLOCK.nowMs,
        login: "maintainer-a",
        questionIds: ["q_distinct_0001"],
        optionVersions: ["opt_distinct_0001"],
      },
      sendState: null,
      watching: true,
      acted: undefined,
      activeLogin: "maintainer-a",
    });

    expect(afterSend.submission.state).toBe("submitted");
    expect(afterSend.submission.label).toBe("Answer submitted");
    expect(afterSend.submission.actor?.forgeLogin).toBe("maintainer-a");
    expect(afterSend.submission.reference).toBe(
      "https://github.com/example-org/web/pull/501#issuecomment-77",
    );
    // Posted answer is NEVER conflated with station acceptance or action.
    expect(afterSend.receipt.state).toBe("awaiting-receipt");
    expect(afterSend.receipt.label).toBe("Awaiting station receipt");
    expect(afterSend.receipt.watching).toBe(true);
    expect(afterSend.receipt.outcome).toBeNull();
    expect(afterSend.actor.viewerLogin).toBe("alice@example.com");
    expect(afterSend.actor.forgeLogin).toBe("maintainer-a");

    // Once the station reports receipt/action, both events reflect their own distinct state.
    const actedNeed = makeNeed({
      questionId: "q_distinct_0001",
      optionVersion: "opt_distinct_0001",
      submission: {
        state: "submitted",
        at: "2026-12-15T14:32:00.000Z",
        optionName: "Keep it",
        optionVersion: "opt_distinct_0001",
        actor: { viewerLogin: "alice@example.com", forgeLogin: "maintainer-a" },
        reference:
          "https://github.com/example-org/web/pull/501#issuecomment-77",
      },
      receipt: {
        state: "acted",
        at: "2026-12-15T14:33:00.000Z",
        outcome: "done",
        actor: { viewerLogin: null, forgeLogin: "maintainer-a" },
        detail: "The drive resumed with Keep it.",
      },
    });
    const actedView = needView(actedNeed, CLOCK);
    const actedRow = actedView.rows[0];
    if (actedRow === undefined) throw new Error("missing acted row");
    const afterReceipt = resolveDecisionOutcome({
      row: actedRow,
      sent: null,
      sendState: null,
      watching: false,
      acted: undefined,
      activeLogin: "maintainer-a",
    });
    expect(afterReceipt.submission.state).toBe("submitted");
    expect(afterReceipt.receipt.state).toBe("acted");
    expect(afterReceipt.receipt.label).toBe("Station acted");
    expect(afterReceipt.receipt.outcome).toBe("done");
    expect(afterReceipt.receipt.detail).toBe("The drive resumed with Keep it.");
  });

  it("does not attribute a browser submission for an earlier optionVersion to a reframed question", () => {
    const need = makeNeed({
      questionId: "q_reframed_0002",
      optionVersion: "opt_v2",
    });
    const view = needView(need, CLOCK);
    const row = view.rows[0];
    if (row === undefined) throw new Error("missing row");

    const resolved = resolveDecisionOutcome({
      row,
      sent: {
        text: "answer PRRT_one: approve [old]",
        urls: ["https://github.com/example-org/web/pull/501#issuecomment-12"],
        at: CLOCK.nowMs - 60_000,
        login: "maintainer-a",
        questionIds: ["q_reframed_0002"],
        optionVersions: ["opt_v1"],
      },
      sendState: null,
      watching: false,
      acted: undefined,
      activeLogin: "maintainer-a",
    });
    expect(resolved.submission.state).toBe("not-sent");
    expect(resolved.receipt.state).toBe("awaiting-receipt");
  });

  it("settles send-watch polling when station receipt reaches a terminal state for the watched questionId", () => {
    const line = fixture("picks").line as LineSnapshot;
    const need = makeNeed({ questionId: "q_watch_99" });
    const waitingLine: LineSnapshot = { ...line, needs: [need] };
    const url = "https://github.com/example-org/web/pull/501#issuecomment-99";

    watchAnswer(need.repo, need.target, [url], 1_000, ["q_watch_99"]);
    expect(isWatchingAnswer(need.repo, need.target, 1_001)).toBe(true);
    expect(answerReadInterval(waitingLine, 1_001)).toBe(ANSWER_POLL_MS);

    const actedLine: LineSnapshot = {
      ...line,
      needs: [
        makeNeed({
          questionId: "q_watch_99",
          receipt: {
            state: "acted",
            at: "2026-12-15T14:33:00.000Z",
            outcome: "done",
            detail: "Station resumed review.",
          },
        }),
      ],
    };
    expect(answerReadInterval(actedLine, 1_002)).toBe(60_000);
    expect(isWatchingAnswer(need.repo, need.target, 1_002)).toBe(false);
  });

  it("links Inbox needs to their related Relay Work item and resolves deep-link selection by questionId", () => {
    const base = fixture("picks").line as LineSnapshot;
    const need = makeNeed({ questionId: "q_link_42" });
    const line: LineSnapshot = { ...base, needs: [need] };
    const workItems = relayWorkItems(line);
    const view = needView(need, CLOCK);

    const workId = relatedWorkId(view, workItems);
    expect(workId).not.toBeNull();
    expect(workItems.some((item) => item.id === workId)).toBe(true);

    expect(matchInboxSelection([view], "q_link_42")).toBe(view.rowKey);
    expect(matchInboxSelection([view], "501")).toBe(view.rowKey);
    expect(matchInboxSelection([view], "unknown-id")).toBeNull();

    const summary = inboxSummary(line, CLOCK);
    expect(summary.openRequests).toBe(1);
    expect(summary.openDecisions).toBe(1);
  });

  it("shows awaiting-receipt after a fresh submission even when an earlier answer expired", () => {
    const need = makeNeed({
      questionId: "q_after_expired",
      optionVersion: "opt_v3",
      receipt: {
        state: "expired",
        at: null,
        outcome: "expired",
        detail: "answer targeted an earlier decision framing",
      },
    });
    const view = needView(need, CLOCK);
    const row = view.rows[0];
    if (row === undefined) throw new Error("missing row");

    const beforeResend = resolveDecisionOutcome({
      row,
      sent: null,
      sendState: null,
      watching: false,
      acted: undefined,
      activeLogin: "maintainer-a",
    });
    expect(beforeResend.receipt.state).toBe("expired");

    const afterResend = resolveDecisionOutcome({
      row,
      sent: {
        text: "answer PRRT_one: approve [new]",
        urls: ["https://github.com/example-org/web/pull/501#issuecomment-88"],
        at: CLOCK.nowMs,
        login: "maintainer-a",
        questionIds: ["q_after_expired"],
        optionVersions: ["opt_v3"],
      },
      sendState: null,
      watching: true,
      acted: undefined,
      activeLogin: "maintainer-a",
    });
    expect(afterResend.submission.state).toBe("submitted");
    expect(afterResend.receipt.state).toBe("awaiting-receipt");
    expect(afterResend.receipt.watching).toBe(true);
  });

  it("resending after a station refused/held receipt supersedes the old receipt and keeps send-watch polling", () => {
    const oldUrl =
      "https://github.com/example-org/web/pull/501#issuecomment-100";
    const newUrl =
      "https://github.com/example-org/web/pull/501#issuecomment-200";
    const need = makeNeed({
      questionId: "q_resend_refused",
      optionVersion: "opt_v1",
      submission: {
        state: "submitted",
        at: "2026-12-15T14:30:00.000Z",
        optionVersion: "opt_v1",
        reference: `${oldUrl} 2026-12-15T14:30:00.000Z`,
        actor: { viewerLogin: null, forgeLogin: "maintainer-a" },
      },
      receipt: {
        state: "refused",
        at: "2026-12-15T14:30:30.000Z",
        outcome: "refused",
        detail: "Earlier answer was refused by policy.",
      },
    });
    const view = needView(need, CLOCK);
    const row = view.rows[0];
    if (row === undefined) throw new Error("missing row");

    // Before resending, normalized URL strips trailing timestamp.
    const before = resolveDecisionOutcome({
      row,
      sent: null,
      sendState: null,
      watching: false,
      acted: undefined,
      activeLogin: "maintainer-a",
    });
    expect(before.submission.reference).toBe(oldUrl);
    expect(before.receipt.state).toBe("refused");

    // After resending a newer comment, UI shows new comment + awaiting-receipt, and send-watch keeps polling.
    const line = fixture("picks").line as LineSnapshot;
    watchAnswer(need.repo, need.target, [newUrl], 2_000, ["q_resend_refused"]);
    try {
      expect(answerReadInterval({ ...line, needs: [need] }, 2_001)).toBe(
        ANSWER_POLL_MS,
      );
    } finally {
      answerReadInterval(null, 2_000 + ANSWER_WAIT_MS);
    }

    const after = resolveDecisionOutcome({
      row,
      sent: {
        text: "answer PRRT_one: keep",
        urls: [newUrl],
        at: CLOCK.nowMs,
        login: "maintainer-b",
        decisions: [
          {
            key: row.key,
            questionId: "q_resend_refused",
            optionVersion: "opt_v1",
            url: newUrl,
          },
        ],
      },
      sendState: null,
      watching: true,
      acted: undefined,
      activeLogin: "maintainer-b",
    });
    expect(after.submission.state).toBe("submitted");
    expect(after.submission.reference).toBe(newUrl);
    expect(after.submission.actor?.forgeLogin).toBe("maintainer-b");
    expect(after.receipt.state).toBe("awaiting-receipt");
    expect(after.receipt.watching).toBe(true);
  });

  it("pairs per-decision bindings on multi-decision cards and rejects pre-Relay legacy SentHere without bindings", () => {
    const need1 = makeNeed({ questionId: "q_1", optionVersion: "opt_v2" });
    const row1 = needView(need1, CLOCK).rows[0];
    if (row1 === undefined) throw new Error("missing row1");

    // Pre-Relay SentHere with no questionIds/optionVersions/decisions never matches a durable Inbox row.
    const legacy = resolveDecisionOutcome({
      row: row1,
      sent: {
        text: "old comment",
        urls: ["https://github.com/example-org/web/pull/501#issuecomment-1"],
        at: CLOCK.nowMs - 10_000,
      },
      sendState: null,
      watching: false,
      acted: undefined,
      activeLogin: null,
    });
    expect(legacy.submission.state).toBe("not-sent");

    // Paired decisions: q_1 was sent at opt_v1 (now reframed to opt_v2), while q_2 was sent at opt_v2.
    // q_1 must NOT falsely match q_2's opt_v2!
    const multiSent = {
      text: "two answers",
      urls: [
        "https://github.com/example-org/web/pull/501#issuecomment-10",
        "https://github.com/example-org/web/pull/501#issuecomment-20",
      ],
      at: CLOCK.nowMs,
      login: "maintainer-a",
      questionIds: ["q_1", "q_2"],
      optionVersions: ["opt_v1", "opt_v2"],
      decisions: [
        {
          key: row1.key,
          questionId: "q_1",
          optionVersion: "opt_v1",
          url: "https://github.com/example-org/web/pull/501#issuecomment-10",
        },
        {
          key: "PRRT_two",
          questionId: "q_2",
          optionVersion: "opt_v2",
          url: "https://github.com/example-org/web/pull/501#issuecomment-20",
        },
      ],
    };
    const reframed = resolveDecisionOutcome({
      row: row1,
      sent: multiSent,
      sendState: null,
      watching: false,
      acted: undefined,
      activeLogin: "maintainer-a",
    });
    expect(reframed.submission.state).toBe("not-sent");

    // Partial failure on another decision preserves this row's succeeded submission and exact URL.
    const row2 = {
      ...row1,
      key: "PRRT_two",
      inbox: {
        ...(row1.inbox as InboxDecisionMetadata),
        questionId: "q_2",
        optionVersion: "opt_v2",
      },
    };
    const partial = resolveDecisionOutcome({
      row: row2,
      sent: multiSent,
      sendState: { kind: "failed", detail: "Decision 3 was refused" },
      watching: false,
      acted: undefined,
      activeLogin: "maintainer-a",
    });
    expect(partial.submission.state).toBe("submitted");
    expect(partial.submission.reference).toBe(
      "https://github.com/example-org/web/pull/501#issuecomment-20",
    );

    // Legacy questionIds/optionVersions fallback pairs by index so q_1 cannot match q_2's optionVersion.
    const legacyMultiSent = {
      text: "two answers",
      urls: [
        "https://github.com/example-org/web/pull/501#issuecomment-10",
        "https://github.com/example-org/web/pull/501#issuecomment-20",
      ],
      at: CLOCK.nowMs,
      login: "maintainer-a",
      questionIds: ["q_1", "q_2"],
      optionVersions: ["opt_v1", "opt_v2"],
    };
    const legacyReframed = resolveDecisionOutcome({
      row: row1,
      sent: legacyMultiSent,
      sendState: null,
      watching: false,
      acted: undefined,
      activeLogin: "maintainer-a",
    });
    expect(legacyReframed.submission.state).toBe("not-sent");
    const legacyMatched = resolveDecisionOutcome({
      row: row2,
      sent: legacyMultiSent,
      sendState: null,
      watching: false,
      acted: undefined,
      activeLogin: "maintainer-a",
    });
    expect(legacyMatched.submission.state).toBe("submitted");
    expect(legacyMatched.submission.reference).toBe(
      "https://github.com/example-org/web/pull/501#issuecomment-20",
    );
  });

  it("isolates per-decision sending, refusal, and uncertainty on multi-decision cards", () => {
    const need = makeNeed({
      questionId: "q_d1",
      optionVersion: "opt_v1",
      submission: {
        state: "submitted",
        at: "2026-12-15T14:25:00.000Z",
        optionVersion: "opt_v1",
        reference:
          "https://github.com/example-org/web/pull/501#issuecomment-11",
        actor: { viewerLogin: null, forgeLogin: "maintainer-a" },
      },
    });
    const baseRow = needView(need, CLOCK).rows[0];
    if (baseRow === undefined || baseRow.inbox === undefined) {
      throw new Error("missing row");
    }
    const d1 = { ...baseRow, key: "D1" };
    const d2 = {
      ...baseRow,
      key: "D2",
      inbox: {
        ...baseRow.inbox,
        questionId: "q_d2",
        submission: { state: "not-sent" as const, at: null },
        receipt: { state: "awaiting-receipt" as const, at: null },
      },
    };
    const d3 = {
      ...baseRow,
      key: "D3",
      inbox: {
        ...baseRow.inbox,
        questionId: "q_d3",
        submission: { state: "not-sent" as const, at: null },
        receipt: { state: "awaiting-receipt" as const, at: null },
      },
    };

    // (a) D1 confirmed on server while D2 is refused (HTTP 422): D1 stays submitted, D2 is refused, D3 is not-sent.
    const refusedPhase = {
      kind: "failed" as const,
      reason: "HTTP 422 on D2",
      failedKey: "D2",
      failedKind: "refused" as const,
    };
    const d1AfterRefusal = resolveDecisionOutcome({
      row: d1,
      sent: null,
      sendState: decisionSendStatus({
        phase: refusedPhase,
        sending: null,
        uncertainReason: null,
        login: "maintainer-a",
        decisionKey: "D1",
      }),
      watching: false,
      acted: undefined,
      activeLogin: "maintainer-a",
    });
    const d2AfterRefusal = resolveDecisionOutcome({
      row: d2,
      sent: null,
      sendState: decisionSendStatus({
        phase: refusedPhase,
        sending: null,
        uncertainReason: null,
        login: "maintainer-a",
        decisionKey: "D2",
      }),
      watching: false,
      acted: undefined,
      activeLogin: "maintainer-a",
    });
    const d3AfterRefusal = resolveDecisionOutcome({
      row: d3,
      sent: null,
      sendState: decisionSendStatus({
        phase: refusedPhase,
        sending: null,
        uncertainReason: null,
        login: "maintainer-a",
        decisionKey: "D3",
      }),
      watching: false,
      acted: undefined,
      activeLogin: "maintainer-a",
    });
    expect(d1AfterRefusal.submission.state).toBe("submitted");
    expect(d2AfterRefusal.submission.state).toBe("refused");
    expect(d3AfterRefusal.submission.state).toBe("not-sent");

    // (b) While sending D2 alone, unpicked D1 is NOT smeared with "pending".
    const sendingPhase = { kind: "sending" as const, keys: new Set(["D2"]) };
    expect(
      decisionSendStatus({
        phase: sendingPhase,
        sending: "sending",
        uncertainReason: null,
        login: "maintainer-a",
        decisionKey: "D1",
      }),
    ).toBeNull();
    expect(
      decisionSendStatus({
        phase: sendingPhase,
        sending: "sending",
        uncertainReason: null,
        login: "maintainer-a",
        decisionKey: "D2",
      })?.kind,
    ).toBe("sending");

    // (c) 3-decision partial send where D1 posted, D2 dropped connection (uncertain), D3 was not attempted.
    const recKey = sendKeyOf("example-org/web", "PR #501-partial");
    try {
      const before = startSend(recKey);
      settleSend(
        recKey,
        before,
        "maintainer-a",
        [
          {
            key: "D1",
            answer: { kind: "pick", option: "Keep", recommended: true },
          },
          {
            key: "D2",
            answer: { kind: "pick", option: "Drop", recommended: false },
          },
          {
            key: "D3",
            answer: { kind: "pick", option: "Hold", recommended: false },
          },
        ],
        1,
        "D2",
        "Lost connection mid-send on D2",
      );
      const st = sendStateOf(recKey);
      expect(isDecisionUncertain(st, "maintainer-a", "D1")).toBe(false);
      expect(isDecisionUncertain(st, "maintainer-a", "D2")).toBe(true);
      expect(isDecisionUncertain(st, "maintainer-a", "D3")).toBe(false);
      expect(
        decisionSendStatus({
          phase: { kind: "idle" },
          sending: st,
          uncertainReason: "Lost connection mid-send on D2",
          login: "maintainer-a",
          decisionKey: "D1",
        }),
      ).toBeNull();
      expect(
        decisionSendStatus({
          phase: { kind: "idle" },
          sending: st,
          uncertainReason: "Lost connection mid-send on D2",
          login: "maintainer-a",
          decisionKey: "D2",
        })?.kind,
      ).toBe("indeterminate");
      expect(
        decisionSendStatus({
          phase: { kind: "idle" },
          sending: st,
          uncertainReason: "Lost connection mid-send on D2",
          login: "maintainer-a",
          decisionKey: "D3",
        }),
      ).toBeNull();
    } finally {
      finishSend(recKey, null);
    }
  });

  it("prevents stale local SentHere from masking newer server decision.acted with submission.at=null, and preserves resends when server.reference=null", () => {
    const oldUrl =
      "https://github.com/example-org/web/pull/501#issuecomment-100";
    const newerServerUrl =
      "https://github.com/example-org/web/pull/501#issuecomment-200";
    // Server emitted submission from decision.acted: at is null, timestamp is embedded in reference.
    const needNewerServer = makeNeed({
      questionId: "q_stale_local",
      optionVersion: "opt_v1",
      submission: {
        state: "submitted",
        at: null,
        optionVersion: "opt_v1",
        reference: `${newerServerUrl} 2026-12-15T14:40:00.000Z`,
        actor: { viewerLogin: null, forgeLogin: "maintainer-b" },
      },
      receipt: {
        state: "refused",
        at: "2026-12-15T14:40:15.000Z",
        outcome: "refused",
        detail: "Refused newer answer from another maintainer.",
      },
    });
    const rowNewerServer = needView(needNewerServer, CLOCK).rows[0];
    if (rowNewerServer === undefined) throw new Error("missing row");

    const staleLocalOutcome = resolveDecisionOutcome({
      row: rowNewerServer,
      sent: {
        text: "older local answer",
        urls: [oldUrl],
        at: Date.parse("2026-12-15T14:30:00.000Z"),
        login: "maintainer-a",
        decisions: [
          {
            key: rowNewerServer.key,
            questionId: "q_stale_local",
            optionVersion: "opt_v1",
            url: oldUrl,
          },
        ],
      },
      sendState: null,
      watching: false,
      acted: undefined,
      activeLogin: "maintainer-a",
    });
    expect(staleLocalOutcome.submission.reference).toBe(newerServerUrl);
    expect(staleLocalOutcome.submission.actor?.forgeLogin).toBe("maintainer-b");
    expect(staleLocalOutcome.receipt.state).toBe("refused");

    // Resend when prior server submission had reference: null stays submitted/awaiting-receipt after watching expires.
    const needNullRef = makeNeed({
      questionId: "q_null_ref",
      optionVersion: "opt_v1",
      submission: {
        state: "submitted",
        at: "2026-12-15T14:30:00.000Z",
        optionVersion: "opt_v1",
        reference: null,
        actor: { viewerLogin: null, forgeLogin: "maintainer-a" },
      },
      receipt: {
        state: "refused",
        at: "2026-12-15T14:30:20.000Z",
        outcome: "refused",
        detail: "Earlier answer refused.",
      },
    });
    const rowNullRef = needView(needNullRef, CLOCK).rows[0];
    if (rowNullRef === undefined) throw new Error("missing rowNullRef");
    const afterWatchExpired = resolveDecisionOutcome({
      row: rowNullRef,
      sent: {
        text: "resent answer",
        urls: [newerServerUrl],
        at: Date.parse("2026-12-15T14:35:00.000Z"),
        login: "maintainer-a",
        decisions: [
          {
            key: rowNullRef.key,
            questionId: "q_null_ref",
            optionVersion: "opt_v1",
            url: newerServerUrl,
          },
        ],
      },
      sendState: null,
      watching: false,
      acted: undefined,
      activeLogin: "maintainer-a",
    });
    expect(afterWatchExpired.submission.state).toBe("submitted");
    expect(afterWatchExpired.submission.reference).toBe(newerServerUrl);
    expect(afterWatchExpired.receipt.state).toBe("awaiting-receipt");

    // Legacy acted refusal is superseded while resending even when inbox receipt is awaiting-receipt.
    const needAwaiting = makeNeed({
      questionId: "q_legacy_acted",
      optionVersion: "opt_v1",
      submission: { state: "not-sent", at: null },
      receipt: { state: "awaiting-receipt", at: null },
    });
    const rowAwaiting = needView(needAwaiting, CLOCK).rows[0];
    if (rowAwaiting === undefined) throw new Error("missing rowAwaiting");
    const legacyActedResend = resolveDecisionOutcome({
      row: rowAwaiting,
      sent: null,
      sendState: { kind: "sending", login: "maintainer-a" },
      watching: false,
      acted: {
        key: rowAwaiting.key,
        option: "Old",
        author: "maintainer-a",
        outcome: "refused",
        detail: "Old refusal",
      },
      activeLogin: "maintainer-a",
    });
    expect(legacyActedResend.receipt.state).toBe("awaiting-receipt");

    // send-watch keeps polling on resend when prior refused receipt has reference: null and older receipt.at.
    const line = fixture("picks").line as LineSnapshot;
    const watchStartedMs = Date.parse("2026-12-15T14:35:00.000Z");
    watchAnswer(
      needNullRef.repo,
      needNullRef.target,
      [newerServerUrl],
      3_000,
      ["q_null_ref"],
      watchStartedMs,
    );
    try {
      expect(answerReadInterval({ ...line, needs: [needNullRef] }, 3_001)).toBe(
        ANSWER_POLL_MS,
      );
      const newerRefusal = makeNeed({
        questionId: "q_null_ref",
        optionVersion: "opt_v1",
        submission: {
          state: "submitted",
          at: "2026-12-15T14:35:10.000Z",
          optionVersion: "opt_v1",
          reference: null,
        },
        receipt: {
          state: "refused",
          at: "2026-12-15T14:35:20.000Z",
          outcome: "refused",
          detail: "Newer refusal after resend.",
        },
      });
      expect(
        answerReadInterval({ ...line, needs: [newerRefusal] }, 3_002),
      ).toBe(60_000);
    } finally {
      answerReadInterval(null, 3_000 + ANSWER_WAIT_MS);
    }
  });
});
