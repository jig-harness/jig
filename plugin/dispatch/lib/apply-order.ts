/** Launch groups take turns leading the whole tick, so neither can be held behind another group's backlog across repositories. */
export type LaunchGroup = "drives" | "background";

export interface PendingRepository {
  /** The repository's checkout path, which the host's start order names it by. */
  repo?: string;
  applyRearmRequests?(): Promise<void>;
  apply(group: LaunchGroup): Promise<void>;
  finish(): Promise<void>;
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

/** Waits, before a pickup's launch, until every earlier start in the host's order that another repository owns has launched or been passed over. */
export type StartTurn = (repo: string, target: string) => Promise<void>;

/** Under the host's `priorities.enforce`: the host-wide start order, and where the pickup launches find their turn. */
export interface HostTurns {
  /** The host's start order, given the repositories in this tick's turn order. */
  order(repos: readonly string[]): readonly HostStart[];
  bind(turn: StartTurn | undefined): void;
}

/**
 * Turn the repository order after both groups have led and finish
 * notifications after all launches. With `host`, the background group's
 * pickups start in the host's order rather than repository by repository.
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
  for (const group of groups) {
    if (group === "drives")
      for (const repository of ordered) await repository.applyRearmRequests?.();
    if (group === "background" && host !== undefined && ordered.length > 1)
      await inHostOrder(ordered, host);
    else for (const repository of ordered) await repository.apply(group);
  }
  for (const repository of ordered) await repository.finish();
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
): Promise<void> {
  const repos = ordered.map((r, i) => r.repo ?? `#${i}`);
  const turns = cooperativeTurns(host.order(repos));
  host.bind(turns.turn);
  try {
    await turns.run(
      ordered.map((r, i) => ({
        repo: repos[i] as string,
        run: () => r.apply("background"),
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
  turn: StartTurn;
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
    const chosen =
      entries.find(([repo, w]) => clear(repo, w.index)) ?? entries[0];
    if (chosen === undefined) return;
    waiting.delete(chosen[0]);
    chosen[1].go();
  };
  const turn: StartTurn = (repo, target) => {
    const index = at.get(`${repo}\n${target}`);
    if (index === undefined) return Promise.resolve();
    settle(repo, index);
    if (clear(repo, index)) return Promise.resolve();
    return new Promise<void>((go) => {
      waiting.set(repo, { index, go });
      next();
    });
  };
  const run = (tasks: Array<{ repo: string; run: () => Promise<void> }>) =>
    new Promise<void>((resolve, reject) => {
      let left = tasks.length;
      let failure: { error: unknown } | null = null;
      if (left === 0) return resolve();
      const end = (repo: string) => {
        settle(repo);
        left--;
        if (left > 0) return next();
        if (failure === null) resolve();
        else reject(failure.error);
      };
      unstarted = tasks.map((t) => () => {
        t.run().then(
          () => end(t.repo),
          (error: unknown) => {
            failure ??= { error };
            end(t.repo);
          },
        );
      });
      next();
    });
  return { turn, run };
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
