// Scope: the viewer's fixed rules: which refusals end a session or a cursor,
// what a snapshot page that failed asks of its load, and small waits.
import type {
  PageInfo,
  ViewerHelloReply,
  ViewerSnapshotRequest,
} from "@jig/protocol/contract";
import type { KeptWork } from "./kept-work.ts";
import type { HubPause } from "./pause-words.ts";
import { SNAPSHOT_TIMEOUT_MS, ViewerError } from "./protocol.ts";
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
  /** Rows are here and not shown: the Hub has not yet confirmed that they are
   * for whoever is signed in now. */
  readonly withheld?: boolean;
  /** The rows are the ones this device kept, and the Hub has not yet said
   * what changed since. */
  readonly kept?: boolean;
  readonly keptWork?: KeptWork | undefined;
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
  /** Set while the Hub is paused and a person has to act. */
  readonly pause?: HubPause | undefined;
  /** Privacy-safe failure detail shown beside the status for operators. */
  readonly diagnostic: string | undefined;
  readonly now: number;
  readonly scopeEpoch: number;
  readonly dataVersion: number;
  readonly parallelWork?: boolean;
  /** Dashboard build named by the Hub on `viewer.hello` (`jig-relay-...` or `"off"`). */
  readonly relayBuild?: string | undefined;
}

/** A compact feed cannot report changes to an item outside its roster.
 * Refresh a view that requested those items on an ordinary live heartbeat. */
export function onDemandReadDue(state: LiveState, askedAt: number): boolean {
  return (
    state.view?.activeWork === true &&
    state.phase === "live" &&
    state.current &&
    state.now - askedAt >= 15_000
  );
}

/** The longest wait between two tries of a feed that failed. A page has one
 * feed, so this is little to ask of a Hub that comes back. */
const RETRY_MAX_MS = 4_000;

/** The scope fields a reply carries, checked against the session's. */
export type ScopeStamp = Partial<
  Pick<
    Authority,
    "serverTimeMs" | "grantRevision" | "grantExpiresAtMs" | "scopeDigest"
  >
>;
/** The grant's end after a reply, or why the reply belongs to no current grant.
 * A reply about a token carries no grant of its own. */
export function stampedGrantUntil(
  stamp: ScopeStamp,
  authority: Authority | undefined,
  grantUntil: number,
): number {
  const revision = stamp.grantRevision ?? authority?.grantRevision;
  if (
    !authority ||
    revision === undefined ||
    revision < authority.grantRevision
  )
    throw new ViewerError("superseded");
  if (
    revision !== authority.grantRevision ||
    (stamp.scopeDigest !== undefined &&
      stamp.scopeDigest !== authority.scopeDigest)
  ) {
    throw new ViewerError("grant-changed");
  }
  return Math.min(grantUntil, stamp.grantExpiresAtMs ?? grantUntil);
}
/** Whether the rows, Inbox, Health or icons differ from what is shown. */
export function viewChanged(
  view: CommittedView,
  shown: CommittedView | undefined,
): boolean {
  return (
    !shown ||
    view.rows !== shown.rows ||
    view.inbox !== shown.inbox ||
    view.health !== shown.health ||
    view.repoIcons !== shown.repoIcons
  );
}
/** Pages one fresh Inbox read may take before the question counts as unread. */
export const INBOX_PAGES_MAX = 10;
// Health carries no rows, so a longer health snapshot is a fault in the reply.
export const healthPages = 20;

export function workReadKind(kind: string): boolean {
  return kind === "work.list" || kind === "work.show";
}

/** Host capacity carries no work rows, so a feed update leaves it usable. The
 * kept choice of repositories comes before the first list, which waits for it. */
export function readable(
  kind: string,
  phase: string,
  parallelWork = false,
): boolean {
  return (
    phase === "live" ||
    (phase === "catching-up" &&
      (kind === "host.capacity" ||
        (parallelWork && (workReadKind(kind) || kind === "working-set"))))
  );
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
  ["hub-busy", "Jig is busy. Trying again automatically."],
  ["rate-limited", "Jig asked this page to wait. Trying again automatically."],
  // Only a Hub that says so goes on by itself.
  ["recovery-paused", "Jig is paused or recovering."],
]);

export interface SnapshotLoad {
  readonly views: ViewerSnapshotRequest["payload"]["views"];
  readonly authority: Authority;
  readonly signal: AbortSignal;
  /** Whether a wait the Hub asks for in the middle of the load is waited out. */
  readonly resumable: boolean;
  /** Rows asked of each page, halved for a link that cannot carry them. */
  size: number;
  /** The most rows growth asks for: full size, or less below a page that was
   * too large for the link's byte limit or missed its deadline right after
   * growth. */
  cap: number;
  /** Whether `size` was reached by growth on the previous answered page. */
  grew: boolean;
  /** Refusals in a row that the load waited out. */
  waits: number;
}

/** The most rows the contract lets one snapshot page carry. The Hub counts
 * requests per person and minute, so small pages would spend that count on a
 * few page loads of a long history. */
const SNAPSHOT_ROWS = 200;

/** The fewest rows that a slow first page is asked for with. Every later page
 * is as small, so fewer would turn one slow answer into hundreds of requests. */
const FIRST_ROWS_MIN = 50;

/** A page that answered within this share of its deadline leaves the link
 * room for more rows; a slower one is not asked for more. */
const WELL_WITHIN_SHARE = 4;

/** The page sizes a load starts with. */
export function fullPages(): Pick<SnapshotLoad, "size" | "cap" | "grew"> {
  return {
    size: SNAPSHOT_ROWS,
    cap: SNAPSHOT_ROWS,
    grew: false,
  };
}

/** What a failed snapshot page asks of its load, if anything but its end. */
export function pageFailure(
  error: unknown,
  { signal, resumable, size }: SnapshotLoad,
  cursor: string | undefined,
): "wait" | "smaller" | undefined {
  if (signal.aborted) return undefined;
  const tooSlow =
    error instanceof DOMException && error.name === "TimeoutError";
  const tooMuch =
    tooSlow ||
    (error instanceof ViewerError && error.code === "payload-too-large");
  // The Hub reads the whole view before its first page, however small that is.
  const least = tooSlow && cursor === undefined ? FIRST_ROWS_MIN : 1;
  if (tooMuch) return size > least ? "smaller" : undefined;
  const busy = error instanceof ViewerError && busyText.has(error.code);
  return busy && resumable && cursor !== undefined ? "wait" : undefined;
}

/** Halves a page that was too large or too slow. A page over the link's byte
 * limit, or a page that missed its deadline at a size reached by growth, also
 * lowers the load's cap so growth does not swing back to a size that fails.
 * Timeouts at the start size or halved sizes leave the cap alone so a load
 * recovers to full-size pages after a stall. */
export function pageSmaller(load: SnapshotLoad, error: unknown): void {
  const tooLarge =
    error instanceof ViewerError && error.code === "payload-too-large";
  if (tooLarge || load.grew)
    load.cap = Math.min(
      load.cap,
      load.size - Math.max(1, Math.floor(load.size / 4)),
    );
  load.size = Math.floor(load.size / 2);
  load.grew = false;
}

/** Grows a page that answered well within its deadline. Doubling reaches
 * full-size pages quickly once a link has recovered, and the cap keeps growth
 * below a size that failed for the byte limit or timed out after growth. */
export function pageAnswered(load: SnapshotLoad, tookMs: number): void {
  load.grew = false;
  if (tookMs > SNAPSHOT_TIMEOUT_MS / WELL_WITHIN_SHARE) return;
  const next = Math.min(load.cap, load.size * 2);
  if (next > load.size) {
    load.size = next;
    load.grew = true;
  }
}

export const noInbox: CommittedView["inbox"] = new Map();
export const noHealth: CommittedView["health"] = {
  quarantineActive: false,
  activeHosts: 0,
  degradedSources: [],
  escalatedEffects: 0,
};

export function withActiveWork(
  view: CommittedView,
  snapshot: {
    readonly active: boolean;
    readonly resumable: boolean;
    readonly current: boolean;
    readonly cursor: string | undefined;
  },
): CommittedView {
  if (!snapshot.active || !snapshot.resumable) return view;
  return {
    ...view,
    activeWork: true,
    ...(snapshot.current && snapshot.cursor === undefined
      ? { currentActiveWork: true }
      : {}),
  };
}

export function snapshotViews(
  capabilities: readonly string[],
): ViewerSnapshotRequest["payload"]["views"] {
  return hasHealth(capabilities)
    ? ["work", "merge", "inbox", "health"]
    : ["work", "merge", "inbox"];
}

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

/** An answer, or undefined from a Hub that has no route for the question and
 * answers as for any unknown path. */
export async function ifServed<T>(answer: Promise<T>): Promise<T | undefined> {
  try {
    return await answer;
  } catch (error) {
    if (error instanceof ViewerError && error.code === "not-found")
      return undefined;
    throw error;
  }
}

/** The wait after a failure: what the Hub asked for in full, and more of its
 * own that a person who comes back (`nudged`) cuts short. */
export async function retryPause(
  failures: number,
  askedMs: number,
  signal: AbortSignal,
  nudged: AbortSignal,
): Promise<void> {
  const backoff = Math.min(RETRY_MAX_MS, 500 * 2 ** Math.min(failures - 1, 6));
  const asked = Math.max(0, askedMs);
  const own = backoff * (0.75 + Math.random() / 4) - asked;
  if (asked > 0) await pause(asked, signal);
  if (own > 0) await pause(own, AbortSignal.any([signal, nudged]));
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
