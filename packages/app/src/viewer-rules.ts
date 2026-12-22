// Scope: the viewer's fixed rules: which refusals end a session or a cursor,
// what a snapshot page that failed asks of its load, and small waits.
import type {
  PageInfo,
  ViewerHelloReply,
  ViewerSnapshotRequest,
} from "@jig/protocol/contract";
import { ViewerError } from "./protocol.ts";
import type { KeptReads } from "./view-store.ts";
import type { CommittedView } from "./viewer-state.ts";

type Authority = ViewerHelloReply["payload"];
export type Phase =
  | "connecting"
  | "catching-up"
  | "live"
  | "busy"
  | "offline"
  | "unavailable";
export interface LiveState {
  readonly authority: Authority | undefined;
  readonly view: CommittedView | undefined;
  /** The rows are the ones this device kept, and the Hub has not yet said
   * what changed since. */
  readonly kept?: boolean;
  /** What the kept rows' grant could read. It decides what is shown before
   * the Hub names the grant, and allows nothing. */
  readonly keptReads?: KeptReads | undefined;
  /** Rows of a new snapshot read so far, while it is read. */
  readonly progress?:
    | { readonly received: number; readonly total: number | undefined }
    | undefined;
  /** When this browser last knew the rows to be the Hub's newest, by its own
   * clock, and whether they still are. A row nobody confirms may be history. */
  readonly confirmedAtMs: number | undefined;
  readonly current: boolean;
  readonly phase: Phase;
  readonly problem: string | undefined;
  /** Privacy-safe failure detail retained for operators, not the status text. */
  readonly diagnostic: string | undefined;
  readonly now: number;
  readonly scopeEpoch: number;
  readonly dataVersion: number;
}

/** The scope fields a reply carries, checked against the session's. */
export type ScopeStamp = Partial<
  Pick<
    Authority,
    "serverTimeMs" | "grantRevision" | "grantExpiresAtMs" | "scopeDigest"
  >
>;
/** Pages one fresh Inbox read may take before the question counts as unread. */
export const INBOX_PAGES_MAX = 10;
// Health carries no rows, so a longer health snapshot is a fault in the reply.
export const healthPages = 20;

/** Host capacity carries no work rows, so a feed update leaves it usable. */
export function readable(kind: string, phase: string): boolean {
  return (
    phase === "live" || (kind === "host.capacity" && phase === "catching-up")
  );
}

/** The Hub's time a reply was made, from its stamp or its envelope. */
export function replyServerTime(
  stamp: Partial<Pick<Authority, "serverTimeMs">>,
  metaTime: number | undefined,
): number | undefined {
  const serverTime = Math.max(metaTime ?? 0, stamp.serverTimeMs ?? 0);
  return serverTime > 0 ? serverTime : undefined;
}

export const lostAuthority = new Set([
  "unauthorized",
  "token-revoked",
  "credential-revoked",
  "credential-suspended",
  "csrf-failed",
  "grant-stale",
  "grant-changed",
  "instance-mismatch",
]);
const lostCursor = new Set([
  "cursor-expired",
  "cursor-invalid",
  "invalid-cursor",
  "snapshot-sequence",
  "feed-sequence",
]);
/** Whether a new snapshot has to take the cursor's place. A reload goes on
 * from a cursor `fromDevice` again, so an answer to it that cannot be read
 * ends it too. */
export function endsCursor(error: unknown, fromDevice: boolean): boolean {
  return (
    error instanceof ViewerError &&
    (lostCursor.has(error.code) ||
      (fromDevice && error.code === "invalid-reply"))
  );
}
/** The Hub answered, and asked to be left alone for a while. */
export const busyText: ReadonlyMap<string, string> = new Map([
  ["hub-busy", "The Hub is busy. Relay tries again by itself."],
  ["rate-limited", "The Hub asked Relay to wait. It tries again by itself."],
  ["recovery-paused", "The Hub is recovering. Relay tries again by itself."],
]);

export interface SnapshotLoad {
  readonly views: ViewerSnapshotRequest["payload"]["views"];
  readonly authority: Authority;
  readonly signal: AbortSignal;
  /** Whether a wait the Hub asks for in the middle of the load is waited out. */
  readonly resumable: boolean;
  /** Rows asked of each page, halved for a link that cannot carry them. */
  size: number;
  /** Refusals in a row that the load waited out. */
  waits: number;
}

/** What a failed snapshot page asks of its load, if anything but its end. */
export function pageFailure(
  error: unknown,
  { signal, resumable, size }: SnapshotLoad,
  cursor: string | undefined,
): "wait" | "smaller" | undefined {
  if (signal.aborted) return undefined;
  const tooMuch =
    (error instanceof DOMException && error.name === "TimeoutError") ||
    (error instanceof ViewerError && error.code === "payload-too-large");
  if (tooMuch) return size > 1 ? "smaller" : undefined;
  const busy = error instanceof ViewerError && busyText.has(error.code);
  return busy && resumable && cursor !== undefined ? "wait" : undefined;
}

export const noInbox: CommittedView["inbox"] = new Map();
export const noHealth: CommittedView["health"] = {
  quarantineActive: false,
  activeHosts: 0,
  degradedSources: [],
  escalatedEffects: 0,
};

export function hasHealth(capabilities: readonly string[]): boolean {
  return capabilities.some(
    (name) => name === "health.read" || name === "fleet.read",
  );
}

export function scopeMatches(a: Authority, b: Authority): boolean {
  return (
    a.instanceId === b.instanceId &&
    a.principalId === b.principalId &&
    a.grantRevision === b.grantRevision &&
    a.scopeDigest === b.scopeDigest
  );
}

export function checkPage(
  page: PageInfo,
  sentCursor: string | undefined,
): void {
  if (
    page.hasMore !== (page.nextCursor !== null) ||
    (page.nextCursor !== null && page.nextCursor === sentCursor)
  ) {
    throw new ViewerError("cursor-invalid");
  }
}

export function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      signal.removeEventListener("abort", finish);
      clearTimeout(timer);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}
