// Scope: many backups taken one after another while the Hub writes as fast as
// it can. Each must succeed and restore, or refuse as `hub-busy`, never as
// `recovery-unsafe` with advice to stop and restore.
import { expect } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import { signedBy } from "./hub-enrollment-fixture.ts";
import { withProgram } from "./hub-program-install.ts";
import { logAt, restoreCopy } from "./hub-backup-fixture.ts";
import { openSources, sourcesConfig } from "./hub-sources-fixture.ts";
import { post } from "./hub-viewer-fixture.ts";
import { ALICE, frame } from "./hub-viewer-requests.ts";

const REPO = "example-owner/sample";
const HOLD_MS = 360_000;

/** How many backups one Hub takes. A restore replays every write made after its
 * backup, so the restores of twice as many replay four times as much: the
 * fifty are dealt to the Hubs of two test files. The writers cannot slow down
 * instead, as a backup only meets the race when writes land between its reads
 * of the log. */
const BACKUPS = 25;
// Provision, serve, 20 dispatches, the backup processes beside the load, and a
// restore for each (sized like hub-restore.test.ts: base + 5 s each).
export const BACKUPS_TIMEOUT_MS = 60_000 + BACKUPS * 5_000;

/** Takes the backups beside the writes, kills the Hub and restores them. */
export async function backUpBesideWrites() {
  await withProgram(
    async ({ cwd, config, clock, run, runBeside, serve, enrollment }) => {
      const logPath = join(dirname(config.databasePath), "recovery-log.sqlite");
      const startedAtMs =
        Math.floor(Temporal.Now.instant().epochMilliseconds / 3_600_000) *
        3_600_000;
      clock.freeze(startedAtMs);
      const apis = await openSources(config.instanceId);
      const overrides = {
        ...logAt(logPath),
        sources: sourcesConfig(cwd, apis.registry),
      };
      const start = { ...apis.start, overrides };
      try {
        run("provision", overrides);
        const succeeded: string[] = [];
        const busy: string[] = [];
        await serve(
          async ({ host, feed }) => {
            clock.freeze(startedAtMs + HOLD_MS);
            apis.open(
              Array.from({ length: 30 }, (_, i) => ({ number: i + 1 })),
            );
            const programs = enrollment(host, REPO);
            await programs.join();
            writeFileSync(
              join(cwd, "viewer.json"),
              JSON.stringify({
                capabilities: ["work.read", "work.operate"],
                repositories: [REPO],
              }),
            );
            await programs.administer([
              "allow",
              ALICE,
              "--scope",
              "viewer.json",
            ]);
            const { token } = await programs.administer([
              "token",
              ALICE,
              "--class",
              "human-cli",
            ]);
            for (let i = 1; i <= 20; i += 4)
              await Promise.all(
                Array.from({ length: 4 }, (_, offset) =>
                  programs.administer(["dispatch", `${REPO}#${i + offset}`]),
                ),
              );

            const hostEnrollment = openEnrollmentState(
              join(cwd, "state"),
              config.instanceId,
            ).current();
            let writing = true;
            let dirWrites = 0;
            let workWrites = 0;
            const writerHost = (async () => {
              let seq = 1;
              while (writing) {
                try {
                  const reply = await signedBy(
                    hostEnrollment,
                    hostEnrollment,
                    clock,
                    "/v1/status",
                    {
                      kind: "host.status",
                      v: 1,
                      id: crypto.randomUUID(),
                      payload: {
                        hostSampleSeq: seq++,
                        sampledAtMs: clock.now() + seq,
                        totalSlots: 2,
                        availableSlots: seq % 2 === 0 ? 2 : 1,
                        activeAttempts: seq % 2 === 0 ? 0 : 1,
                        degraded: false,
                        accountWalls: [],
                      },
                    },
                    {
                      "x-jig-recovery-epoch": String(
                        hostEnrollment.recoveryEpoch,
                      ),
                      "x-jig-authority-generation": String(
                        hostEnrollment.authorityGeneration,
                      ),
                    },
                  )();
                  if (reply.status === 200) dirWrites++;
                } catch {
                  // Hub may stop at the end of the walk.
                }
              }
            })();
            const writerWork = (async () => {
              let i = 1;
              while (writing) {
                try {
                  const reply = await post(
                    new URL(feed),
                    "/feed/requests/stop",
                    frame("work.stop", {
                      workId: `issue:github.com:1001:${(i % 20) + 1}`,
                      idempotencyKey: `busy-stop-${i++}`,
                      scope: "drive",
                      reason: "busy backup check",
                    }),
                    String(token),
                  );
                  if (reply.status === 200) workWrites++;
                } catch {
                  // Hub may stop at the end of the walk.
                }
              }
            })();

            try {
              // Wait until both partitions are actively writing.
              const readyAt = performance.now() + 10_000;
              while (
                (dirWrites < 5 || workWrites < 5) &&
                performance.now() < readyAt
              )
                await Bun.sleep(20);
              expect(dirWrites).toBeGreaterThanOrEqual(5);
              expect(workWrites).toBeGreaterThanOrEqual(5);

              for (let k = 1; k <= BACKUPS; k++) {
                const target = join(cwd, `busy-backup-${k}.sqlite`);
                const result = await runBeside("backup", { overrides }, [
                  target,
                ]);
                if (result.exitCode === 0) {
                  expect(existsSync(target)).toBe(true);
                  succeeded.push(target);
                } else {
                  expect(result.stderr).toContain("hub-busy");
                  expect(result.stderr).not.toContain("recovery-unsafe");
                  expect(result.stderr).not.toContain("Stop the Hub");
                  expect(result.stderr).not.toContain("main.js restore");
                  expect(existsSync(target)).toBe(false);
                  busy.push(result.stderr.trim());
                }
              }
            } finally {
              writing = false;
              await Promise.all([writerHost, writerWork]);
            }
          },
          { ...start, crash: true },
        );

        expect(succeeded.length + busy.length).toBe(BACKUPS);
        expect(succeeded.length).toBeGreaterThanOrEqual(BACKUPS * 0.8);

        // Every backup that succeeded must restore cleanly, from the log that the
        // killed Hub left, with every write that followed it.
        const storage = {
          databasePath: config.databasePath,
          instance: {
            instanceId: config.instanceId,
            generation: config.generation,
            manifestDigest: config.expectedManifestDigest,
          },
        };
        let expectedEpoch = 0;
        for (const file of succeeded) {
          expectedEpoch += 1;
          expect(await restoreCopy(file, logPath, storage)).toBe(expectedEpoch);
        }
      } finally {
        await apis[Symbol.asyncDispose]();
      }
    },
  );
}
