/**
 * The quota registry and the sleep/stop decision built on it.
 *
 * `drive.ts` asks these questions on a failed pass — "was that a quota wall?"
 * and "may I sleep through it?" — and this module answers them, so the driver
 * holds no vendor knowledge and no policy arithmetic.
 *
 * THE DECISION IS ASYMMETRIC ON PURPOSE. Sleeping when we should have stopped
 * strands an unattended drive (and its locks, and its worktree) for days;
 * stopping when we could have slept costs a re-arm. So every uncertainty
 * resolves toward stopping: an unclassified window, an unresolved reset, a
 * reset further out than the bound, an adapter that threw. A reset already
 * in the past is the one exception, and deliberately not this asymmetry's
 * uncertainty case at all: the window is open RIGHT NOW, which is certain,
 * not ambiguous — see `planFor()`'s own `Math.max(rawMs, 0)`.
 */

import { claudeAdapter } from "./claude.ts";
import { codexAdapter } from "./codex.ts";
import type {
  DetectOpts,
  PreparedSpawn,
  QuotaAdapter,
  QuotaBlock,
  TranscriptSnapshot,
} from "./types.ts";
import { harnesses } from "../../../../../../../plugin/shared/agent-harness/index.ts";
import { isoOf } from "../../../../../../../plugin/shared/time.ts";
import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import { SESSION_VARIABLE } from "../../../../../../../plugin/shared/launched-session.ts";

export type {
  DetectOpts,
  PreparedSpawn,
  QuotaBlock,
} from "./types.ts";

/**
 * Every adapter runs on every detection, rather than the driver naming one.
 * The pass command is arbitrary argv — `claude -p …`, `codex exec …`, a
 * wrapper script, a shell function — so inferring the vendor from it is a
 * guess, and a wrong guess reads as "no quota wall" and re-arms straight into
 * the wall again. Probing all of them costs an mtime-filtered directory scan
 * on a path that is already handling a failure, and an absent vendor's state
 * dir simply yields nothing.
 */
/**
 * The wall readers, by the key a harness names in its `wallReader`. The
 * adapters run in the order the harness registry lists their harnesses, and
 * a harness that names no reader (or one not here) contributes none.
 */
const READERS: Map<string, QuotaAdapter> = new Map(
  [claudeAdapter, codexAdapter].map((adapter) => [adapter.vendor, adapter]),
);

/**
 * The adapters of every registered harness's wall reader, with the key each
 * is registered under. With `only`, just the reader registered under that key.
 */
function adapters(only?: string): QuotaAdapter[] {
  const found: QuotaAdapter[] = [];
  for (const harness of harnesses()) {
    const key = harness.wallReader;
    if (key === null || (only !== undefined && key !== only)) continue;
    const adapter = READERS.get(key);
    if (adapter !== undefined && !found.includes(adapter)) found.push(adapter);
  }
  return found;
}

/**
 * The longest a drive may sleep waiting for a window to reopen.
 *
 * Six hours is the five-hour window plus an hour of slack, and it is the
 * SECOND guard rather than the first: the window classification already
 * rejects anything weekly. This bounds the case where an adapter said `short`
 * but the resolved instant disagrees — a mis-parsed clock, a stale record, a
 * vendor that widened its window — which is exactly where a wrong answer would
 * otherwise become a long silent sleep.
 */
const MAX_SLEEP_MS_DEFAULT = 6 * 60 * 60 * 1000;

export function maxSleepMs(): number {
  const raw = process.env.DRIVE_PR_QUOTA_MAX_SLEEP_SEC;
  if (raw === undefined || !/^[0-9]+$/.test(raw)) return MAX_SLEEP_MS_DEFAULT;
  const n = Number.parseInt(raw, 10) * 1000;
  // `drive.ts` forwards a block's resolved `ms` (bounded above by exactly
  // this cap) to `sleep()`, which hands it to `setTimeout` — a 32-bit signed
  // MILLISECOND delay. An override above that limit would let a legitimately
  // far-future reset pass this cap uncapped, and the timer then overflows and
  // fires IMMEDIATELY instead of after the real wait, waking the drive mid-
  // wall instead of once it has actually reopened. Fall back to the default
  // rather than honour a cap this runtime cannot represent as a delay.
  if (!Number.isFinite(n) || n > 2_147_483_647) return MAX_SLEEP_MS_DEFAULT;
  return n > 0 ? n : 0;
}

/**
 * Which of two EQUALLY-recent blocks to keep. The adapters normalize evidence
 * to whole-second precision, so a genuine tie across vendors is reachable —
 * e.g. a Claude short-window wall and a Codex weekly wall observed in the same
 * second — and array order in `adapters()` is not a signal about which one
 * actually still blocks the account. Resolved by asking `planFor` itself:
 * whichever block it would refuse to sleep through wins, and between two
 * sleepable blocks the longer wait wins.
 */
function moreRestrictive(
  a: QuotaBlock,
  b: QuotaBlock,
  now: Temporal.Instant,
): QuotaBlock {
  const planA = planFor(a, now);
  const planB = planFor(b, now);
  if (planA.action !== planB.action) return planA.action === "stop" ? a : b;
  if (planA.action === "sleep" && planB.action === "sleep") {
    return planA.ms >= planB.ms ? a : b;
  }
  return a;
}

/**
 * Newest wall across every vendor, or `null` if none of them saw one.
 *
 * `truncatedByVendor` — normally `snapshotQuotaSessions()`'s own result —
 * overrides `opts.preexistingSessionsTruncated` PER ADAPTER, so each one
 * judges its own snapshot's reliability rather than every adapter sharing
 * whichever vendor happened to truncate. Omit it (as every direct
 * `adapter.detect(opts)` unit test below the driver does) to fall back to
 * the flat `opts` field for every adapter, unchanged.
 */
export function detectQuotaBlock(
  opts: DetectOpts,
  truncatedByVendor?: ReadonlyMap<string, boolean>,
  only?: string,
): QuotaBlock | null {
  let best: QuotaBlock | null = null;
  for (const adapter of adapters(only)) {
    const truncated =
      truncatedByVendor?.get(adapter.vendor) ??
      opts.preexistingSessionsTruncated;
    const vendorOpts: DetectOpts =
      truncated === undefined
        ? opts
        : { ...opts, preexistingSessionsTruncated: truncated };
    let found: QuotaBlock | null;
    try {
      found = adapter.detect(vendorOpts);
    } catch {
      // The contract says adapters do not throw; this is the belt to that
      // brace. A broken adapter must not convert a diagnosable pass failure
      // into an unhandled rejection inside the driver's error path.
      continue;
    }
    if (found === null) continue;
    if (best === null) {
      best = found;
      continue;
    }
    const foundAt = found.observedAt.epochMilliseconds;
    const bestAt = best.observedAt.epochMilliseconds;
    if (foundAt > bestAt) {
      best = found;
    } else if (foundAt === bestAt) {
      best = moreRestrictive(found, best, opts.now);
    }
  }
  return best;
}

/** `snapshotQuotaSessions()`'s result: see that function's own doc comment. */
export interface QuotaSnapshot {
  files: ReadonlySet<string>;
  transcripts: ReadonlyMap<string, TranscriptSnapshot>;
  /**
   * Per vendor (keyed by `QuotaAdapter.vendor`): true when THAT vendor's own
   * walk was cut short by a circuit breaker before it finished enumerating
   * its state tree, or its adapter threw before returning a scan at all — a
   * thrown scan contributed nothing verifiable, which is the unreliable case
   * this flag exists to signal, not a complete empty one. `detectQuotaBlock`
   * reads each adapter's own entry rather than a blanket OR: an aggregate
   * flag let one vendor's truncated walk degrade a DIFFERENT, fully-completed
   * vendor's detection too.
   */
  truncatedByVendor: ReadonlyMap<string, boolean>;
}

/**
 * Every session file that exists right now, across every vendor — the
 * "before" half of the before/after pair that binds evidence to the pass this
 * driver spawned rather than to any session that happens to share its
 * worktree. Call it before the final dispatch checkpoint and hand `files` to
 * `detectQuotaBlock` as `preexistingSessions`, and `truncatedByVendor` as
 * that same call's second argument. Pass `transcripts` as
 * `preexistingTranscripts` to identify new appends to a resumed session.
 *
 * The walk is synchronous and can block for seconds, so it must not sit
 * between that checkpoint and the spawn: a directive or takeover landing
 * during it would go unseen. `resampleQuotaSession()` then refreshes the
 * pass's own append positions right before the spawn. The window between this
 * call and the spawn is the residual: a session created inside it is neither
 * in the snapshot nor this pass. Keep it to the checkpoint and the charge.
 *
 * `files` is one union across vendors rather than a map keyed by vendor: the
 * adapters scan disjoint state trees, so a path can only have come from one
 * of them.
 * `truncatedByVendor`, by contrast, IS kept per-vendor — see its own doc
 * comment on `QuotaSnapshot` for why a blanket OR is wrong here: a caller
 * degrading every vendor's detection because ONE of them truncated discards
 * a fully-reliable snapshot from the other for no reason the other vendor's
 * own walk gives it.
 *
 * Never throws — an adapter whose vendor is not installed contributes
 * nothing, and this runs on the path to spawning a pass, where a stack from
 * the quota module would abort a round that had nothing wrong with it.
 */
export function snapshotQuotaSessions(): QuotaSnapshot {
  const files = new Set<string>();
  const transcripts = new Map<string, TranscriptSnapshot>();
  const truncatedByVendor = new Map<string, boolean>();
  for (const adapter of adapters()) {
    try {
      const scan = adapter.snapshotSessions();
      for (const path of scan.files) files.add(path);
      for (const [path, transcript] of scan.transcripts ?? [])
        transcripts.set(path, transcript);
      truncatedByVendor.set(adapter.vendor, scan.truncated);
    } catch {
      // Same belt-and-braces as `detectQuotaBlock`'s own catch: a broken
      // adapter degrades correlation for its own vendor, and must not stop
      // the pass from being spawned at all. But a thrown scan contributed
      // NOTHING verifiable — that is the unreliable case this map exists to
      // signal, not a clean empty one, so this vendor's candidates must
      // degrade exactly as they would after a cut-short walk rather than
      // being trusted as "nothing here".
      truncatedByVendor.set(adapter.vendor, true);
    }
  }
  return { files, transcripts, truncatedByVendor };
}

/**
 * `snapshot` with the append positions of the session `prepared` names
 * sampled again. Call it immediately before the spawn, after the final
 * dispatch checkpoint: records appended to a resumed session while the
 * checkpoint ran then stay outside the pass's evidence. It walks no tree.
 */
export function resampleQuotaSession(
  snapshot: QuotaSnapshot,
  prepared: PreparedSpawn | null,
): QuotaSnapshot {
  const sessionId = prepared?.correlation.sessionId ?? null;
  if (sessionId === null) return snapshot;
  const adapter = adapters().find(
    ({ vendor }) => vendor === prepared?.correlation.vendor,
  );
  if (adapter?.resampleSession === undefined) return snapshot;
  return {
    ...snapshot,
    transcripts: adapter.resampleSession(snapshot.transcripts, sessionId),
  };
}

/**
 * A pass's own session names it for a worker it starts: the id minted for this
 * pass replaces whatever the driver's environment carried.
 */
function withPassSession(prepared: PreparedSpawn): PreparedSpawn {
  const sessionId = prepared.correlation.sessionId ?? "";
  const env = { ...prepared.env };
  delete env[SESSION_VARIABLE];
  if (sessionId !== "") env[SESSION_VARIABLE] = sessionId;
  return { ...prepared, env };
}

/**
 * Let the adapters amend an about-to-be-spawned pass so its evidence can be
 * identified exactly, and report what identity it now carries.
 *
 * FIRST claim wins and the rest are not consulted: one pass command is one
 * vendor's CLI, so a second adapter recognising the same argv would mean one
 * of them is wrong, and letting both amend it would produce a command neither
 * one described.
 *
 * Returns `null` when no adapter recognises the command — the ordinary case
 * for a wrapper script, and not a failure. The caller spawns what it already
 * had and detection falls back to `preexistingSessions`.
 *
 * Set `DRIVE_PR_QUOTA_NO_SPAWN_PREP=1` to turn this off wholesale. The escape
 * hatch exists because amending is the one thing here that can break a pass
 * that would otherwise have run: an older CLI that does not know the flag an
 * adapter injects fails instantly with a usage error. Leaving an operator no
 * way to opt out of that would make a detection improvement able to stop a
 * drive outright.
 */
export function prepareQuotaSpawn(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): PreparedSpawn | null {
  if (process.env.DRIVE_PR_QUOTA_NO_SPAWN_PREP === "1") return null;
  for (const adapter of adapters()) {
    if (adapter.prepareSpawn === undefined) continue;
    let prepared: PreparedSpawn | null;
    try {
      prepared = adapter.prepareSpawn(argv, env);
    } catch (error) {
      swallow(
        error,
        "quota pass-session preparation failed; spawning without attribution",
      );
      continue;
    }
    if (prepared !== null) return withPassSession(prepared);
  }
  return null;
}

/** State the attribution a pass launch received, including any argv rewrite. */
export function reportPreparedQuotaSpawn(
  agent: readonly string[],
  prepared: PreparedSpawn | null,
): void {
  if (prepared === null) return;
  const amended = prepared.argv.length !== agent.length;
  console.error(
    amended
      ? `pass argv amended for quota attribution: --session-id ${prepared.correlation.sessionId} (DRIVE_PR_QUOTA_NO_SPAWN_PREP=1 disables)`
      : `pass correlated for quota attribution without amending argv: ${prepared.correlation.vendor} session ${prepared.correlation.sessionId ?? "(no exact id — a deliberately resumed/continued session)"} (DRIVE_PR_QUOTA_NO_SPAWN_PREP=1 disables)`,
  );
}

export type QuotaPlan =
  | { action: "sleep"; until: Temporal.Instant; ms: number; block: QuotaBlock }
  | { action: "stop"; why: string; block: QuotaBlock };

/** Why a provider's refusal that is not a rate limit is not slept through. */
const REFUSAL_STOPS: Readonly<Record<string, string>> = {
  "too-costly":
    "the provider refused the account as too costly (its credit is spent), which waiting does not clear",
  unauthorized:
    "the account's sign-in or credential was refused, which waiting does not clear",
};

/**
 * Turn a block into the driver's move. `now` is injected rather than read so
 * the tests pin the arithmetic instead of racing it.
 */
export function planFor(block: QuotaBlock, now: Temporal.Instant): QuotaPlan {
  const stops = Object.hasOwn(REFUSAL_STOPS, block.window)
    ? REFUSAL_STOPS[block.window]
    : undefined;
  if (stops !== undefined) return { action: "stop", why: stops, block };
  if (block.window !== "short" && block.window !== "rate-limited") {
    return {
      action: "stop",
      why:
        block.window === "weekly"
          ? "a weekly window does not reopen within any sleep an unattended drive should take"
          : "the window could not be classified, and an unclassified window is treated as weekly",
      block,
    };
  }
  if (block.resetAt === null) {
    return {
      action: "stop",
      why: "the reset time could not be resolved, so there is nothing to sleep until",
      block,
    };
  }
  const rawMs = block.resetAt.epochMilliseconds - now.epochMilliseconds;
  // A reset that has already passed — the window reopened between the pass
  // dying and this check, OR `nextWallClock()`'s own minute-granularity "at or
  // after" comparison resolved to the CURRENT minute, whose second-0 instant
  // can sit a few seconds behind `now` — is treated as `sleep(0)`, not `stop`:
  // the window is open RIGHT NOW, and there is nothing to wait for. Requiring
  // an operator to re-arm the drive by hand for a wall that has already cleared
  // defeats the whole point of sleeping through a short window unattended.
  const ms = Math.max(rawMs, 0);
  const cap = maxSleepMs();
  if (ms > cap) {
    return {
      action: "stop",
      why: `the reset is ${Math.round(ms / 60000)} minutes out, beyond the ${Math.round(cap / 60000)}-minute sleep bound`,
      block,
    };
  }
  return { action: "sleep", until: block.resetAt, ms, block };
}

/** One-line, log-shaped rendering of a block — the same text in every surface. */
export function describe(block: QuotaBlock): string {
  const reset = block.resetAt === null ? "unresolved" : isoOf(block.resetAt);
  // A refused sign-in or credential has no reset: it lifts when the
  // account is signed in again, or its credential replaced.
  if (block.window === "unauthorized")
    return `${block.vendor} account refusal, unauthorized: ${block.evidence}`;
  if (
    block.window === "rate-limited" ||
    Object.hasOwn(REFUSAL_STOPS, block.window)
  )
    return `${block.vendor} provider refusal, ${block.window} (resets ${reset}): ${block.evidence}`;
  return `${block.vendor} ${block.window}-window quota wall (resets ${reset}): ${block.evidence}`;
}
