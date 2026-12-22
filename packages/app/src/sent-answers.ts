// Scope: the answers this page sends to the Hub for agents' questions
// (OP-VIEW-22). One answer keeps one idempotency key until its fate is known,
// so a lost reply is repeated and never answers twice. They outlast the Inbox
// page, and end with the person's access.
import type { ViewerInboxItem } from "@jig/protocol/contract";
import { askedBy, type Option, showsNow } from "./hub-question.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import {
  diagnostic,
  randomHex,
  ViewerError,
  ViewerRefusal,
} from "./protocol.ts";
import { deviceNow } from "./wall-time.ts";

type Fate =
  | { readonly state: "sending" }
  /** The Hub's reply did not arrive: it may hold the answer or not. */
  | { readonly state: "unknown" }
  /** Nothing was recorded, and the question can still be answered. */
  | { readonly state: "refused"; readonly message: string }
  /** Nothing was recorded, and this question takes no answer any more. */
  | { readonly state: "outdated" }
  /** `attempt` is the one that started after the answer. */
  | {
      readonly state: "recorded";
      readonly recordedAtMs: number;
      readonly attempt?: number;
    };

export interface SentAnswer {
  readonly item: ViewerInboxItem;
  readonly option: Option;
  readonly note: string;
  readonly sentAtMs: number;
  readonly fate: Fate;
}
type Sent = SentAnswer & { readonly key: string; fate: Fate };

const refusals: Readonly<Record<string, string>> = {
  "effect-forbidden":
    "The Hub takes no answers for now: one of its hosts is not verified to keep agents away from this dashboard. The question still waits. Whoever runs the Hub can add that host to dashboardApprovalHosts.",
  "outside-scope": "Your access no longer allows an answer here.",
  "not-found":
    "The Hub does not know this question for you, or it does not take answers yet.",
  "hub-busy":
    "The Hub is busy or still reads a change of the issue. Send your answer again in a moment.",
  offline: "The page lost the Hub before your answer was sent.",
};

const codeOf = (error: unknown) =>
  error instanceof ViewerError ? error.code : "";

/** What came of a request that failed. The Hub looks a repeat's key up before
 * it looks at the question, so these two say that no earlier one counted
 * either. Any other refusal of a repeat says nothing about the one before. */
function fateOf(error: unknown, repeated: boolean): Fate {
  const code = codeOf(error);
  if (!(error instanceof ViewerRefusal)) return { state: "unknown" };
  if (code === "stale-revision") return { state: "outdated" };
  if (repeated && code !== "effect-forbidden") return { state: "unknown" };
  const message =
    refusals[code] ?? diagnostic(error, "The Hub refused this answer.");
  return { state: "refused", message: `${message} Nothing was recorded.` };
}

const occurrenceOf = ({ occurrenceId, inboxId }: ViewerInboxItem) =>
  occurrenceId ?? inboxId;

export class SentAnswers {
  readonly #viewer: LiveViewer;
  readonly #answers = new Map<string, Sent>();
  readonly #listeners = new Set<() => void>();
  #scopeEpoch: number;

  constructor(viewer: LiveViewer) {
    this.#viewer = viewer;
    this.#scopeEpoch = viewer.state.scopeEpoch;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** The answers of the scope that is open now. Another person's sees none. */
  get #sent(): Map<string, Sent> {
    const { scopeEpoch } = this.#viewer.state;
    if (scopeEpoch !== this.#scopeEpoch) this.#answers.clear();
    this.#scopeEpoch = scopeEpoch;
    return this.#answers;
  }

  /** An answer is acted on once a later attempt than the one that asked is
   * there. */
  sync({ view }: LiveState): void {
    for (const { item, fate, key } of this.#sent.values()) {
      if (fate.state !== "recorded" || fate.attempt !== undefined) continue;
      const attempt = view?.rows.get(item.workId)?.attempt;
      const asked = item.decision && askedBy(item.decision);
      if (attempt !== undefined && asked !== undefined && attempt > asked)
        this.#settle(item, key, { ...fate, attempt });
    }
  }

  of(item: ViewerInboxItem): SentAnswer | undefined {
    return this.#sent.get(occurrenceOf(item));
  }

  /** Whether the question has left the open ones: the Hub has the answer, or
   * may have it. */
  settled(item: ViewerInboxItem): boolean {
    const state = this.of(item)?.fate.state;
    return state === "recorded" || state === "unknown";
  }

  all(): readonly SentAnswer[] {
    return [...this.#sent.values()];
  }

  /** Sends the answer once: a second press while the first is under way, or
   * after it may have been recorded, does nothing. */
  send(item: ViewerInboxItem, option: Option, note: string): void {
    const before = this.of(item)?.fate.state;
    if (before !== undefined && before !== "refused") return;
    const key = randomHex(16);
    this.#sent.set(occurrenceOf(item), {
      item,
      option,
      note,
      key,
      sentAtMs: deviceNow(),
      fate: { state: "sending" },
    });
    void this.#ask(item, key, false);
  }

  /** The same request again, which the Hub answers with the same receipt. */
  repeat(item: ViewerInboxItem): void {
    const sent = this.#sent.get(occurrenceOf(item));
    if (sent?.fate.state !== "unknown") return;
    sent.fate = { state: "sending" };
    void this.#ask(item, sent.key, true);
  }

  #settle(item: ViewerInboxItem, key: string, fate: Fate): void {
    const sent = this.#sent.get(occurrenceOf(item));
    if (sent?.key === key) sent.fate = fate;
  }

  async #ask(
    item: ViewerInboxItem,
    key: string,
    repeated: boolean,
  ): Promise<void> {
    const sent = this.#sent.get(occurrenceOf(item));
    const { occurrenceId, questionDigest, workId } = item;
    this.#emit();
    try {
      if (!sent || !occurrenceId || !questionDigest)
        throw new ViewerRefusal("invalid-request");
      // What is shown may be history, whatever the button looked like.
      if (!showsNow(this.#viewer.state)) throw new ViewerRefusal("offline");
      const { recordedAtMs } = await this.#viewer.change(
        "work.answer",
        {
          workId,
          expectedOccurrenceId: occurrenceId,
          questionDigest,
          option: sent.option.id,
          ...(sent.note ? { note: sent.note } : {}),
          idempotencyKey: key,
        },
        new AbortController().signal,
      );
      this.#settle(item, key, { state: "recorded", recordedAtMs });
    } catch (error) {
      this.#settle(item, key, fateOf(error, repeated));
    }
    this.#emit();
  }

  #emit(): void {
    for (const listener of this.#listeners) listener();
  }
}
