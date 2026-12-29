// Scope: a person's hold on a merged pull request in Inbox: card wording, rank,
// Release confirmation for a follow-up that has not begun vs one with a finished
// result waiting to publish, fallback work.show lookup, and rights checks.
import { expect, test } from "bun:test";
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import { inboxRank } from "../inbox-card.ts";
import { InboxView } from "../inbox-view.ts";
import { labelOf, nextOf, titleOf, whyOf } from "../inbox-words.ts";
import type { LiveViewer } from "../live-viewer.ts";
import { until, useDocument } from "./dom.ts";
import { hello, NOW } from "./fixtures.ts";
import { inbox } from "./inbox-fixture.ts";
import { REPO, writesFixture } from "./personal-fixtures.ts";

useDocument();

const OPERATE = ["work.read", "work.operate"];
const READ_ONLY = ["work.read"];
const PULL_WORK = "pull:github.com:1001:7";

const viewerHold = {
  holdId: "hold:0123456789abcdef0123456789abcdef",
  kind: "hold",
  placedBy: "viewer",
  placedAtMs: NOW - 60_000,
} as const;

const adminHold = {
  holdId: "hold:fedcba9876543210fedcba9876543210",
  kind: "hold",
  placedBy: "administrator",
} as const;

const startHeldItem: ViewerInboxItem = {
  inboxId: viewerHold.holdId,
  workId: PULL_WORK,
  repoId: REPO,
  occurrenceId: viewerHold.holdId,
  category: "budget-exhausted",
  summary: "Follow-up held: PR #7 · Export report",
  createdAtMs: NOW - 60_000,
};

const resultHeldItem: ViewerInboxItem = {
  inboxId: adminHold.holdId,
  workId: PULL_WORK,
  repoId: REPO,
  occurrenceId: adminHold.holdId,
  category: "budget-exhausted",
  summary: "Follow-up result held: PR #7 · Export report",
  createdAtMs: NOW - 60_000,
};

const mergedStartHeldRow: ViewerRowUpdate = {
  workId: PULL_WORK,
  repoId: REPO,
  prNumber: 7,
  title: "Export report",
  state: "merged",
  evidenceRevision: 2,
  updatedAtMs: NOW,
  blockerKinds: ["hold"],
  holds: [viewerHold, adminHold],
  reason:
    "Pull request #7 was merged as aaaaaaaaaaaa. Its follow-up waits until the hold or stop is released. On hold.",
};

const mergedResultHeldRow: ViewerRowUpdate = {
  workId: PULL_WORK,
  repoId: REPO,
  prNumber: 7,
  title: "Export report",
  state: "running",
  attempt: 1,
  evidenceRevision: 3,
  updatedAtMs: NOW,
  blockerKinds: ["hold"],
  holds: [adminHold],
  reason:
    "Pull request #7 was merged as aaaaaaaaaaaa. Its follow-up is under way. Asked to hold. The machine has not confirmed it yet.",
};

test("not-begun follow-up hold card explains start on release and sends its holdId", async () => {
  expect(inboxRank(startHeldItem)).toBe(2);
  expect(labelOf(startHeldItem)).toBe("Follow-up on hold");
  expect(titleOf(startHeldItem)).toBe("Release “Export report”?");
  expect(whyOf(startHeldItem)).toContain("stops its follow-up from starting");
  expect(nextOf(startHeldItem)).toContain("let a machine begin the follow-up");

  const { view, press, sent } = await inbox(
    OPERATE,
    startHeldItem,
    mergedStartHeldRow,
  );
  const text = () => view.detail.textContent ?? "";
  expect(view.detail.querySelector("h2")?.textContent).toBe(
    "Release “Export report”?",
  );
  await press("Release");
  expect(text()).toContain("a person’s hold");
  expect(text()).toContain("Any other hold or stop stays.");
  expect(text()).toContain(
    "If none is left, Jig may let a machine begin the follow-up.",
  );
  await press("Release it");
  await until(() => sent.length > 0);
  expect(sent).toEqual([
    [
      "work.release",
      expect.objectContaining({
        workId: PULL_WORK,
        holdId: viewerHold.holdId,
        expectedEvidenceRevision: 2,
      }),
    ],
  ]);
  view.dispose();
});

test("finished-and-waiting follow-up hold card explains publishing the finished result", async () => {
  expect(inboxRank(resultHeldItem)).toBe(2);
  expect(labelOf(resultHeldItem)).toBe("Follow-up on hold");
  expect(titleOf(resultHeldItem)).toBe("Release “Export report”?");
  expect(whyOf(resultHeldItem)).toContain(
    "finished follow-up result from being published",
  );
  expect(nextOf(resultHeldItem)).toContain(
    "publish the finished follow-up result",
  );

  const { view, press, sent } = await inbox(
    OPERATE,
    resultHeldItem,
    mergedResultHeldRow,
  );
  const text = () => view.detail.textContent ?? "";
  await press("Release");
  expect(text()).toContain("an administrator’s hold");
  expect(text()).toContain("Any other hold or stop stays.");
  expect(text()).toContain(
    "If none is left, its machine can publish the finished follow-up result.",
  );
  await press("Release it");
  await until(() => sent.length > 0);
  expect(sent).toEqual([
    [
      "work.release",
      expect.objectContaining({
        workId: PULL_WORK,
        holdId: adminHold.holdId,
        expectedEvidenceRevision: 3,
      }),
    ],
  ]);
  view.dispose();
});

test("card loads the merged row via work.show when the snapshot omits closed rows", async () => {
  const fixture = await writesFixture();
  const shownWorkIds: string[] = [];
  const sent: [string, Record<string, unknown>][] = [];
  const viewer = {
    get state() {
      return fixture.state;
    },
    show: async (workId: string) => {
      shownWorkIds.push(workId);
      return { row: mergedStartHeldRow };
    },
    change: async (kind: string, payload: Record<string, unknown>) => {
      sent.push([kind, payload]);
      return { requestId: "req-1", state: "recorded", recordedAtMs: NOW };
    },
  } as unknown as LiveViewer;
  const view = new InboxView(fixture.state, fixture.writes, viewer);
  const { view: seen } = fixture.state;
  if (!seen) throw new Error("No view");
  fixture.set({
    phase: "live",
    authority: { ...hello, capabilities: [...OPERATE] } as never,
    view: {
      ...seen,
      rows: new Map(),
      inbox: new Map([[startHeldItem.inboxId, startHeldItem]]),
    },
  });
  view.update(fixture.state, startHeldItem.inboxId, true);
  await until(() =>
    [...view.detail.querySelectorAll("button")].some(
      (b) => b.textContent === "Release",
    ),
  );
  expect(shownWorkIds).toEqual([PULL_WORK]);
  const click = async (label: string) => {
    const find = () =>
      [...view.detail.querySelectorAll("button")].find(
        ({ textContent, disabled }) => textContent === label && !disabled,
      );
    await until(() => find() !== undefined);
    find()?.click();
  };
  await click("Release");
  await click("Release it");
  await until(() => sent.length > 0);
  expect(sent[0]).toEqual([
    "work.release",
    expect.objectContaining({ holdId: viewerHold.holdId }),
  ]);
  view.dispose();
});

test("only a human who may operate on the repository gets the Release button", async () => {
  const hasRelease = async (
    capabilities: readonly string[],
    authorityOver: Record<string, unknown> = {},
  ) => {
    const { view, set } = await inbox(
      capabilities,
      startHeldItem,
      mergedStartHeldRow,
    );
    if (Object.keys(authorityOver).length > 0) {
      set(
        [startHeldItem],
        mergedStartHeldRow,
        {
          authority: {
            ...hello,
            capabilities: [...capabilities],
            ...authorityOver,
          } as never,
        },
        startHeldItem.inboxId,
      );
    }
    const found = [...view.detail.querySelectorAll("button")].some(
      (b) => b.textContent === "Release",
    );
    const noAccess = (view.detail.textContent ?? "").includes(
      "Your access does not allow this here.",
    );
    view.dispose();
    return { found, noAccess };
  };

  expect(await hasRelease(READ_ONLY)).toEqual({ found: false, noAccess: true });
  expect(await hasRelease(OPERATE, { principalKind: "service" })).toEqual({
    found: false,
    noAccess: true,
  });
  expect(await hasRelease(OPERATE, { operateRepositories: [] })).toEqual({
    found: false,
    noAccess: true,
  });
  expect(await hasRelease(OPERATE, { operateRepositories: [REPO] })).toEqual({
    found: true,
    noAccess: false,
  });
});
