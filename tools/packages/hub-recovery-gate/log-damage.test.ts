// Scope: what the installed Hub does when its recovery log lost an entry, lost
// or changed a payload, or cannot be reached: at a start, at a restore, after a
// restore that only reached the log, and while it serves. The damage is done to
// the newest decision about work, by the owner of the log. Nor does a restore
// open over a sound decision that this release cannot represent.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import {
  HOLD_MS,
  type Installation,
  recordFacts,
  REPO,
  withInstallation,
} from "./installation.ts";
import {
  INSTANCE,
  type RecoveryStore,
  type StoreKind,
  STORES,
} from "./recovery-store.ts";
import { claimOf, granted, offered } from "./work.ts";

type Damage = keyof RecoveryStore["damage"] | "an unreachable log";
const DAMAGES: readonly Damage[] = [
  "a missing entry",
  "a missing payload",
  "a changed payload",
  "an unreachable log",
];

async function inflict({ store }: Installation, damage: Damage) {
  if (damage === "an unreachable log") await store.reach(false);
  else expect(await store.damage[damage]()).toBe(1);
}

const refusalOf = (kind: StoreKind, damage: Damage) => {
  if (damage !== "an unreachable log") return "recovery-unsafe";
  return kind === "SQLite" ? "log-busy" : "recovery-unavailable";
};

const grants = (hub: Installation) => hub.rows("SELECT * FROM attempt");

/** Every row of the Hub's database. */
const everything = (hub: Installation) =>
  hub
    .rows("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
    .map(({ name }) => ({ name, rows: hub.rows(`SELECT * FROM "${name}"`) }));

/** Serve one host with one claim and one more open offer, then run `walk`. */
const serving = (
  hub: Installation,
  walk: (
    open: Awaited<ReturnType<typeof offered>>["events"][number],
  ) => unknown,
  crash = false,
) =>
  hub.serve(async () => {
    hub.clock.freeze(hub.startedAtMs + HOLD_MS);
    hub.apis.open([12, 13].map((number) => ({ number })));
    const programs = hub.programs();
    await programs.join();
    for (const number of [12, 13])
      await programs.administer(["dispatch", `${REPO}#${number}`]);
    const { events } = await offered(hub, null);
    await granted(hub, events[0]);
    assert(events[1]);
    await walk(events[1]);
  }, crash);

/** A restore that stopped after it had moved the log to its new generation. */
async function advanceOnlyTheLog({ store }: Installation) {
  const { coordinator } = store.port;
  const held = await coordinator.readCoordinator(INSTANCE);
  assert(held.ok);
  const advance = { authorityGeneration: 2 };
  expect(await coordinator.advanceFence(held.value, advance)).toMatchObject({
    ok: true,
  });
}

/** `command` fails unless the refusal comes before any listener opens. */
function expectRefused(hub: Installation, start: string, restore = start) {
  const before = grants(hub);
  hub.command("start", start);
  hub.command("restore", restore);
  expect(grants(hub)).toEqual(before);
}

for (const { kind, skipped } of STORES)
  test.skipIf(skipped)(
    `a decision of a later release in a ${kind} log keeps a restore closed until this release can represent it`,
    async () => {
      await withInstallation(kind, async (hub) => {
        const { config, cwd, store } = hub;
        const backup = join(cwd, "backup.sqlite");
        hub.command("provision");
        hub.command("backup", undefined, [backup]);
        await serving(hub, () => undefined, true);
        const before = await store.position();
        const takeBack = await store.fromLaterRelease();
        hub.loseDatabase();
        copyFileSync(backup, config.databasePath);
        const kept = everything(hub);
        hub.command("start", "restore-required");
        hub.command("restore", "recovery-unsafe");
        // The refusal moved no fence and wrote none of the older decisions.
        expect(await store.position()).toEqual(before);
        expect(everything(hub)).toEqual(kept);

        // Nothing but that one decision stood in the way.
        await takeBack();
        expect(await hub.restore()).toMatchObject({ recoveryEpoch: 1 });
        expect(grants(hub)).toHaveLength(1);
        recordFacts({ log: kind, decision: "later release", listeners: 0 });
      });
    },
    60_000,
  );

for (const { kind, skipped } of STORES)
  for (const damage of DAMAGES) {
    test.skipIf(skipped)(
      `${damage} in a ${kind} log opens no listener at a start or a restore, also after the log's generation advanced`,
      async () => {
        await withInstallation(kind, async (hub) => {
          const { config, cwd, store } = hub;
          const backup = join(cwd, "backup.sqlite");
          hub.command("provision");
          await serving(
            hub,
            () => hub.command("backup", undefined, [backup]),
            true,
          );
          const away = damage === "an unreachable log";
          const refusal = refusalOf(kind, damage);
          /** Reach the log for one step, also where the damage is its absence. */
          const reached = async <T>(run: () => Promise<T>) => {
            if (away) await store.reach(true);
            const value = await run();
            if (away) await store.reach(false);
            return value;
          };
          const before = await store.position();
          await inflict(hub, damage);
          expectRefused(hub, refusal);
          expect(await reached(store.position)).toEqual(before);

          await reached(() => advanceOnlyTheLog(hub));
          const advanced = await reached(store.position);
          expect(advanced).toMatchObject({ epoch: 1, generations: [2] });
          // This database now misses a restore, and the damage refuses that too.
          expectRefused(hub, away ? refusal : "restore-required", refusal);
          hub.loseDatabase();
          copyFileSync(backup, config.databasePath);
          hub.command("restore", refusal);
          expect(await reached(store.position)).toEqual(advanced);
          expect(hub.rows("SELECT generation FROM instance_root")).toEqual([
            { generation: 1 },
          ]);
          recordFacts({ log: kind, damage, listeners: 0, grantsAdmitted: 0 });
        });
      },
      60_000,
    );

    test.skipIf(skipped)(
      `${damage} in a ${kind} log pauses the admissions of the Hub that serves`,
      async () => {
        await withInstallation(kind, async (hub) => {
          hub.command("provision");
          await serving(
            hub,
            async (open) => {
              const before = grants(hub);
              await inflict(hub, damage);
              for (const _ of [1, 2])
                expect(await claimOf(hub, open)).toMatchObject({
                  status: 503,
                  payload: { code: "recovery-paused" },
                });
              expect(grants(hub)).toEqual(before);
            },
            true,
          );
        });
      },
      60_000,
    );
  }
