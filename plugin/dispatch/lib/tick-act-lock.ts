/**
 * The tick's act lock (`tick.lock`) and the observe locks its act phase
 * keeps: the wait for the act lock, the act lock given up around each
 * launch's slow runtime call (`act-yield.ts`), the observe locks of the
 * repositories still waiting for their turn lent meanwhile, and each
 * repository's observe locks given up once its own launches and close are
 * done, rather than once every repository's are.
 */
import { Defect } from "../../shared/outcome.ts";
import { currentMs } from "../../shared/time.ts";
import {
  type Lock,
  stateRoot,
  takeObserveLock,
  takeRepositoryLock,
  takeTickLock,
  type TickReceipt,
} from "../receipts.ts";
import { actedSince, markActed } from "./act-marks.ts";
import {
  type ActYield,
  actYield,
  type Lent,
  refreshApply,
} from "./act-yield.ts";
import type { PendingRepository } from "./apply-order.ts";
import { deadlineOf, type TickContext, tickBound } from "./tick-context.ts";
import { REPOSITORY_LOCK_PREFIX } from "./tick-locks.ts";

/** An observation whose repository opened, as far as this module reads it. */
type Opened = { opened: { repo: { slug: string } } };

/** A lock this tick holds. */
type Held = Exclude<Lock, { heldBy: string }>;

/** How often the act phase looks at the act lock again while it waits. */
const ACT_LOCK_POLL_MS = 250;

/** How long a tick with no deadline waits to take the act lock back after a slow call. */
const RETAKE_WITHOUT_DEADLINE_MS = 30 * 60_000;

/** The act lock, waited for within `waitMs`; who holds it when the wait ran out. */
export async function waitForActLock(
  waitMs: number,
  context: TickContext,
): Promise<Lock> {
  const deadline = currentMs() + waitMs;
  for (;;) {
    const lock = takeTickLock();
    if (!("heldBy" in lock) || currentMs() >= deadline) return lock;
    // Another tick acts meanwhile, one of an earlier version perhaps, which takes no observe lock.
    context.actWaited = true;
    await Bun.sleep(ACT_LOCK_POLL_MS);
  }
}

/** The act phase's locks: the act lock as the tick gives it up and takes it back, and the observe locks by repository. */
export interface ActLocks {
  yielder: ActYield;
  /** Give the act lock to the apply state, once the tick built one, and count the slots other ticks reserved. */
  attach(context: TickContext): Promise<void>;
  /** Each repository's launches given up when another tick took it, and its observe locks once its close is done. */
  scope(context: TickContext, acted: readonly string[]): void;
  /** Run the tick's launches (`run`) scoped so, lending observe locks while each slow call runs; a defect once the act lock is lost. */
  launch(
    context: TickContext,
    acted: readonly string[],
    run: () => Promise<void>,
  ): Promise<void>;
}

/**
 * Bind the act lock the tick took (`act`) to its act phase. `locks` holds
 * the observe locks by checkout path and the forge repositories' locks under
 * `REPOSITORY_LOCK_PREFIX`.
 */
export function actLocks(input: {
  act: Held;
  context: TickContext;
  runId: string;
  receipt: TickReceipt;
  locks: Map<string, Held>;
  /** Each checkout's observation, by path: an opened one names its forge repository. */
  observed: ReadonlyMap<string, object>;
  /** The state directory the locks and reservations live in. */
  root?: string;
}): ActLocks {
  const { context, locks, receipt } = input;
  const slugOf = new Map<string, string>();
  for (const [path, o] of input.observed)
    if ("opened" in o) slugOf.set(path, (o as Opened).opened.repo.slug);
  const root = input.root ?? stateRoot();
  /** Checkout paths whose launches and close are still to come. */
  const waiting = new Set<string>();
  const left = new Set<string>();
  /** Checkout paths with a launch group or close in progress, suspended for its turn perhaps: never lent. */
  const running = new Set<string>();
  const pathsOf = (slug: string) =>
    [...waiting].filter((path) => slugOf.get(path) === slug);
  const giveUp = (key: string) => {
    locks.get(key)?.release();
    locks.delete(key);
  };
  const lend = (caller: string): Lent[] => {
    const slugs = new Set(
      [...waiting]
        .map((path) => slugOf.get(path))
        .filter((s): s is string => s !== undefined && s !== caller),
    );
    return [...slugs]
      .filter(
        (slug) =>
          !left.has(slug) && !pathsOf(slug).some((path) => running.has(path)),
      )
      .map((slug) => {
        const paths = pathsOf(slug).filter((path) => locks.has(path));
        const repository = `${REPOSITORY_LOCK_PREFIX}${slug}`;
        const keys = locks.has(repository) ? [...paths, repository] : paths;
        for (const key of keys) giveUp(key);
        return {
          slug,
          actedOn: () => actedSince(root, slug, input.runId),
          retake: () => {
            for (const key of keys) {
              const lock = key.startsWith(REPOSITORY_LOCK_PREFIX)
                ? takeRepositoryLock(slug, root)
                : takeObserveLock(key, root);
              if ("heldBy" in lock) {
                for (const taken of keys) giveUp(taken);
                return lock.heldBy;
              }
              locks.set(key, lock);
            }
            return null;
          },
        };
      });
  };
  const leave = (slug: string, why: string) => {
    left.add(slug);
    for (const report of receipt.repos)
      if (report.slug === slug) report.left ??= why;
  };
  const yielder = actYield({
    held: input.act,
    take: () => takeTickLock(root),
    run: input.runId,
    root,
    deadlineMs:
      deadlineOf(context.options.machine, context.startedMs) ??
      currentMs() + RETAKE_WITHOUT_DEADLINE_MS,
    aborted: () => tickBound(context)?.signal.aborted === true,
    lending: { lend, leave },
  });
  const done = (path: string) => {
    if (!waiting.delete(path)) return;
    giveUp(path);
    const slug = slugOf.get(path);
    if (slug !== undefined && pathsOf(slug).length === 0)
      giveUp(`${REPOSITORY_LOCK_PREFIX}${slug}`);
  };
  const scope: ActLocks["scope"] = (ctx, acted) => {
    const skip = (p: PendingRepository) =>
      yielder.lost() !== null ||
      (p.repo !== undefined && left.has(slugOf.get(p.repo) ?? ""));
    for (const p of ctx.pending) if (p.repo !== undefined) waiting.add(p.repo);
    // A repository with nothing left to launch gives its locks up now.
    for (const path of acted) if (!waiting.has(path)) giveUp(path);
    ctx.pending = ctx.pending.map((p) =>
      scoped(p, () => skip(p), done, running),
    );
  };
  return {
    yielder,
    scope,
    launch: async (ctx, acted, run) => {
      scope(ctx, acted);
      yielder.lend(true);
      try {
        await run();
      } finally {
        yielder.lend(false);
      }
      yielder.check();
    },
    attach: async (ctx) => {
      if (ctx.apply === null) return;
      ctx.apply.actYield = yielder;
      // Under the act lock, so a tick that lent one of these sees this one acted on it.
      for (const slug of new Set(slugOf.values())) {
        const marked = markActed(root, slug, input.runId);
        // Acting unmarked would let a tick that lent the repository act on it from stale observations.
        if (!marked.ok) throw new Defect(marked.failure.reason);
      }
      // Slots another tick reserved for a workspace still opening count from the start.
      await refreshApply(ctx.apply, input.runId, root);
    },
  };
}

/** A repository's launches and close, skipped once `skip` says so, marked `running` while one is in progress, and `done` once its close is. */
function scoped(
  p: PendingRepository,
  skip: () => boolean,
  done: (path: string) => void,
  running: Set<string>,
): PendingRepository {
  const during = async (step: () => Promise<void> | undefined) => {
    if (skip()) return;
    if (p.repo !== undefined) running.add(p.repo);
    try {
      await step();
    } finally {
      if (p.repo !== undefined) running.delete(p.repo);
    }
  };
  return {
    ...p,
    ...(p.applyRearmRequests === undefined
      ? {}
      : {
          applyRearmRequests: () => during(() => p.applyRearmRequests?.()),
        }),
    apply: (group) => during(() => p.apply(group)),
    finish: () => during(() => p.finish()),
    done: () => {
      if (p.repo !== undefined) done(p.repo);
    },
  };
}
