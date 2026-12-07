/** Launch groups take turns leading the whole tick, so neither can be held behind another group's backlog across repositories. */
export type LaunchGroup = "drives" | "background";

export interface PendingRepository {
  /** The repository's checkout path, which the host's start order names it by. */
  repo?: string;
  applyRearmRequests?(): Promise<void>;
  apply(group: LaunchGroup): Promise<void>;
  finish(): Promise<void>;
  /** Called once its close is done: the tick gives up the repository's observe locks (`tick-act-lock.ts`). */
  done?(): void;
}

/** Let each background stage lead after all repositories have led both launch groups. */
export function backgroundOrder<T>(
  items: T[],
  tick: number,
  repos: number,
): T[] {
  if (items.length < 2) return items;
  const start = Math.floor(tick / (2 * Math.max(1, repos))) % items.length;
  return [...items.slice(start), ...items.slice(0, start)];
}

/** One start in the host's order: the repository's checkout path and the pickup's target. */
export interface HostStart {
  repo: string;
  target: string;
}

/** A repository's pickups' turns in the host's order. */
export interface HostTurn {
  /** Where the host's order places a repository's start; `undefined` when it names none. */
  place(repo: string, target: string): number | undefined;
  /** Waits, before a pickup's launch, until every earlier start in the host's order that another repository owns has launched or been passed over. */
  wait(repo: string, target: string): Promise<void>;
}

/** Under the host's `priorities.enforce`: the host-wide start order, and where the pickup launches find their turn. */
export interface HostTurns {
  /** The host's start order, given the repositories in this tick's turn order. */
  order(repos: readonly string[]): readonly HostStart[];
  bind(turn: HostTurn | undefined): void;
}

/**
 * Turn the repository order after both groups have led. A repository's
 * notifications and close follow its own launches of the last group, so it
 * is done, and its observe locks given up, without waiting for the
 * repositories after it. With `host`, the background group's pickups start
 * in the host's order rather than repository by repository.
 */
export async function applyInTurns(
  repositories: PendingRepository[],
  tick: number,
  host?: HostTurns,
): Promise<void> {
  const groups: LaunchGroup[] =
    tick % 2 === 0 ? ["drives", "background"] : ["background", "drives"];
  const start = Math.floor(tick / 2) % Math.max(1, repositories.length);
  const ordered = [
    ...repositories.slice(start),
    ...repositories.slice(0, start),
  ];
  for (const [index, group] of groups.entries()) {
    const close = async (repository: PendingRepository) => {
      if (index < groups.length - 1) return;
      await repository.finish();
      repository.done?.();
    };
    if (group === "drives")
      for (const repository of ordered) await repository.applyRearmRequests?.();
    if (group === "background" && host !== undefined && ordered.length > 1)
      await inHostOrder(ordered, host, close);
    else
      for (const repository of ordered) {
        await repository.apply(group);
        await close(repository);
      }
  }
}

/**
 * Each repository's background group, one at a time: a repository runs until
 * a pickup's launch is not yet its turn, then hands over, and takes it back
 * once every earlier start in the host's order has been settled. A start is
 * settled when its repository asks for a later one or finishes, so a pickup
 * that cannot start passes its turn on.
 */
async function inHostOrder(
  ordered: readonly PendingRepository[],
  host: HostTurns,
  close: (repository: PendingRepository) => Promise<void>,
): Promise<void> {
  const repos = ordered.map((r, i) => r.repo ?? `#${i}`);
  const turns = cooperativeTurns(host.order(repos));
  host.bind(turns.turn);
  try {
    await turns.run(
      ordered.map((r, i) => ({
        repo: repos[i] as string,
        run: () => r.apply("background").then(() => close(r)),
      })),
    );
  } finally {
    host.bind(undefined);
  }
}

interface Waiting {
  index: number;
  go: () => void;
}

/** The turn-taking itself: only one task runs at a time, and a task yields only at a launch that is not yet its turn. */
export function cooperativeTurns(order: readonly HostStart[]): {
  turn: HostTurn;
  run(tasks: Array<{ repo: string; run: () => Promise<void> }>): Promise<void>;
} {
  const at = new Map<string, number>();
  order.forEach((s, i) => {
    const key = `${s.repo}\n${s.target}`;
    if (!at.has(key)) at.set(key, i);
  });
  const settled = order.map(() => false);
  const waiting = new Map<string, Waiting>();
  let unstarted: Array<() => void> = [];
  const settle = (repo: string, below = order.length) => {
    for (let i = 0; i < below; i++)
      if (order[i]?.repo === repo) settled[i] = true;
  };
  const clear = (repo: string, index: number) =>
    order.every((s, i) => i >= index || s.repo === repo || settled[i]);
  const next = () => {
    const start = unstarted.shift();
    if (start !== undefined) return start();
    // The earliest start whose turn has come; none can be only by a
    // repository launching against its own order, so the earliest goes on.
    const entries = [...waiting].sort((a, b) => a[1].index - b[1].index);
    // A repository's admission can ask for a later pickup before an earlier one, so a later request never settles
    // the earlier starts; where nothing is clear, the repository owing the earliest unsettled start goes on.
    const owes = (repo: string) => {
      const i = order.findIndex((s, k) => s.repo === repo && !settled[k]);
      return i < 0 ? order.length : i;
    };
    const chosen =
      entries.find(([repo, w]) => clear(repo, w.index)) ??
      [...entries].sort(
        (a, b) => owes(a[0]) - owes(b[0]) || a[1].index - b[1].index,
      )[0];
    if (chosen === undefined) return;
    waiting.delete(chosen[0]);
    settled[chosen[1].index] = true;
    chosen[1].go();
  };
  const place = (repo: string, target: string) => at.get(`${repo}\n${target}`);
  const wait = (repo: string, target: string) => {
    const index = place(repo, target);
    if (index === undefined) return Promise.resolve();
    if (clear(repo, index)) {
      settled[index] = true;
      return Promise.resolve();
    }
    return new Promise<void>((go) => {
      waiting.set(repo, { index, go });
      next();
    });
  };
  const run = (tasks: Array<{ repo: string; run: () => Promise<void> }>) =>
    new Promise<void>((resolve, reject) => {
      let left = tasks.length;
      const failures: unknown[] = [];
      if (left === 0) return resolve();
      const end = (repo: string) => {
        settle(repo);
        left--;
        if (left > 0) return next();
        if (failures.length === 0) resolve();
        else
          reject(
            failures.length === 1
              ? failures[0]
              : new AggregateError(
                  failures,
                  `the background launches failed in ${failures.length} repositories`,
                ),
          );
      };
      // Every repository's group runs to its end, and a throw anywhere in the hand-over rejects the whole rather than leaving it pending.
      unstarted = tasks.map((t) => () => {
        Promise.resolve()
          .then(() => t.run())
          .then(
            () => end(t.repo),
            (error: unknown) => {
              failures.push(error);
              end(t.repo);
            },
          )
          .catch(reject);
      });
      next();
    });
  return { turn: { place, wait }, run };
}

/** A repository's pickups in the host's order; one the order does not name keeps its place after them. */
export function inHostPlace<T extends { target: string }>(
  turn: HostTurn | undefined,
  repo: string,
  actions: readonly T[],
): T[] {
  if (turn === undefined) return [...actions];
  const at = (a: T) => turn.place(repo, a.target) ?? Number.POSITIVE_INFINITY;
  return [...actions].sort((a, b) => {
    const x = at(a);
    const y = at(b);
    return x === y ? 0 : x < y ? -1 : 1;
  });
}

/** The launch callbacks belonging to this global group. */
export function launchStageOrder<T>(
  stages: T[],
  group: LaunchGroup | "finish",
  tick: number,
  repos: number,
): T[] {
  if (group === "finish") return [];
  return group === "drives"
    ? stages.slice(0, 1)
    : backgroundOrder(stages.slice(1), tick, repos);
}
