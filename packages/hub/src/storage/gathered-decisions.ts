// Scope: gathering decisions, so that those of each partition become one entry
// of the log and one commit: those that one pass asks for, and those that wait
// for the writer at the same time.
import { isUrgent, type WriterTurns } from "../adapters/writer-turn.ts";
import {
  changed,
  type Decision,
  HubStorageError,
  type Mutate,
  type Queries,
  unchanged,
} from "./connection.ts";
import { checkNonce, insertNonce, type RequestNonce } from "./hosts.ts";

export interface GatheredPart {
  readonly decide: (db: Queries) => Decision;
  readonly answer: PromiseWithResolvers<Decision>;
}

/** Decisions gathered for one partition. */
export interface GatheredGroup {
  readonly partition: string;
  readonly locks: string[];
  readonly parts: GatheredPart[];
  /** Take no more parts: the writer's turn for this group has come. */
  readonly close: () => void;
}

/** `build` returning closes a group that `together` gathers. */
const noMore = () => undefined;

/** Gather the decisions that `build` asks for, in its synchronous part, and
 * make those of each partition one decision. A pass that writes many rows
 * then waits for the disk once instead of once a row. Each partition's
 * decision keeps the place of its first part among the writer's other
 * decisions. One asked for after `build` returned is made alone. */
export function gathering(
  mutate: Mutate<Promise<Decision>>,
  decideTogether: (group: GatheredGroup) => void,
) {
  return function together<T>(
    build: (gathered: Mutate<Promise<Decision>>) => T,
  ): T {
    const groups = new Map<string, GatheredGroup>();
    let open = true;
    try {
      return build((partition, alsoLock, decide) => {
        if (!open) return mutate(partition, alsoLock, decide);
        let group = groups.get(partition);
        if (!group) {
          group = { partition, locks: [], parts: [], close: noMore };
          groups.set(partition, group);
          decideTogether(group);
        }
        for (const key of alsoLock)
          if (!group.locks.includes(key)) group.locks.push(key);
        const answer = Promise.withResolvers<Decision>();
        group.parts.push({ decide, answer });
        return answer.promise;
      });
    } finally {
      open = false;
    }
  };
}

export type GatheredMutation = <Result extends Decision>(
  partition: string,
  alsoLock: readonly string[],
  decide: (db: Queries) => Result,
) => Promise<Result | Extract<Decision, { ok: false }>>;

/** Join the decisions of a partition that wait for the writer: they are made
 * together when the turn of the first of them comes. So a disk that takes long
 * for each flush is asked once for all of them. An urgent one never joins one
 * that is not, because that one waits longer. None joins across a barrier: it
 * would pass a decision that was asked for before it. Only for decisions that
 * are harmless to the writer's turns. */
export function gatheringWaiting(
  { barriers }: Pick<WriterTurns, "barriers">,
  decideTogether: (group: GatheredGroup) => void,
): GatheredMutation {
  const waiting = new Map<string, GatheredGroup & { since: number }>();
  return async (partition, alsoLock, decide) => {
    const key = `${isUrgent()} ${partition}`;
    const answer = Promise.withResolvers<Decision>();
    let own: ReturnType<typeof decide> | undefined;
    const part = { answer, decide: (db: Queries) => (own = decide(db)) };
    const last = waiting.get(key);
    const joined = last?.since === barriers() ? last : undefined;
    const group = joined ?? {
      since: barriers(),
      partition,
      locks: [],
      parts: [],
      close() {
        if (waiting.get(key) === group) waiting.delete(key);
      },
    };
    for (const lock of alsoLock)
      if (!group.locks.includes(lock)) group.locks.push(lock);
    group.parts.push(part);
    if (!joined) {
      waiting.set(key, group);
      decideTogether(group);
    }
    const decided = await answer.promise;
    if (own && decided === own) return own;
    if (!decided.ok) return decided;
    throw new HubStorageError(
      "storage-error",
      "a gathered decision was kept without its own outcome",
    );
  };
}

/** Commit request nonces before their requests may act. Those that wait for the
 * writer together are committed together, each with its own answer. */
export function nonceRecorder(
  db: Queries,
  now: () => number,
  write: (decide: () => Promise<Decision>, harmless: true) => Promise<Decision>,
  database: { commitServing(): Promise<unknown> },
  { barriers }: Pick<WriterTurns, "barriers">,
) {
  type Answer = "recorded" | "reused" | "unavailable";
  type Asked = { nonce: RequestNonce; answer: PromiseWithResolvers<Answer> };
  const waiting = new Map<boolean, { since: number; asked: Asked[] }>();

  async function record(asked: Asked[], close: () => void) {
    let fresh: boolean[] = [];
    try {
      const stored = await write(async () => {
        close();
        fresh = asked.map(({ nonce }) => insertNonce(db, nonce, now()));
        if (!fresh.includes(true)) return unchanged;
        await database.commitServing();
        return changed;
      }, true);
      close();
      for (const [index, { answer }] of asked.entries()) {
        const kept = fresh[index] ? "recorded" : "reused";
        answer.resolve(stored.ok ? kept : "unavailable");
      }
    } catch (error) {
      close();
      for (const { answer } of asked) answer.reject(error);
    }
  }

  return async function recordNonce(nonce: RequestNonce): Promise<Answer> {
    // One that cannot be kept fails alone, before it joins others.
    checkNonce(nonce);
    const urgent = isUrgent();
    const answer = Promise.withResolvers<Answer>();
    const last = waiting.get(urgent);
    if (last?.since === barriers()) last.asked.push({ nonce, answer });
    else {
      const group = { since: barriers(), asked: [{ nonce, answer }] };
      waiting.set(urgent, group);
      void record(group.asked, () => {
        if (waiting.get(urgent) === group) waiting.delete(urgent);
      });
    }
    return await answer.promise;
  };
}
