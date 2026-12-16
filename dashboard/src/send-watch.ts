/** A bounded burst of read-only refreshes after posting, until the tick reports the station's receipt/outcome. */
import { useSyncExternalStore } from "react";
import type {
  LineDecision,
  LineSnapshot,
  StationReceiptState,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { extractReferenceUrl } from "./sent.ts";

export const ANSWER_POLL_MS = 3_000;
export const ANSWER_WAIT_MS = 90_000;

const TERMINAL_RECEIPTS: ReadonlySet<StationReceiptState> = new Set([
  "acted",
  "held",
  "refused",
]);

interface Watch {
  repo: string;
  target: string;
  urls: string[];
  questionIds: string[];
  until: number;
  startedAtMs: number;
}
const watches = new Map<string, Watch>();
const listeners = new Set<() => void>();
let revision = 0;

function notify(): void {
  revision++;
  for (const listener of listeners) listener();
}

function watchKey(repo: string, target: string): string {
  return `${repo} ${target}`;
}

export function watchAnswer(
  repo: string,
  target: string,
  urls: string[],
  now = performance.now(),
  questionIds: readonly string[] = [],
  startedAtMs = Date.now(),
): void {
  watches.set(watchKey(repo, target), {
    repo,
    target,
    urls: [...urls],
    questionIds: [...questionIds],
    until: now + ANSWER_WAIT_MS,
    startedAtMs,
  });
  notify();
}

export function subscribeAnswerWatch(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function answerWatchRevision(): number {
  return revision;
}

/** Whether a recently posted answer for `(repo, target)` is still awaiting station receipt. */
export function isWatchingAnswer(
  repo: string,
  target: string,
  now = performance.now(),
  questionId?: string | null,
): boolean {
  const active = watches.get(watchKey(repo, target));
  return (
    active !== undefined &&
    now < active.until &&
    (questionId === undefined ||
      questionId === null ||
      active.questionIds.includes(questionId))
  );
}

/** React hook tracking whether `(repo, target)` is currently polling for a station receipt. */
export function useAnswerWatch(
  repo: string,
  target: string,
  questionId?: string | null,
): boolean {
  useSyncExternalStore(
    subscribeAnswerWatch,
    answerWatchRevision,
    answerWatchRevision,
  );
  return isWatchingAnswer(repo, target, performance.now(), questionId);
}

function receiptSettled(decision: LineDecision, matchingUrl: boolean): boolean {
  const state = decision.inbox?.receipt.state;
  if (state === undefined) return false;
  if (TERMINAL_RECEIPTS.has(state)) return true;
  return state === "expired" && matchingUrl;
}

function decisionMatchesUrl(decision: LineDecision, url: string): boolean {
  const refUrl = extractReferenceUrl(decision.inbox?.submission.reference);
  return refUrl !== null && refUrl === url;
}

function receiptIsNewerThanWatch(
  decision: LineDecision,
  startedAtMs: number,
): boolean {
  const at = decision.inbox?.receipt.at;
  if (at == null) return false;
  const ms = Date.parse(at);
  return Number.isFinite(ms) && ms > startedAtMs;
}

function receiptMatchesWatchedSubmission(
  decision: LineDecision,
  watch: Watch,
): boolean {
  const state = decision.inbox?.receipt.state;
  if (state === undefined) return false;
  const refUrl = extractReferenceUrl(decision.inbox?.submission.reference);
  // If the server's receipt is bound to a DIFFERENT comment URL,
  // it belongs to an earlier answer and must not cancel polling for our new comment.
  if (
    refUrl !== null &&
    watch.urls.length > 0 &&
    !watch.urls.includes(refUrl)
  ) {
    return false;
  }
  const matchingUrl = refUrl !== null && watch.urls.includes(refUrl);
  if (state === "acted") return true;
  if (state === "refused" || state === "held") {
    if (watch.urls.length === 0 || matchingUrl) return true;
    // When submission.reference is absent, require a receipt recorded strictly
    // after this watch started so a prior refused/held receipt never stops resend polling.
    return receiptIsNewerThanWatch(decision, watch.startedAtMs);
  }
  return state === "expired" && matchingUrl;
}

function watchSettled(
  watch: Watch,
  decisions: readonly LineDecision[] | undefined,
): boolean {
  if (decisions === undefined || decisions.length === 0) return false;
  const settledByUrl =
    watch.urls.length > 0 &&
    watch.urls.every((url) =>
      decisions.some(
        (d) =>
          (d.acted?.outcome != null &&
            d.acted.answer?.startsWith(`${url} `) === true) ||
          (decisionMatchesUrl(d, url) && receiptSettled(d, true)),
      ),
    );
  if (settledByUrl) return true;
  if (watch.questionIds.length === 0) return false;
  return watch.questionIds.every((questionId) =>
    decisions.some(
      (d) =>
        d.inbox?.questionId === questionId &&
        receiptMatchesWatchedSubmission(d, watch),
    ),
  );
}

/** The next interval; expiry and a station receipt/outcome both end the burst, even when the need vanished before this page read it. */
export function answerReadInterval(
  line: LineSnapshot | null,
  now = performance.now(),
): number {
  let changed = false;
  for (const [key, watch] of watches) {
    const need = line?.needs.find(
      (n) => n.repo === watch.repo && n.target === watch.target,
    );
    const settled = watchSettled(watch, need?.decisions);
    const held = line?.answeredHolds?.some(
      (h) => h.repo === watch.repo && h.target === watch.target,
    );
    if (now >= watch.until || settled || held) {
      watches.delete(key);
      changed = true;
    }
  }
  if (changed) notify();
  return watches.size > 0 ? ANSWER_POLL_MS : 60_000;
}
