// Scope: single pure rule table (`roundCardState`), full input-matrix
// invariants, and the three stopped-repair card sequences (new occurrence while
// sending + late old reply, delayed/missing Work row, and preserved explicit
// Hub outcomes).
import { expect, test } from "bun:test";
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import { ViewerRefusal } from "../protocol.ts";
import {
  canRowReflectIntent,
  ROUND_NO_ACCESS,
  ROUND_NOT_LIVE,
  ROUND_PAUSED,
  ROUND_PENDING,
  ROUND_ROW_LOADING,
  ROUND_ROW_MISSING,
  ROUND_SETTLED,
  type RoundButton,
  type RoundCardInput,
  type RoundReceiptKind,
  type RoundRequestState,
  type RoundWorkRowState,
  roundCardState,
} from "../round-card.ts";
import { until, useDocument } from "./dom.ts";
import { inbox, pull, publication } from "./inbox-fixture.ts";

useDocument();

const OPERATE = ["work.read", "work.operate"];
const ONE_MORE = `one-more-round:${pull.workId}:${"a".repeat(40)}:2`;
const stopped: ViewerInboxItem = {
  ...publication,
  inboxId: `round:${pull.workId}:2:no-progress`,
  occurrenceId: ONE_MORE,
  workId: pull.workId,
  category: "budget-exhausted",
  summary: "Two repair rounds made no progress: PR #7 · Export report",
};
const row: ViewerRowUpdate = {
  ...pull,
  state: "waiting",
  url: "https://github.com/example/sample/pull/7",
  reason: "Two repair rounds in a row left the commit as it was.",
};
const buttons = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>("button")]
    .filter((one) => !one.closest("[hidden]"))
    .map(({ textContent }) => textContent);
const listTitle = (root: HTMLElement, id = stopped.inboxId) =>
  [...root.querySelectorAll<HTMLElement>(".inbox-row .record-title")].find(
    (node) => node.dataset.focus === id,
  )?.textContent ?? "";
const cardTitle = (detail: HTMLElement) =>
  detail.querySelector("h2")?.textContent ?? "";
const PLAIN_TITLE = "Repairs stopped on “Export report”";
const ASK_TITLE =
  "Repairs stopped on “Export report”: one more round, or stop?";

const enabledButtons = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLButtonElement>("button")]
    .filter((one) => !one.closest("[hidden]") && !one.disabled)
    .map(({ textContent }) => textContent);

const disabledButtons = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLButtonElement>("button")]
    .filter((one) => !one.closest("[hidden]") && one.disabled)
    .map(({ textContent }) => textContent);

test("sequence 1: new occurrence while sending offers enabled buttons and keeps the late reply and receipt with the old occurrence", async () => {
  const one = await inbox(OPERATE, stopped, row);
  const replyOld = one.holdReply();
  await one.press("One more round");
  await one.press("Ask for one round");
  await until(() => (one.view.detail.textContent ?? "").includes("sending…"));
  expect(listTitle(one.view.root)).toBe(PLAIN_TITLE);
  expect(cardTitle(one.view.detail)).toBe(PLAIN_TITLE);
  expect(buttons(one.view.detail)).toEqual([]);

  // Before the write is acknowledged, a feed update delivers a new occurrence.
  const nextOccurrence = ONE_MORE.replace("a".repeat(40), "b".repeat(40));
  const nextItem = { ...stopped, occurrenceId: nextOccurrence };
  one.set([nextItem], row, { dataVersion: 2 });

  expect(listTitle(one.view.root)).toBe(ASK_TITLE);
  expect(cardTitle(one.view.detail)).toBe(ASK_TITLE);
  expect(enabledButtons(one.view.detail)).toEqual([
    "One more round",
    "Stop here",
  ]);
  expect(disabledButtons(one.view.detail)).toEqual([]);
  expect(one.view.detail.textContent).not.toContain("sending…");

  // Late reply for the old occurrence arrives after the card moved on:
  // neither its status nor its receipt attaches to the new occurrence.
  replyOld();
  await Bun.sleep(20);
  expect(listTitle(one.view.root)).toBe(ASK_TITLE);
  expect(cardTitle(one.view.detail)).toBe(ASK_TITLE);
  expect(enabledButtons(one.view.detail)).toEqual([
    "One more round",
    "Stop here",
  ]);
  expect(one.view.detail.textContent).not.toContain("not applied it yet");
  expect(one.view.detail.textContent).not.toContain("Check outcome");

  // If the new occurrence later leaves unpressed, it has no false receipt.
  one.set([], row, { dataVersion: 3 }, stopped.inboxId);
  expect(one.view.detail.textContent).not.toContain("Decision receipt");
  expect(one.view.detail.textContent).not.toContain("You · One more round");
  one.view.dispose();
});

test("sequence 2: missing or delayed Work row hides button names while waiting, and repaints titles and guidance when the row loads", async () => {
  const showWait = Promise.withResolvers<{ row: ViewerRowUpdate }>();
  const one = await inbox(OPERATE, stopped, null, [], () => showWait.promise);

  // While work.show is unanswered: plain titles, no button names in guidance, no buttons.
  expect(listTitle(one.view.root)).toBe(PLAIN_TITLE);
  expect(cardTitle(one.view.detail)).toBe(PLAIN_TITLE);
  expect(cardTitle(one.view.detail)).not.toContain("?");
  const waitingGuidance =
    one.view.detail.querySelector(".inbox-guidance")?.textContent ?? "";
  expect(waitingGuidance).not.toContain("One more round");
  expect(waitingGuidance).not.toContain("Stop here");
  expect(buttons(one.view.detail)).toEqual([]);

  // Supplying the row through work.show repaints buttons, guidance, and both titles immediately.
  showWait.resolve({ row });
  await until(() => enabledButtons(one.view.detail).length === 2);
  expect(enabledButtons(one.view.detail)).toEqual([
    "One more round",
    "Stop here",
  ]);
  expect(listTitle(one.view.root)).toBe(ASK_TITLE);
  expect(cardTitle(one.view.detail)).toBe(ASK_TITLE);
  const loadedGuidance =
    one.view.detail.querySelector(".inbox-guidance")?.textContent ?? "";
  expect(loadedGuidance).toContain("One more round");
  expect(loadedGuidance).toContain("Stop here");
  one.view.dispose();

  // If work.show fails (Work row missing): titles stay plain, guidance names no button, no buttons.
  const failWait = Promise.withResolvers<{ row: ViewerRowUpdate }>();
  const missing = await inbox(
    OPERATE,
    stopped,
    null,
    [],
    () => failWait.promise,
  );
  failWait.reject(new Error("not-found"));
  await until(() =>
    (
      missing.view.detail.querySelector(".inbox-guidance")?.textContent ?? ""
    ).includes("not available"),
  );
  expect(listTitle(missing.view.root)).toBe(PLAIN_TITLE);
  expect(cardTitle(missing.view.detail)).toBe(PLAIN_TITLE);
  const missingGuidance =
    missing.view.detail.querySelector(".inbox-guidance")?.textContent ?? "";
  expect(missingGuidance).not.toContain("One more round");
  expect(missingGuidance).not.toContain("Stop here");
  expect(buttons(missing.view.detail)).toEqual([]);
  missing.view.dispose();
});

test("sequence 3: a recorded rejection is never overwritten by a later stopped Work row", async () => {
  const one = await inbox(OPERATE, stopped, row);
  await one.press("Stop here");
  await one.press("Stop the rounds");
  await until(() =>
    (one.view.detail.textContent ?? "").includes("blocks new work"),
  );

  one.setOutcome("rejected");
  await one.press("Check outcome");
  await until(() =>
    (one.view.detail.textContent ?? "").includes("Stop: rejected."),
  );
  expect(listTitle(one.view.root)).toBe(PLAIN_TITLE);
  expect(cardTitle(one.view.detail)).toBe(PLAIN_TITLE);
  expect(buttons(one.view.detail)).toEqual([]);

  // Announce a Work row with blockerKinds: ["stopped"] while the same occurrence stays listed.
  one.set([stopped], { ...row, blockerKinds: ["stopped"] }, { dataVersion: 2 });
  expect(one.view.detail.textContent).toContain(
    "Stop: rejected. Review the latest evidence.",
  );
  expect(one.view.detail.textContent).not.toContain("Stop: applied.");
  expect(listTitle(one.view.root)).toBe(PLAIN_TITLE);
  expect(cardTitle(one.view.detail)).toBe(PLAIN_TITLE);
  expect(buttons(one.view.detail)).toEqual([]);
  one.view.dispose();
});

test("roundCardState matches every row of the rule table and all invariants across the full input matrix", () => {
  const OTHER_OCC = ONE_MORE.replace("a".repeat(40), "b".repeat(40));
  const NO_ROUND_OCC = stopped.inboxId;

  const variants: readonly {
    readonly name: string;
    readonly item: ViewerInboxItem;
    readonly askTitle: string;
    readonly plainTitle: string;
  }[] = [
    {
      name: "ordinary",
      item: stopped,
      askTitle: ASK_TITLE,
      plainTitle: PLAIN_TITLE,
    },
    {
      name: "unread",
      item: {
        ...stopped,
        summary:
          "Jig could not read enough of it from GitHub since 2026-12-24T19:20:00Z — needs a person: PR #7 · Export report",
      },
      askTitle: "Read “Export report” again?",
      plainTitle: "Jig could not read “Export report” in full",
    },
    {
      name: "unrelated-check",
      item: {
        ...stopped,
        inboxId: "round:u",
        summary:
          "The failed check is outside the pull request's change and did not run again in time (“ci: lint”) — needs a person: PR #7 · Export report",
      },
      askTitle:
        "“ci: lint” failed outside the change on “Export report”: one more round, or stop?",
      plainTitle: "“ci: lint” failed outside the change on “Export report”",
    },
    {
      name: "moved-commit",
      item: {
        ...stopped,
        inboxId: "round:m",
        summary:
          "A machine refused this head and base as moved, and neither changed in time — needs a person: PR #7 · Export report",
      },
      askTitle:
        "Commit or base moved on “Export report”: one more round, or stop?",
      plainTitle: "Commit or base moved on “Export report”",
    },
  ];

  // Explicit check of each row of the decision table on the ordinary card.
  const tableRows: readonly {
    readonly row: string;
    readonly input: RoundCardInput;
    readonly expected: {
      readonly ask: boolean;
      readonly title: string;
      readonly guidance: string | undefined;
      readonly buttons: readonly RoundButton[];
      readonly receipt: RoundReceiptKind;
    };
  }[] = [
    {
      row: "1. read-only (mayOperate=false)",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: ONE_MORE,
        requestState: "recorded",
        workRow: "there",
        mayOperate: false,
        hubPaused: false,
      },
      expected: {
        ask: false,
        title: PLAIN_TITLE,
        guidance: ROUND_NO_ACCESS,
        buttons: [],
        receipt: "none",
      },
    },
    {
      row: "2a. terminal applied (same occurrence)",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: ONE_MORE,
        requestState: "applied",
        workRow: "there",
        mayOperate: true,
        hubPaused: false,
      },
      expected: {
        ask: false,
        title: PLAIN_TITLE,
        guidance: ROUND_SETTLED,
        buttons: [],
        receipt: "applied",
      },
    },
    {
      row: "2b. terminal rejected (same occurrence, even paused & missing row)",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: ONE_MORE,
        requestState: "rejected",
        workRow: "missing",
        mayOperate: true,
        hubPaused: true,
      },
      expected: {
        ask: false,
        title: PLAIN_TITLE,
        guidance: ROUND_SETTLED,
        buttons: [],
        receipt: "rejected",
      },
    },
    {
      row: "2c. terminal expired (same occurrence)",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: ONE_MORE,
        requestState: "expired",
        workRow: "there",
        mayOperate: true,
        hubPaused: false,
      },
      expected: {
        ask: false,
        title: PLAIN_TITLE,
        guidance: ROUND_SETTLED,
        buttons: [],
        receipt: "expired",
      },
    },
    {
      row: "2d. terminal superseded (same occurrence)",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: ONE_MORE,
        requestState: "superseded",
        workRow: "there",
        mayOperate: true,
        hubPaused: false,
      },
      expected: {
        ask: false,
        title: PLAIN_TITLE,
        guidance: ROUND_SETTLED,
        buttons: [],
        receipt: "superseded",
      },
    },
    {
      row: "3. sending (same occurrence, Hub live)",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: ONE_MORE,
        requestState: "sending",
        workRow: "there",
        mayOperate: true,
        hubPaused: false,
      },
      expected: {
        ask: false,
        title: PLAIN_TITLE,
        guidance: ROUND_PENDING,
        buttons: [],
        receipt: "none",
      },
    },
    {
      row: "4. sending (same occurrence, Hub paused)",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: ONE_MORE,
        requestState: "sending",
        workRow: "there",
        mayOperate: true,
        hubPaused: true,
      },
      expected: {
        ask: false,
        title: PLAIN_TITLE,
        guidance: ROUND_PAUSED,
        buttons: [],
        receipt: "none",
      },
    },
    {
      row: "5. waiting unconfirmed/unknown (same occurrence, Hub live)",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: ONE_MORE,
        requestState: "unknown",
        workRow: "there",
        mayOperate: true,
        hubPaused: false,
      },
      expected: {
        ask: false,
        title: PLAIN_TITLE,
        guidance: ROUND_PENDING,
        buttons: ["Repeat the same request"],
        receipt: "none",
      },
    },
    {
      row: "6. waiting unconfirmed/unknown (same occurrence, Hub paused)",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: ONE_MORE,
        requestState: "unknown",
        workRow: "there",
        mayOperate: true,
        hubPaused: true,
      },
      expected: {
        ask: false,
        title: PLAIN_TITLE,
        guidance: ROUND_PAUSED,
        buttons: [],
        receipt: "none",
      },
    },
    {
      row: "7a. waiting recorded (same occurrence, Hub live, outcomes supported)",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: ONE_MORE,
        requestState: "recorded",
        workRow: "there",
        mayOperate: true,
        hubPaused: false,
        canCheckOutcome: true,
      },
      expected: {
        ask: false,
        title: PLAIN_TITLE,
        guidance: ROUND_PENDING,
        buttons: ["Check outcome"],
        receipt: "recorded",
      },
    },
    {
      row: "7b. waiting recorded (same occurrence, Hub live, no outcomes)",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: ONE_MORE,
        requestState: "recorded",
        workRow: "there",
        mayOperate: true,
        hubPaused: false,
        canCheckOutcome: false,
      },
      expected: {
        ask: false,
        title: PLAIN_TITLE,
        guidance: ROUND_PENDING,
        buttons: [],
        receipt: "recorded",
      },
    },
    {
      row: "8. waiting recorded (same occurrence, Hub paused)",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: ONE_MORE,
        requestState: "recorded",
        workRow: "there",
        mayOperate: true,
        hubPaused: true,
      },
      expected: {
        ask: false,
        title: PLAIN_TITLE,
        guidance: ROUND_PAUSED,
        buttons: [],
        receipt: "recorded",
      },
    },
    {
      row: "9. no matching request, Hub paused",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: OTHER_OCC,
        requestState: "sending",
        workRow: "there",
        mayOperate: true,
        hubPaused: true,
      },
      expected: {
        ask: false,
        title: PLAIN_TITLE,
        guidance: ROUND_PAUSED,
        buttons: [],
        receipt: "none",
      },
    },
    {
      row: "10. no matching request, Work row not loaded",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: undefined,
        requestState: "none",
        workRow: "not-loaded",
        mayOperate: true,
        hubPaused: false,
      },
      expected: {
        ask: false,
        title: PLAIN_TITLE,
        guidance: ROUND_ROW_LOADING,
        buttons: [],
        receipt: "none",
      },
    },
    {
      row: "11. no matching request, Work row missing",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: undefined,
        requestState: "none",
        workRow: "missing",
        mayOperate: true,
        hubPaused: false,
      },
      expected: {
        ask: false,
        title: PLAIN_TITLE,
        guidance: ROUND_ROW_MISSING,
        buttons: [],
        receipt: "none",
      },
    },
    {
      row: "12a. can start, Work row there, no request",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: undefined,
        requestState: "none",
        workRow: "there",
        mayOperate: true,
        hubPaused: false,
      },
      expected: {
        ask: true,
        title: ASK_TITLE,
        guidance:
          "One more round makes Jig read the pull request from GitHub again and, if this commit still needs a repair, offer exactly one more round. Stop here ends the rounds until a person releases the stop in Work.",
        buttons: ["One more round", "Stop here"],
        receipt: "none",
      },
    },
    {
      row: "12b. can start, Work row there, old request for different occurrence",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: OTHER_OCC,
        requestState: "sending",
        workRow: "there",
        mayOperate: true,
        hubPaused: false,
      },
      expected: {
        ask: true,
        title: ASK_TITLE,
        guidance:
          "One more round makes Jig read the pull request from GitHub again and, if this commit still needs a repair, offer exactly one more round. Stop here ends the rounds until a person releases the stop in Work.",
        buttons: ["One more round", "Stop here"],
        receipt: "none",
      },
    },
    {
      row: "13. none can start, Work row there, no matching request",
      input: {
        item: { ...stopped, occurrenceId: NO_ROUND_OCC },
        itemOccurrence: NO_ROUND_OCC,
        requestOccurrence: undefined,
        requestState: "none",
        workRow: "there",
        mayOperate: true,
        hubPaused: false,
      },
      expected: {
        ask: false,
        title: PLAIN_TITLE,
        guidance:
          "Jig cannot start another round as things stand. Open the pull request on GitHub, push a new commit, or stop the rounds. Stop here ends the rounds until a person releases the stop in Work.",
        buttons: ["Stop here"],
        receipt: "none",
      },
    },
    {
      row: "wrapper: saved on device (kept)",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: undefined,
        requestState: "none",
        workRow: "there",
        mayOperate: true,
        hubPaused: false,
        kept: true,
      },
      expected: {
        ask: false,
        title: PLAIN_TITLE,
        guidance: undefined,
        buttons: [],
        receipt: "none",
      },
    },
    {
      row: "wrapper: moved to Recent outcomes (over, same recorded occurrence)",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: ONE_MORE,
        requestState: "recorded",
        workRow: "there",
        mayOperate: true,
        hubPaused: false,
        over: true,
      },
      expected: {
        ask: false,
        title: PLAIN_TITLE,
        guidance: undefined,
        buttons: [],
        receipt: "decision-receipt",
      },
    },
    {
      row: "wrapper: moved to Recent outcomes (over, mismatched occurrence gets no receipt)",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: OTHER_OCC,
        requestState: "recorded",
        workRow: "there",
        mayOperate: true,
        hubPaused: false,
        over: true,
      },
      expected: {
        ask: false,
        title: PLAIN_TITLE,
        guidance: undefined,
        buttons: [],
        receipt: "none",
      },
    },
    {
      row: "wrapper: disconnected (live=false, not paused)",
      input: {
        item: stopped,
        itemOccurrence: ONE_MORE,
        requestOccurrence: undefined,
        requestState: "none",
        workRow: "there",
        mayOperate: true,
        hubPaused: false,
        live: false,
      },
      expected: {
        ask: false,
        title: PLAIN_TITLE,
        guidance: ROUND_NOT_LIVE,
        buttons: [],
        receipt: "none",
      },
    },
  ];

  for (const { input, expected } of tableRows) {
    const actual = roundCardState(input);
    expect({
      ask: actual.ask,
      title: actual.title,
      guidance: actual.guidance,
      buttons: actual.buttons,
      receipt: actual.receipt,
    }).toEqual(expected);
  }

  // Full Cartesian matrix across all 4 variants x occurrence x request relation x state x workRow x access x pause.
  const requestStates: readonly RoundRequestState[] = [
    "none",
    "sending",
    "unknown",
    "recorded",
    "applied",
    "rejected",
    "expired",
    "superseded",
  ];
  const workRows: readonly RoundWorkRowState[] = [
    "not-loaded",
    "missing",
    "there",
  ];
  let checked = 0;

  for (const variant of variants) {
    for (const itemOccurrence of [ONE_MORE, NO_ROUND_OCC]) {
      const canStart = itemOccurrence.startsWith("one-more-round:");
      for (const requestState of requestStates) {
        const relations =
          requestState === "none"
            ? ([undefined] as const)
            : ([itemOccurrence, OTHER_OCC] as const);
        for (const requestOccurrence of relations) {
          for (const workRow of workRows) {
            for (const mayOperate of [true, false]) {
              for (const hubPaused of [false, true]) {
                const res = roundCardState({
                  item: { ...variant.item, occurrenceId: itemOccurrence },
                  itemOccurrence,
                  requestOccurrence,
                  requestState,
                  workRow,
                  mayOperate,
                  hubPaused,
                });
                checked += 1;

                // Invariant 1: title asks iff both round buttons are shown and pressable.
                expect(res.title.includes("?")).toBe(res.ask);
                expect(res.ask).toBe(
                  res.buttons.includes("One more round") &&
                    res.buttons.includes("Stop here"),
                );
                expect(res.title).toBe(
                  res.ask ? variant.askTitle : variant.plainTitle,
                );

                // Invariant 2: guidance names a button ONLY when that button is shown and pressable; never "take over".
                const guidance = res.guidance ?? "";
                expect(guidance).not.toMatch(/take over/i);
                expect(guidance.includes("One more round")).toBe(
                  res.buttons.includes("One more round"),
                );
                expect(guidance.includes("Stop here")).toBe(
                  res.buttons.includes("Stop here"),
                );

                // Invariant 3: receipt and request matching belong strictly to requestOccurrence === itemOccurrence.
                const matches =
                  requestState !== "none" &&
                  requestOccurrence === itemOccurrence;
                if (!matches) {
                  expect(res.requestMatches).toBe(false);
                  expect(res.receipt).toBe("none");
                  const baseline = roundCardState({
                    item: { ...variant.item, occurrenceId: itemOccurrence },
                    itemOccurrence,
                    requestOccurrence: undefined,
                    requestState: "none",
                    workRow,
                    mayOperate,
                    hubPaused,
                  });
                  expect(res).toEqual(baseline);
                }

                // Invariant 4: access & pause & row gates.
                if (!mayOperate) {
                  expect(res.buttons).toEqual([]);
                  expect(res.guidance).toBe(ROUND_NO_ACCESS);
                  expect(res.receipt).toBe("none");
                } else if (hubPaused) {
                  expect(res.buttons).toEqual([]);
                } else if (!matches && workRow !== "there") {
                  expect(res.buttons).toEqual([]);
                } else if (!matches && workRow === "there") {
                  expect(res.buttons).toEqual(
                    canStart ? ["One more round", "Stop here"] : ["Stop here"],
                  );
                }
              }
            }
          }
        }
      }
    }
  }
  expect(checked).toBe(4 * 360);

  // Explicit terminal outcomes from the Hub are never overwritten by a Work row.
  expect(canRowReflectIntent("recorded")).toBe(true);
  expect(canRowReflectIntent("unknown")).toBe(true);
  expect(canRowReflectIntent("sending")).toBe(false);
  expect(canRowReflectIntent("applied")).toBe(false);
  expect(canRowReflectIntent("rejected")).toBe(false);
  expect(canRowReflectIntent("expired")).toBe(false);
  expect(canRowReflectIntent("superseded")).toBe(false);
});

test("acting on a new occurrence while the old send is still in flight keeps both requests isolated", async () => {
  const one = await inbox(OPERATE, stopped, row);
  const replyOld = one.holdReply();
  await one.press("One more round");
  await one.press("Ask for one round");
  await until(() => one.sent.length === 1);

  // New occurrence arrives while old request is still in flight.
  const nextOccurrence = ONE_MORE.replace("a".repeat(40), "b".repeat(40));
  const nextItem = { ...stopped, occurrenceId: nextOccurrence };
  one.set([nextItem], row, { dataVersion: 2 });

  // Operator acts on the new occurrence immediately while the old send is still pending.
  const replyNew = one.holdReply();
  await one.press("Stop here");
  await one.press("Stop the rounds");
  await until(() => one.sent.length === 2);
  expect(one.view.detail.textContent).toContain("Stop: sending…");

  // Old send fails with a refusal: must not disturb the new occurrence's Stop request.
  replyOld(new ViewerRefusal("stale-revision"));
  await Bun.sleep(20);
  expect(one.view.detail.textContent).toContain("Stop: sending…");
  expect(one.view.detail.textContent).not.toContain("changed since");

  // New send succeeds and leaves its own receipt when the item leaves.
  replyNew();
  await until(() =>
    (one.view.detail.textContent ?? "").includes("Stop: recorded."),
  );
  one.set([], row, { dataVersion: 3 }, stopped.inboxId);
  await until(() =>
    (one.view.detail.textContent ?? "").includes("You · Stop here"),
  );
  one.view.dispose();
});

test.each(["expired", "superseded"] as const)(
  "a recorded %s outcome is never overwritten by a later stopped Work row",
  async (outcome) => {
    const one = await inbox(OPERATE, stopped, row);
    await one.press("Stop here");
    await one.press("Stop the rounds");
    await until(() =>
      (one.view.detail.textContent ?? "").includes("blocks new work"),
    );
    one.setOutcome(outcome);
    await one.press("Check outcome");
    await until(() =>
      (one.view.detail.textContent ?? "").includes(
        outcome === "expired"
          ? "Stop: expired without taking effect."
          : "Stop: replaced by a later change.",
      ),
    );
    one.set(
      [stopped],
      { ...row, blockerKinds: ["stopped"] },
      { dataVersion: 2 },
    );
    expect(one.view.detail.textContent).not.toContain("Stop: applied.");
    expect(buttons(one.view.detail)).toEqual([]);
    one.view.dispose();
  },
);

test("Hub pause while a request is recorded hides Check outcome until recovery", async () => {
  const one = await inbox(OPERATE, stopped, row);
  await one.press("One more round");
  await one.press("Ask for one round");
  await until(() => buttons(one.view.detail).includes("Check outcome"));

  one.set([stopped], row, {
    phase: "busy",
    pause: {
      sinceMs: 1_700_000_000_000,
      cause: "storage-error",
      needs: "room",
    },
  });
  expect(listTitle(one.view.root)).toBe(PLAIN_TITLE);
  expect(cardTitle(one.view.detail)).toBe(PLAIN_TITLE);
  expect(one.view.detail.textContent).toContain(ROUND_PAUSED);
  expect(one.view.detail.textContent).toContain("Retry: recorded.");
  expect(buttons(one.view.detail)).toEqual([]);

  one.set([stopped], row, { phase: "live", pause: undefined });
  await until(() => enabledButtons(one.view.detail).includes("Check outcome"));
  expect(one.view.detail.textContent).toContain(ROUND_PENDING);
  expect(enabledButtons(one.view.detail)).toEqual(["Check outcome"]);
  one.view.dispose();
});
