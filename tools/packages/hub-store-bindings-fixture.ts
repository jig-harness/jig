// One life of a Hub in its own process, for the bindings it keeps itself:
// recover, print what the store says, take one decision, and stop or be killed
// at one of the places where a decision becomes durable.
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import type { SourceSubject } from "../../packages/hub/src/core/source-bindings/subjects.ts";
import { recoverAuthority } from "../../packages/hub/src/program/recovery.ts";
import { hubFiles } from "./hub-restore-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { openLocalRecoveryAnchor } from "./recovery-log/local-anchor.ts";

export const SUBJECT: SourceSubject = {
  kind: "repository",
  forgeId: "github.com",
  ownerId: "9001",
  repoId: "1001",
};

/** Before the log holds the decision, before the database does, and before the
 * caller hears of it. */
export const PLACES = ["unlogged", "uncommitted", "unanswered"] as const;
type Place = (typeof PLACES)[number];
export type Action = "bind" | "remove" | "confirm";

const die = () => process.kill(process.pid, "SIGKILL");

async function live(
  dir: string,
  reason: "reconcile" | "restore",
  action?: Action,
  place?: Place,
) {
  const { anchor, storage } = hubFiles(dir);
  using port = openLocalRecoveryAnchor(anchor, {
    partitions: ["directory", "work"],
  });
  const log: typeof port = {
    ...port,
    async append(request) {
      if (place === "unlogged") die();
      const appended = await port.append(request);
      if (place === "uncommitted") die();
      return appended;
    },
  };
  const { authority: hub } = await recoverAuthority(
    { log, coordinator: port },
    storage,
    createSystemClock(),
    reason,
  );
  using _hub = hub;
  const stored = () => hub.storedSource(SUBJECT, hub.fence.recoveryEpoch);
  const found = stored();
  const change = { subject: SUBJECT, instanceId: "hub", actor: "operator" };
  const actions: Record<Action, () => ReturnType<typeof hub.bindSource>> = {
    bind: () => hub.bindSource(change),
    remove: () => hub.removeSource(change),
    confirm: () => hub.confirmSourceOwner(SUBJECT, change.actor),
  };
  const outcome = action && (await actions[action]());
  if (place === "unanswered") die();
  console.log(JSON.stringify({ found, outcome, now: stored() }));
  await hub.stop();
}

if (import.meta.main) {
  const [dir, reason, action, place] = process.argv.slice(2);
  if (!dir || (reason !== "reconcile" && reason !== "restore"))
    throw new HubFixtureError("Expected a directory and a reason");
  await live(dir, reason, action as Action, place as Place);
}
