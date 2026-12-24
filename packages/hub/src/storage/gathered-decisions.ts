// Scope: gathering the decisions that one pass asks for, so that those of each
// partition become one entry of the log and one commit.
import type { Decision, Mutate, Queries } from "./connection.ts";

export interface GatheredPart {
  readonly decide: (db: Queries) => Decision;
  readonly answer: PromiseWithResolvers<Decision>;
}

/** What `together` gathered for one partition. Filled while `build` runs. */
export interface GatheredGroup {
  readonly partition: string;
  readonly locks: string[];
  readonly parts: GatheredPart[];
}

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
          group = { partition, locks: [], parts: [] };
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
