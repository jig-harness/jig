// Scope: observe calls that synchronously materialize rows on the hub's loop.
import { countLoopRead, measureLoopWork } from "../adapters/loop-stalls.ts";
import type { Queries } from "./connection.ts";

export function observedQueries(
  db: Queries,
  pinned?: Queries["pinned"],
  resume?: () => void,
): Queries {
  return {
    ...(pinned ? { pinned } : {}),
    ...(resume ? { resume } : {}),
    all: <Row>(query: Parameters<Queries["all"]>[0]) =>
      measureLoopWork(() => {
        const rows = db.all<Row>(query);
        countLoopRead(rows.length);
        return rows;
      }),
    run: (query) => measureLoopWork(() => db.run(query)),
  };
}
