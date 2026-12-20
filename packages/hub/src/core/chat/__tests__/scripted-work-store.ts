// Scope: an in-memory `ViewerWorkStore` for the chat bridge's unit tests. The
// bridge on the Hub's recovered coordinator is covered by
// tools/packages/hub-chat-bridge.test.ts.
import { refuse, succeed } from "../../viewer/ports.ts";
import type {
  AcceptedWorkRequest,
  RequestKey,
  ScopedWork,
  ViewerWorkStore,
} from "../../viewer/work-requests.ts";

const identityOf = (key: RequestKey) =>
  JSON.stringify([key.principalId, key.operation, key.key]);

/** Every accepted request lands in `entries` once, under its retry identity. */
export function createScriptedWorkStore(
  works: ReadonlyMap<string, ScopedWork>,
  nowMs: () => number,
) {
  const entries: AcceptedWorkRequest[] = [];
  const store: ViewerWorkStore = {
    async write(_access, _identity, _signal, decide) {
      return decide({
        nowMs: nowMs(),
        work(workId) {
          const found = works.get(workId);
          return found === undefined
            ? refuse("not-found", "No such work is visible to the viewer.")
            : succeed(found);
        },
        replay: (key) =>
          succeed(
            entries.find((entry) => identityOf(entry.key) === identityOf(key)),
          ),
        record(decision) {
          entries.push(decision);
          return succeed(undefined);
        },
      });
    },
    findRequest: () =>
      refuse("not-found", "No such request is visible to the viewer."),
  };
  return { store, entries };
}
