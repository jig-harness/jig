/**
 * Board-less GitHub Issues queues served from the hub's copy
 * (`plugin/hub/core/world-github-issues.ts`), under the 2026-12-07 ruling
 * (1B) and ADR-0016 amendment v1.6:
 *
 * - **Board-less repositories only.** A repository whose tracker names a
 *   GitHub Project board (`board:...` selector) stays direct: the hub's App
 *   holds repository permissions only, never organization Projects read.
 * - **Assigned open queues, referenced issues, epic children and facet
 *   stores.** `dispatchSource.queue` reads the repository's `assignedLogins`
 *   index and each listed `issue:<n>` copy in pages of up to `HUB_READ_TARGETS`
 *   (handling `READ_DEFERRED` continuations); `dispatchSource.issue` and
 *   `dispatchSource.issues` answer from the tick's prefetched copies and
 *   `POST /v1/read` for blockers and parents (open or closed) in hub-served
 *   repositories; `dispatchSource.children` answers open sub-issues from the
 *   parent's `subIssues` and the same issue reader; `changedSince` skips the
 *   direct GitHub change probe while the hub serves the queue; and
 *   `facetStores({ discovery: false })` seeds `issueStores` from the
 *   repository copy when complete.
 * - **Launch-time checks stay direct.** `directTrackerOf` unwraps this
 *   wrapper so `tracked.tracker` (used by `freshPickup`, `freshServedPickup`,
 *   `retryClaimChanged`, `readPickupConditions`, `planMergeReader`, and
 *   overlap reads) always reads GitHub directly.
 * - **Whole and current, or fall back cleanly.** Any missing, stale,
 *   oversized, webhook-lagged, capped or malformed copy falls back to the
 *   direct tracker and records a `hubNotServed` entry (`part: "tracker"`).
 */
import {
  READ_DEFERRED,
  READ_OVERSIZED,
} from "../../hub/core/host-read-size.ts";
import { swallow } from "../../shared/errors.ts";
import { isRecord } from "../../shared/guards.ts";
import { log } from "../../shared/log.ts";
import { failed, ok } from "../../shared/outcome.ts";
import { currentMs, parseMs } from "../../shared/time.ts";
import type {
  DispatchRawIssue,
  DispatchSource,
  Tracker,
} from "../../skills/do-item/scripts/lib/tracker/port.ts";
import type { HubNotServed, HubReads } from "./hub-forge.ts";
import {
  canonicalKey,
  type HeldOutcome,
  type ParsedRepoQueue,
  parseIssueKey,
  validateHubIssue,
  validateRepoQueue,
} from "./hub-github-facts.ts";
import {
  HUB_READ_TARGETS,
  type HubHeld,
  type HubReadSlot,
} from "./hub-tick.ts";
import { pool } from "./pool.ts";
import type { TickBound } from "./sources/bounded.ts";

const DEFAULT_BACKGROUND_BOUND_MS = 75 * 60_000;

const unwrapped = new WeakMap<Tracker, Tracker>();

/** Record the direct tracker beneath a hub-backed wrapper (`directTrackerOf`). */
export function registerDirectTracker(wrapped: Tracker, direct: Tracker): void {
  unwrapped.set(wrapped, direct);
}

/** Unwrap a hub-backed tracker to the direct tracker beneath it (for checks at use). */
export function directTrackerOf(tracker: Tracker): Tracker {
  return unwrapped.get(tracker) ?? tracker;
}

/**
 * The selectors active on `source` (`requirements` plus `shape` JSON array).
 * Returns `null` when `shape` cannot be parsed so callers fail closed to the
 * direct tracker rather than misclassifying a widened board or closed queue.
 */
function selectorsOf(source: DispatchSource): string[] | null {
  const out = [...(source.requirements ?? [])];
  if (typeof source.shape === "string") {
    try {
      const parsed: unknown = JSON.parse(source.shape);
      if (!Array.isArray(parsed)) return null;
      for (const item of parsed) {
        if (typeof item !== "string") return null;
        out.push(item);
      }
    } catch (error) {
      swallow(
        error,
        "unparseable GitHub dispatch source shape; falling back to the direct tracker",
      );
      return null;
    }
  }
  return out;
}

function isBoardBacked(source: DispatchSource): boolean {
  const selectors = selectorsOf(source);
  return (
    selectors === null || selectors.some((name) => name.startsWith("board:"))
  );
}

function wantsClosedQueue(source: DispatchSource): boolean {
  const selectors = selectorsOf(source);
  return selectors === null || selectors.includes("queue-closed");
}

interface IssueCopies {
  readonly held: Map<number, HubHeld>;
  readonly oversized: number[];
  readonly unheld: Map<number, string>;
}

function classifySlots(
  batch: readonly number[],
  answer: readonly (HubReadSlot | null)[],
  found: IssueCopies,
  why: (n: number) => string | undefined,
): HeldOutcome<number[]> {
  const deferred: number[] = [];
  for (const [index, num] of batch.entries()) {
    const slot = answer[index] ?? null;
    if (slot === READ_OVERSIZED) found.oversized.push(num);
    else if (slot === READ_DEFERRED) deferred.push(num);
    else if (slot === null)
      found.unheld.set(num, why(num) ?? "the hub holds no copy of it");
    else if (slot.target !== `issue:${num}`)
      return failed(
        "malformed",
        `the hub answered ${slot.target} for issue #${num}`,
      );
    else found.held.set(num, slot);
  }
  return ok(deferred);
}

type PageReader = (
  batch: number[],
  continuing?: boolean,
) => Promise<HeldOutcome<void>>;

async function readDeferred(
  deferred: readonly number[],
  batchLength: number,
  page: PageReader,
): Promise<HeldOutcome<void>> {
  const size = Math.max(1, batchLength - deferred.length);
  const next: Promise<HeldOutcome<void>>[] = [];
  for (let at = 0; at < deferred.length; at += size)
    next.push(page(deferred.slice(at, at + size), true));
  return (
    (await Promise.all(next)).find((result) => !result.ok) ?? ok(undefined)
  );
}

type NoteNotServed = (
  code: "not-held" | "malformed",
  reason: string,
  onHome?: boolean,
) => void;

function noteMissingCopy(
  copies: IssueCopies,
  entry: { readonly key: string; readonly number: number },
  oversized: ReadonlySet<number>,
  onHome: boolean,
  note: NoteNotServed,
): void {
  if (oversized.has(entry.number)) {
    note(
      "not-held",
      `the hub's copy of issue #${entry.number} is too large for an answer`,
      onHome,
    );
    return;
  }
  const unheld = copies.unheld.get(entry.number);
  if (unheld !== undefined)
    note(
      "not-held",
      `the hub holds no copy of issue #${entry.number} inside its bound: ${unheld}`,
      onHome,
    );
}

async function readHubIssues(
  hub: HubReads,
  repository: string,
  numbers: readonly number[],
  nowMs: number,
  freshnessMs: number,
  bound?: TickBound,
): Promise<HeldOutcome<IssueCopies>> {
  const found: IssueCopies = {
    held: new Map(),
    oversized: [],
    unheld: new Map(),
  };
  if (numbers.length === 0) return ok(found);
  const notOlderThan = nowMs - freshnessMs;
  const why = (n: number) => hub.unheld?.(repository, `issue:${n}`);
  const continuations = pool(HUB_READ_TARGETS);

  async function page(
    batch: number[],
    continuing = false,
  ): Promise<HeldOutcome<void>> {
    const ask = () =>
      hub.read(
        batch.map((issue) => ({ kind: "issue", repository, issue })),
        notOlderThan,
        undefined,
        undefined,
        bound,
        ...(continuing ? [true] : []),
      );
    const answer = await (continuing ? continuations.run(ask) : ask());
    if (answer === null || answer.length !== batch.length)
      return failed("not-held", "the hub answered no read of the issues");
    const slots = classifySlots(batch, answer, found, why);
    if (!slots.ok) return slots;
    if (slots.value.length === 0) return ok(undefined);
    if (batch.length === 1)
      return failed("malformed", "the hub deferred a single issue");
    return await readDeferred(slots.value, batch.length, page);
  }

  const batches: Promise<HeldOutcome<void>>[] = [];
  for (let at = 0; at < numbers.length; at += HUB_READ_TARGETS)
    batches.push(page(numbers.slice(at, at + HUB_READ_TARGETS)));
  for (const result of await Promise.all(batches))
    if (!result.ok) return result;
  return ok(found);
}

function createdDesc(a: DispatchRawIssue, b: DispatchRawIssue): number {
  const ca =
    isRecord(a.value) && typeof a.value.createdAt === "string"
      ? parseMs(a.value.createdAt)
      : 0;
  const cb =
    isRecord(b.value) && typeof b.value.createdAt === "string"
      ? parseMs(b.value.createdAt)
      : 0;
  if (cb !== ca) return cb - ca;
  const na =
    isRecord(a.value) && typeof a.value.number === "number"
      ? a.value.number
      : 0;
  const nb =
    isRecord(b.value) && typeof b.value.number === "number"
      ? b.value.number
      : 0;
  return nb - na;
}

function childSubIssues(
  value: Record<string, unknown>,
  key: string,
): HeldOutcome<unknown[]> {
  const subIssues = isRecord(value.subIssues) ? value.subIssues : null;
  const info = isRecord(subIssues?.pageInfo) ? subIssues.pageInfo : null;
  if (!Array.isArray(subIssues?.nodes) || info?.hasNextPage !== false)
    return failed(
      info?.hasNextPage === true ? "not-held" : "malformed",
      info?.hasNextPage === true
        ? `the hub's copy of ${key} has truncated sub-issues`
        : `the hub's copy of ${key} has unreadable sub-issues`,
    );
  return ok(subIssues.nodes);
}

function childKeyOf(
  node: unknown,
  key: string,
  homeRepo: string,
): HeldOutcome<string | null> {
  if (!isRecord(node) || typeof node.state !== "string")
    return failed(
      "malformed",
      `the hub's copy of ${key} contains an unreadable sub-issue`,
    );
  if (node.state !== "OPEN") return ok(null);
  const num = node.number;
  const childRepo = isRecord(node.repository)
    ? node.repository.nameWithOwner
    : null;
  if (
    typeof num !== "number" ||
    !Number.isSafeInteger(num) ||
    num < 1 ||
    typeof childRepo !== "string" ||
    childRepo === ""
  )
    return failed(
      "malformed",
      `the hub's copy of ${key} contains a sub-issue without a valid number or repository`,
    );
  return ok(canonicalKey(childRepo, num, homeRepo));
}

function collectChildKeys(
  value: Record<string, unknown>,
  key: string,
  homeRepo: string,
): HeldOutcome<string[]> {
  const nodes = childSubIssues(value, key);
  if (!nodes.ok) return nodes;
  const childKeys: string[] = [];
  for (const node of nodes.value) {
    const childKey = childKeyOf(node, key, homeRepo);
    if (!childKey.ok) return childKey;
    if (childKey.value !== null) childKeys.push(childKey.value);
  }
  return ok(childKeys);
}

function openChildRows(
  childKeys: readonly string[],
  found: ReadonlyMap<string, DispatchRawIssue>,
): { readonly open: DispatchRawIssue[]; readonly missing: string[] } {
  const open: DispatchRawIssue[] = [];
  const missing: string[] = [];
  for (const childKey of childKeys) {
    const row = found.get(childKey);
    if (row === undefined || !isRecord(row.value)) {
      missing.push(childKey);
      continue;
    }
    if (row.value.state === "OPEN") open.push(row);
  }
  return { open, missing };
}

function mergeChildren(
  open: DispatchRawIssue[],
  directRows: readonly DispatchRawIssue[],
): DispatchRawIssue[] {
  const seen = new Set(open.map((row) => row.identifier));
  for (const row of directRows) if (!seen.has(row.identifier)) open.push(row);
  return open;
}

export interface WrapGitHubTrackerOptions {
  readonly direct: Tracker;
  readonly hub: HubReads;
  readonly issueRepo: string;
  readonly getRepository: () => Promise<HubHeld | null>;
  readonly nowMs?: number;
  readonly freshnessBoundMs?: number;
  readonly bound?: TickBound | undefined;
}

/**
 * Wrap a board-less GitHub Issues `Tracker` so observe-phase queue, issue,
 * child, probe and facet-store reads use the hub's copy, falling back to
 * `direct` on any gap or failure.
 */
export function wrapGitHubTracker(options: WrapGitHubTrackerOptions): {
  readonly tracker: Tracker;
  readonly notServed: () => HubNotServed[];
} {
  const { direct, hub, issueRepo, getRepository, bound } = options;
  const directSource = direct.dispatchSource;
  if (
    direct.adapter !== "github" ||
    directSource === undefined ||
    isBoardBacked(directSource)
  )
    return { tracker: direct, notServed: () => [] };

  const repoKey = issueRepo.toLowerCase();
  const now = () => options.nowMs ?? currentMs();
  const freshnessMs = options.freshnessBoundMs ?? DEFAULT_BACKGROUND_BOUND_MS;
  const recorded: HubNotServed[] = [];
  const seenNotes = new Set<string>();
  const noteNotServed: NoteNotServed = (
    code: "not-held" | "malformed",
    reason: string,
    onHome = true,
  ) => {
    // A cross-repo copy that does not serve the queue is a fallback like any
    // other, and a malformed one names a failed read of another repository:
    // record and log it so the receipt shows the hub failing coverage for
    // cross-repo blockers and parents rather than a clean tick.
    if (!onHome && code !== "malformed") return;
    const key = `${code}:${reason}`;
    if (seenNotes.has(key)) return;
    seenNotes.add(key);
    recorded.push({ part: "tracker", code, reason });
    const message =
      "the hub's copy did not serve the GitHub Issues queue, so it is read on GitHub";
    if (code === "malformed")
      log.warn(message, { repository: issueRepo, reason });
    else log.info(message, { repository: issueRepo, reason });
  };

  let repoStatePromise:
    | Promise<HeldOutcome<ParsedRepoQueue> | null>
    | undefined;
  const repoState = () => {
    repoStatePromise ??= getRepository().then((held) => {
      const checked = validateRepoQueue(
        held,
        issueRepo,
        now(),
        freshnessMs,
        hub,
      );
      if (checked !== null && !checked.ok)
        noteNotServed(checked.failure.code, checked.failure.reason);
      return checked;
    });
    return repoStatePromise;
  };

  const prefetched = new Map<string, DispatchRawIssue>();
  const remember = (row: DispatchRawIssue) => {
    prefetched.set(row.identifier.toLowerCase(), row);
  };

  async function hubIssuesByKey(
    keys: readonly string[],
  ): Promise<{ found: Map<string, DispatchRawIssue>; missing: string[] }> {
    const found = new Map<string, DispatchRawIssue>();
    const missing: string[] = [];
    const byRepo = new Map<
      string,
      Array<{ key: string; number: number; repository: string }>
    >();
    for (const key of keys) {
      const parsed = parseIssueKey(key, issueRepo);
      if (parsed === null) {
        missing.push(key);
        continue;
      }
      const canon = canonicalKey(parsed.repository, parsed.number, issueRepo);
      const cached = prefetched.get(canon.toLowerCase());
      if (cached !== undefined) {
        found.set(key, cached);
        continue;
      }
      const lower = parsed.repository.toLowerCase();
      let list = byRepo.get(lower);
      if (list === undefined) {
        list = [];
        byRepo.set(lower, list);
      }
      list.push({ key, number: parsed.number, repository: parsed.repository });
    }
    const at = now();
    await Promise.all(
      [...byRepo.entries()].map(async ([lowerRepo, entries]) => {
        const nums = [...new Set(entries.map((e) => e.number))];
        const copies = await readHubIssues(
          hub,
          lowerRepo,
          nums,
          at,
          freshnessMs,
          bound,
        );
        const onHome = lowerRepo === repoKey;
        if (!copies.ok) {
          noteNotServed(copies.failure.code, copies.failure.reason, onHome);
          for (const entry of entries) missing.push(entry.key);
          return;
        }
        const oversizedSet = new Set(copies.value.oversized);
        for (const entry of entries) {
          const held = copies.value.held.get(entry.number);
          if (held === undefined) {
            noteMissingCopy(
              copies.value,
              entry,
              oversizedSet,
              onHome,
              noteNotServed,
            );
            missing.push(entry.key);
            continue;
          }
          const validated = validateHubIssue(
            held,
            entry.repository,
            entry.number,
            issueRepo,
            at,
            freshnessMs,
            { requireOpen: false },
          );
          if (!validated.ok) {
            noteNotServed(
              validated.failure.code,
              validated.failure.reason,
              onHome,
            );
            missing.push(entry.key);
            continue;
          }
          remember(validated.value);
          found.set(entry.key, validated.value);
        }
      }),
    );
    return { found, missing };
  }

  const wrappedSource: DispatchSource = {
    ...directSource,
    ...(directSource.shape === undefined
      ? {}
      : {
          get shape() {
            return directSource.shape ?? "";
          },
        }),
    ...(directSource.requirements === undefined
      ? {}
      : {
          get requirements() {
            return directSource.requirements ?? [];
          },
        }),
    async queue(identity, opts) {
      if (isBoardBacked(directSource) || wantsClosedQueue(directSource))
        return directSource.queue(identity, opts);
      const state = await repoState();
      if (state === null) return directSource.queue(identity, opts);
      if (!state.ok) {
        noteNotServed(state.failure.code, state.failure.reason);
        return directSource.queue(identity, opts);
      }
      const numbers = state.value.assignedLogins[identity.toLowerCase()] ?? [];
      if (numbers.length === 0) return [];
      const at = now();
      const copies = await readHubIssues(
        hub,
        repoKey,
        numbers,
        at,
        freshnessMs,
        bound,
      );
      if (!copies.ok) {
        noteNotServed(copies.failure.code, copies.failure.reason);
        return directSource.queue(identity, opts);
      }
      const large = copies.value.oversized.toSorted((a, b) => a - b)[0];
      if (large !== undefined) {
        noteNotServed(
          "not-held",
          `the hub's copy of issue #${large} is too large for an answer`,
        );
        return directSource.queue(identity, opts);
      }
      const [firstUnheld] = [...copies.value.unheld].sort(([a], [b]) => a - b);
      if (firstUnheld !== undefined) {
        noteNotServed(
          "not-held",
          `the hub holds no copy of issue #${firstUnheld[0]} inside its bound: ${firstUnheld[1]}`,
        );
        return directSource.queue(identity, opts);
      }
      const rows: DispatchRawIssue[] = [];
      for (const num of numbers) {
        const held = copies.value.held.get(num);
        if (held === undefined) {
          noteNotServed(
            "not-held",
            `the hub holds no copy of issue #${num} inside its bound`,
          );
          return directSource.queue(identity, opts);
        }
        const validated = validateHubIssue(
          held,
          issueRepo,
          num,
          issueRepo,
          at,
          freshnessMs,
          { requireOpen: true, requireLogin: identity },
        );
        if (!validated.ok) {
          noteNotServed(validated.failure.code, validated.failure.reason);
          return directSource.queue(identity, opts);
        }
        remember(validated.value);
        rows.push(validated.value);
      }
      return rows.sort(createdDesc);
    },
    async issue(key, opts) {
      if (isBoardBacked(directSource)) return directSource.issue(key, opts);
      const state = await repoState();
      if (state === null || !state.ok) return directSource.issue(key, opts);
      const { found } = await hubIssuesByKey([key]);
      const hit = found.get(key);
      return hit !== undefined ? hit : directSource.issue(key, opts);
    },
    async issues(keys, opts) {
      if (isBoardBacked(directSource) || directSource.issues === undefined) {
        if (directSource.issues !== undefined)
          return directSource.issues(keys, opts);
        const out = new Map<string, DispatchRawIssue>();
        for (const key of keys) {
          const one = await wrappedSource.issue(key, opts);
          if (one !== null) out.set(key, one);
        }
        return out;
      }
      const state = await repoState();
      if (state === null || !state.ok) return directSource.issues(keys, opts);
      const { found, missing } = await hubIssuesByKey(keys);
      if (missing.length === 0) return found;
      const directFound = await directSource.issues(missing, opts);
      for (const [k, v] of directFound) found.set(k, v);
      return found;
    },
    async children(key, opts) {
      if (isBoardBacked(directSource)) return directSource.children(key, opts);
      const state = await repoState();
      if (state === null || !state.ok) return directSource.children(key, opts);
      const { found } = await hubIssuesByKey([key]);
      const parent = found.get(key);
      if (parent === undefined || !isRecord(parent.value))
        return directSource.children(key, opts);
      const childKeys = collectChildKeys(parent.value, key, issueRepo);
      if (!childKeys.ok) {
        noteNotServed(childKeys.failure.code, childKeys.failure.reason);
        return directSource.children(key, opts);
      }
      if (childKeys.value.length === 0) return [];
      const resolved = await hubIssuesByKey(childKeys.value);
      const children = openChildRows(childKeys.value, resolved.found);
      // A child the hub did not serve is read directly, as `issues()` does for
      // the keys it could not serve: the copies it did serve are kept.
      if (children.missing.length === 0) return children.open;
      return mergeChildren(
        children.open,
        await directSource.children(key, opts),
      );
    },
  };

  const directChangedSince = direct.changedSince;
  const wrapped: Tracker = {
    ...direct,
    dispatchSource: wrappedSource,
    ...(directChangedSince === undefined
      ? {}
      : {
          async changedSince(query, signal) {
            if (
              !isBoardBacked(directSource) &&
              !wantsClosedQueue(directSource)
            ) {
              const state = await repoState();
              if (state?.ok) return { complete: false, keys: [], latest: null };
            }
            return directChangedSince(query, signal);
          },
        }),
    async facetStores(opts) {
      if (opts?.discovery === false && !isBoardBacked(directSource)) {
        const state = await repoState();
        if (state?.ok) {
          if (state.value.stores !== null)
            directSource.seedFacetStores?.(state.value.stores);
          else if (state.value.storesFailure !== undefined)
            noteNotServed(
              state.value.storesFailure.code,
              state.value.storesFailure.reason,
            );
        }
      }
      return direct.facetStores(opts);
    },
  };
  unwrapped.set(wrapped, direct);
  return {
    tracker: wrapped,
    notServed: () => [...recorded],
  };
}
