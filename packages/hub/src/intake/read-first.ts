// Scope: what a loop asks before it reads a pull request again. The turns
// themselves are in first-reads.ts.
import { measureLoopWork } from "../adapters/loop-stalls.ts";

export interface FirstReadTurn {
  /** The targets of the asking partition that were read. */
  readonly read: readonly string[];
  /** Whether others still wait: the turn ended at its bound, and no pull
   * request may be read again before the next one. */
  readonly more: boolean;
}

/** Read what waits for its first full read, before `partition` spends a request
 * on another read. */
export type ReadFirst = (
  partition: string,
  signal?: AbortSignal,
) => Promise<FirstReadTurn>;

/** Take turns until nothing waits any more, for a loop that only reads pull
 * requests. Answers the targets of `partition` that were read. */
export async function readAllFirst(
  readFirst: ReadFirst | undefined,
  partition: string,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  const all: string[] = [];
  while (readFirst && !signal?.aborted) {
    const { read, more } = await readFirst(partition, signal);
    measureLoopWork(() => {
      all.push(...read);
    });
    if (!more) break;
  }
  return all;
}
