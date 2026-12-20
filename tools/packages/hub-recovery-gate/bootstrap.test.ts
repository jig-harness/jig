// Scope: a new, empty Hub on its way to its first granted work: provision, the
// first start with its quarantine, the first host after it, and the first claim.
import { expect, test } from "bun:test";
import {
  HOLD_MS,
  recordFacts,
  REPO,
  withInstallation,
} from "./installation.ts";
import { STORES } from "./recovery-store.ts";
import { claimOf, offered } from "./work.ts";

for (const { kind, skipped } of STORES)
  test.skipIf(skipped)(
    `a new Hub with a ${kind} log admits its first work after its first quarantine`,
    async () => {
      await withInstallation(kind, async (hub) => {
        const { clock, store, startedAtMs, host } = hub;
        const deadline = startedAtMs + HOLD_MS;
        hub.command("start", "unprovisioned-database");
        hub.command("provision");
        expect(hub.rows("SELECT * FROM attempt")).toEqual([]);
        expect(await store.position()).toEqual({
          fence: 1,
          epoch: 0,
          generations: [],
        });
        await hub.serve(async () => {
          const programs = hub.programs();
          for (const now of [startedAtMs, deadline - 1]) {
            clock.freeze(now);
            expect(await hub.epoch()).toMatchObject({
              recoveryEpoch: 0,
              quarantineActive: true,
              quarantineEndsAtMs: deadline,
            });
            expect(await programs.refusedJoin()).toStartWith(
              "quarantine-active:",
            );
            expect(
              await programs.administer(["dispatch", `${REPO}#12`], 1),
            ).toStartWith("quarantine-active:");
          }
          clock.freeze(deadline);
          expect(await hub.epoch()).toMatchObject({
            quarantineActive: false,
            quarantineEndsAtMs: null,
          });
          await programs.join();
          expect(host.current()).toMatchObject({
            recoveryEpoch: 0,
            authorityGeneration: 1,
          });
          await programs.administer(["dispatch", `${REPO}#12`]);
          const { events } = await offered(hub, null);
          expect(events).toHaveLength(1);
          expect(await claimOf(hub, events[0])).toMatchObject({
            status: 200,
            kind: "work.granted",
            payload: { attempt: 1 },
          });
          expect(hub.rows("SELECT attempt_no FROM attempt")).toEqual([
            { attempt_no: 1 },
          ]);
        });
        recordFacts({
          log: kind,
          recoveryEpoch: 0,
          authorityGeneration: 1,
          quarantineMs: deadline - startedAtMs,
        });
      });
    },
    60_000,
  );
