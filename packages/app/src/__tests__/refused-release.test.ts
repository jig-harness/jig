// Scope: refused publication holds in Inbox and Work show the plain reason,
// offer Release (only for a person on confirmed state), and explain whether a
// new attempt follows Release or requires a Retry.
import { expect, test } from "bun:test";
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import { HubActions } from "../hub-actions.ts";
import { InboxView } from "../inbox-view.ts";
import { until, useDocument } from "./dom.ts";
import { NOW } from "./fixtures.ts";
import { REPO, writesFixture } from "./personal-fixtures.ts";

useDocument();

const refusedItem: ViewerInboxItem = {
  inboxId: "refused:op-1",
  workId: "issue:github.com:1:12",
  repoId: REPO,
  occurrenceId: "refused:op-1",
  category: "budget-exhausted",
  summary:
    "Publication refused — The protected files changed after the proposal was prepared. (#12 · Update hooks)",
  createdAtMs: NOW - 60_000,
};

const heldExhaustedRow: ViewerRowUpdate = {
  workId: refusedItem.workId,
  repoId: REPO,
  issueKey: "12",
  title: "Update hooks",
  state: "waiting",
  blockerKinds: ["hold"],
  reason:
    "On hold. The protected files changed after the proposal was prepared. No attempts remain.",
  evidenceRevision: 3,
  updatedAtMs: NOW - 60_000,
};

const heldAvailableRow: ViewerRowUpdate = {
  ...heldExhaustedRow,
  reason:
    "On hold. The protected files changed after the proposal was prepared.",
};

const findButton = (root: HTMLElement, label: string) =>
  [...root.querySelectorAll("button")].find(
    ({ textContent }) => textContent === label,
  );

test("Inbox shows a refused hold with Release and explains that no new attempt starts automatically when attempts are spent", async () => {
  const fixture = await writesFixture();
  const sent: [string, Record<string, unknown>][] = [];
  Object.defineProperty(fixture.viewer, "change", {
    value: async (kind: string, payload: Record<string, unknown>) => {
      sent.push([kind, payload]);
      return {
        grantRevision: 1,
        grantExpiresAtMs: NOW + 60_000,
        scopeDigest: "sha256:1",
        serverTimeMs: NOW,
        requestId: "req-release",
        requestRevision: 1,
        state: "recorded",
        recordedAtMs: NOW,
      };
    },
  });
  fixture.rows(heldExhaustedRow);
  const seen = fixture.state.view;
  if (!seen) throw new Error("No view");
  fixture.set({
    view: { ...seen, inbox: new Map([[refusedItem.inboxId, refusedItem]]) },
  });

  const view = new InboxView(fixture.state, fixture.writes, fixture.viewer);
  view.update(fixture.state, refusedItem.inboxId, true);

  expect(view.root.textContent).toContain("Publication refused");
  expect(view.detail.textContent).toContain(
    "The protected files changed after the proposal was prepared.",
  );
  const releaseBtn = findButton(view.detail, "Release");
  expect(releaseBtn).toBeDefined();
  releaseBtn?.click();

  // Confirmation clearly states releasing does not start a new attempt when none remain.
  const prompt = view.detail.querySelector(".quick-actions")?.textContent ?? "";
  expect(prompt).toContain("No attempts remain");
  expect(prompt).toContain("retry");

  findButton(view.detail, "Release it")?.click();
  await until(() => sent.length === 1);
  expect(sent).toEqual([
    [
      "work.release",
      {
        workId: heldExhaustedRow.workId,
        expectedEvidenceRevision: heldExhaustedRow.evidenceRevision,
        idempotencyKey: expect.any(String),
        reason: "Asked from the dashboard",
      },
    ],
  ]);
  view.dispose();
});

test("Inbox Release confirmation explains when a new attempt may follow, and unconfirmed kept state hides Release", async () => {
  const fixture = await writesFixture();
  fixture.rows(heldAvailableRow);
  const seen = fixture.state.view;
  if (!seen) throw new Error("No view");
  fixture.set({
    view: { ...seen, inbox: new Map([[refusedItem.inboxId, refusedItem]]) },
  });

  const view = new InboxView(fixture.state, fixture.writes, fixture.viewer);
  view.update(fixture.state, refusedItem.inboxId, true);
  findButton(view.detail, "Release")?.click();
  const prompt = view.detail.querySelector(".quick-actions")?.textContent ?? "";
  expect(prompt).toContain("may offer a new attempt");

  // Unconfirmed device-kept Inbox cards omit Release.
  view.update({ ...fixture.state, kept: true }, refusedItem.inboxId, true);
  expect(findButton(view.detail, "Release")).toBeUndefined();
  view.dispose();
});

test("Work HubActions hides Release for non-human viewers and offers Retry after releasing exhausted work", async () => {
  const fixture = await writesFixture();
  const actions = new HubActions(fixture.viewer);

  // Service principal cannot release.
  const serviceState = {
    ...fixture.state,
    authority: fixture.state.authority
      ? { ...fixture.state.authority, principalKind: "service" as const }
      : undefined,
  };
  actions.update(serviceState, heldExhaustedRow);
  expect(findButton(actions.root, "Release")).toBeUndefined();

  // Human principal sees Release; after hold clears with no attempts left, Retry appears.
  actions.update(fixture.state, heldExhaustedRow);
  expect(findButton(actions.root, "Release")).toBeDefined();
  actions.update(fixture.state, {
    ...heldExhaustedRow,
    state: "blocked",
    blockerKinds: [],
    reason:
      "The protected files changed after the proposal was prepared. No attempts remain.",
  });
  expect(findButton(actions.root, "Release")).toBeUndefined();
  expect(findButton(actions.root, "Retry")).toBeDefined();
  actions.dispose();
});

test("Release confirmation distinguishes exhausted and available PR repair rounds and follow-ups", async () => {
  const fixture = await writesFixture();
  const promptFor = (row: ViewerRowUpdate): string => {
    const actions = new HubActions(fixture.viewer);
    actions.update(fixture.state, row);
    findButton(actions.root, "Release")?.click();
    const text = actions.root.textContent ?? "";
    actions.dispose();
    return text;
  };

  expect(
    promptFor({
      ...heldAvailableRow,
      prNumber: 42,
      reason:
        "On hold. The pull request used its 5 rounds without becoming ready.",
    }),
  ).toContain("Automatic repair rounds are exhausted");

  expect(
    promptFor({
      ...heldAvailableRow,
      prNumber: 42,
      reason: "On hold. Two repair rounds in a row made no progress.",
    }),
  ).toContain("Automatic repair rounds are exhausted");

  expect(
    promptFor({
      ...heldAvailableRow,
      prNumber: 42,
      reason:
        "On hold. The protected files changed after the proposal was prepared.",
    }),
  ).toContain("may offer another repair round");

  expect(
    promptFor({
      ...heldAvailableRow,
      state: "merged",
      prNumber: 42,
      reason: "On hold. The follow-up failed too often.",
    }),
  ).toContain("Automatic follow-ups are exhausted");

  expect(
    promptFor({
      ...heldAvailableRow,
      state: "merged",
      prNumber: 42,
      reason: "On hold. Its follow-up is done.",
    }),
  ).toContain("follow-up is already done");

  expect(
    promptFor({
      ...heldAvailableRow,
      state: "merged",
      prNumber: 42,
      reason: "On hold. A host could not publish the follow-up.",
    }),
  ).toContain("may resume or offer a follow-up");
});
