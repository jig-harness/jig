// Scope: the Inbox over a live view held in memory, with the Hub's replies to
// Publish, Release and Merge under the test's control.
import { createHash } from "node:crypto";
import type {
  MergeControl,
  PublicationShowReply,
  ViewerInboxItem,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import { publicationPreviewBytes } from "@jig/protocol/publication-preview";
import { InboxView } from "../inbox-view.ts";
import type { LiveState, LiveViewer } from "../live-viewer.ts";
import { until } from "./dom.ts";
import { hello, NOW } from "./fixtures.ts";
import { REPO, writesFixture } from "./personal-fixtures.ts";

const WORK = "issue:github.com:1001:22";
export const publication: ViewerInboxItem = {
  inboxId: "publication:0123456789abcdef01234567",
  workId: WORK,
  repoId: REPO,
  category: "review-ready",
  summary: "Draft pull request waits for approval: #22 · Export report",
  createdAtMs: NOW - 60_000,
  occurrenceId: "publication:0123456789abcdef01234567",
};
/** A hold the Hub placed when it refused to publish. */
export const refusal = {
  holdId: "refused:op-1",
  kind: "hold",
  placedBy: "hub",
  placedAtMs: NOW - 60_000,
} as const;
export const held: ViewerInboxItem = {
  ...publication,
  inboxId: refusal.holdId,
  occurrenceId: refusal.holdId,
  category: "budget-exhausted",
  summary:
    "Publication refused — The approved branch is missing. (#22 · Export report)",
};
export const row: ViewerRowUpdate = {
  workId: WORK,
  repoId: REPO,
  issueKey: "22",
  title: "Export report",
  state: "waiting",
  evidenceRevision: 1,
  updatedAtMs: NOW,
  reason: "The result waits for approval.",
};
const content = {
  commit: "a".repeat(40),
  title: "Export report",
  body: "",
  files: ["src/export.ts"],
  protectedFiles: [],
  diff: "+export",
};
export const heldRow: ViewerRowUpdate = {
  ...row,
  blockerKinds: ["hold"],
  holds: [refusal],
  reason: "On hold. The approved branch is missing.",
};
export const pull: ViewerRowUpdate = {
  workId: "pull:github.com:1001:7",
  repoId: REPO,
  prNumber: 7,
  title: "Export report",
  state: "ready-to-merge",
  evidenceRevision: 1,
  updatedAtMs: NOW,
};
export const ready: ViewerInboxItem = {
  ...publication,
  inboxId: "merge-ready:x",
  occurrenceId: "merge-ready:x",
  workId: pull.workId,
  category: "merge-ready",
  summary: "Ready to merge: PR #7 · Export report",
};
/** What the Hub says of a pull request that can be merged at this commit. */
export const mergeable = (over: Partial<MergeControl> = {}): MergeControl =>
  ({
    workId: pull.workId,
    occurrenceId: ready.occurrenceId,
    repoId: REPO,
    prNumber: 7,
    title: "Export report",
    evidenceRevision: 1,
    headSha: "a".repeat(40),
    baseRef: "main",
    comparison: {
      baseSha: "b".repeat(40),
      files: [{ path: "src/export.ts" }],
      checks: [],
    },
    button: "merge",
    waitsFor: [],
    ...over,
  }) as unknown as MergeControl;

const previewOf = (prepared: typeof content) => ({
  ...prepared,
  digest: `sha256:${createHash("sha256").update(publicationPreviewBytes(prepared)).digest("hex")}`,
});

export async function inbox(
  capabilities: readonly string[],
  item: ViewerInboxItem = publication,
  shown: ViewerRowUpdate | null = row,
  merges: MergeControl[] = [],
  showRow?: (
    workId: string,
    signal?: AbortSignal,
  ) => Promise<{ row: ViewerRowUpdate }>,
) {
  const fixture = await writesFixture();
  const asked: string[] = [];
  const sent: [string, Record<string, unknown>][] = [];
  /** What the Hub now says of the publication, beside the prepared change. */
  const status: Partial<PublicationShowReply["payload"]> = {
    attempt: 1,
    occurrenceId: publication.occurrenceId as string,
  };
  let preview = previewOf(content);
  /** The host prepares the result again with other content. */
  const revise = (over: Partial<typeof content>) => {
    preview = previewOf({ ...content, ...over });
  };
  let reply: Promise<unknown> | undefined;
  let requestState = "recorded";
  const viewer = {
    get state() {
      return fixture.state;
    },
    publication: async () => ({
      preview,
      canApprove: true,
      canWithdraw: false,
      ...status,
    }),
    change: async (kind: string, payload: Record<string, unknown>) => {
      asked.push(kind);
      sent.push([kind, payload]);
      await reply;
      return { requestId: "req-1", state: "recorded", recordedAtMs: NOW };
    },
    request: async (requestId: string) => ({
      requestId,
      state: requestState,
    }),
    merge: async (workId: string) => {
      asked.push(`merge.show ${workId}`);
      return { items: merges, truncated: false };
    },
    ...(showRow
      ? {
          show: async (workId: string, signal?: AbortSignal) => {
            asked.push(`work.show ${workId}`);
            return await showRow(workId, signal);
          },
        }
      : {}),
  } as unknown as LiveViewer;
  const view = new InboxView(fixture.state, fixture.writes, viewer);
  const set = (
    items: readonly ViewerInboxItem[],
    current: ViewerRowUpdate | null = shown,
    over: Partial<LiveState> = {},
    selected?: string,
  ) => {
    const { view: seen } = fixture.state;
    if (!seen) throw new Error("No view");
    fixture.set({
      phase: "live",
      authority: { ...hello, capabilities: [...capabilities] } as never,
      view: {
        ...seen,
        rows: current ? new Map([[current.workId, current]]) : new Map(),
        inbox: new Map(items.map((one) => [one.inboxId, one])),
      },
      ...over,
    });
    view.update(fixture.state, selected, true);
  };
  set([item]);
  const press = async (label: string) => {
    const find = () =>
      [...view.detail.querySelectorAll("button")].find(
        ({ textContent, disabled }) => textContent === label && !disabled,
      );
    await until(() => find() !== undefined);
    find()?.click();
  };
  /** The Hub's next reply waits until the answer of this is called. */
  const holdReply = (): ((fault?: Error) => void) => {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    reply = promise;
    return (fault) => (fault ? reject(fault) : resolve());
  };
  return {
    view,
    set,
    press,
    asked,
    sent,
    status,
    merges,
    holdReply,
    setOutcome: (next: string) => {
      requestState = next;
    },
    revise,
    github: fixture.github,
  };
}
