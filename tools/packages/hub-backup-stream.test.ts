// Scope: many backups taken one after another while the Hub writes as fast as
// it can. Each must succeed and restore, or refuse as `hub-busy`, never as
// `recovery-unsafe` with advice to stop and restore.
import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import { adoptRehearsalCopy } from "../../packages/hub/src/recovery-log/sqlite-file.ts";
import { copyDatabase } from "../../packages/hub/src/storage/copy.ts";
import { signedBy } from "./hub-enrollment-fixture.ts";
import { withProgram } from "./hub-program-install.ts";
import { logAt, restoreCopy } from "./hub-backup-fixture.ts";
import { openSources, sourcesConfig } from "./hub-sources-fixture.ts";
import { post } from "./hub-viewer-fixture.ts";
import { ALICE, frame } from "./hub-viewer-requests.ts";

const REPO = "example-owner/sample";
const HOLD_MS = 360_000;

const BACKUPS = 50;
// A restore replays every write made after its backup. The writers cannot slow
// down to shorten that: a backup only meets the race when writes land between
// its reads of the log. So the log is copied after every second backup, and a
// backup is restored from the next copy, with the writes that raced it. Of
// those that succeeded, the first, every tenth after it and the last are
// restored from the log that the killed Hub left, with all later writes.
const BACKUPS_PER_LOG = 2;
const FINAL_LOG_EVERY = 10;
// Provision, serve, 20 dispatches, 50 concurrent-load backup processes, and up
// to 50 sequential restores (sized like hub-restore.test.ts: base + 5 s each).
const BACKUP_BUSY_TIMEOUT_MS = 60_000 + BACKUPS * 5_000;

test(
  "fifty backups beside a constant stream of writes all succeed or end as hub-busy and every backup restores",
  async () => {
    await withProgram(
      async ({ cwd, config, clock, run, runBeside, serve, enrollment }) => {
        const logPath = join(
          dirname(config.databasePath),
          "recovery-log.sqlite",
        );
        const startedAtMs = Math.floor(Date.now() / 3_600_000) * 3_600_000;
        clock.freeze(startedAtMs);
        const apis = await openSources(config.instanceId);
        const overrides = {
          ...logAt(logPath),
          sources: sourcesConfig(cwd, apis.registry),
        };
        const start = { ...apis.start, overrides };
        try {
          run("provision", overrides);
          const succeeded: { file: string; log: string }[] = [];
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
                  const log = join(
                    cwd,
                    `log-${Math.ceil(k / BACKUPS_PER_LOG)}.sqlite`,
                  );
                  const result = await runBeside("backup", { overrides }, [
                    target,
                  ]);
                  if (result.exitCode === 0) {
                    expect(existsSync(target)).toBe(true);
                    succeeded.push({ file: target, log });
                  } else {
                    expect(result.stderr).toContain("hub-busy");
                    expect(result.stderr).not.toContain("recovery-unsafe");
                    expect(result.stderr).not.toContain("Stop the Hub");
                    expect(result.stderr).not.toContain("main.js restore");
                    expect(existsSync(target)).toBe(false);
                    busy.push(result.stderr.trim());
                  }
                  if (k % BACKUPS_PER_LOG === 0) {
                    copyDatabase(logPath, log);
                    adoptRehearsalCopy(log);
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
          expect(succeeded.length).toBeGreaterThanOrEqual(40);

          // Every backup that succeeded must restore cleanly.
          const storage = {
            databasePath: config.databasePath,
            instance: {
              instanceId: config.instanceId,
              generation: config.generation,
              manifestDigest: config.expectedManifestDigest,
            },
          };
          const epochs = new Map<string, number>();
          for (const [index, { file, log: copy }] of succeeded.entries()) {
            const isOnFinalLog =
              index % FINAL_LOG_EVERY === 0 || index === succeeded.length - 1;
            const log = isOnFinalLog ? logPath : copy;
            const expectedEpoch = (epochs.get(log) ?? 0) + 1;
            epochs.set(log, expectedEpoch);
            expect(await restoreCopy(file, log, storage)).toBe(expectedEpoch);
          }
        } finally {
          await apis[Symbol.asyncDispose]();
        }
      },
    );
  },
  BACKUP_BUSY_TIMEOUT_MS,
);
