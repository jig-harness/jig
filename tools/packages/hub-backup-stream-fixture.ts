// Scope: many backups taken one after another while the Hub writes as fast as
// it can. Each must succeed and restore, or refuse as `hub-busy`, never as
// `recovery-unsafe` with advice to stop and restore.
import { Database } from "bun:sqlite";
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

/** How many backups each Hub takes: fifty in all, on the Hubs of three test
 * files. A restore replays every write made after its backup, so the restores
 * of twice as many replay four times as much. The writers cannot slow down
 * instead, as a backup only meets the race when writes land between its reads
 * of the log. */
export const BACKUPS = 21;
/** The Hub with the long log spends its time on the writes, so it takes few. */
export const LONG_LOG_BACKUPS = 8;
// Provision, serve, 20 dispatches, the backup processes beside the load, and a
// restore for each (sized like hub-restore.test.ts: base + 5 s each).
const timeoutMs = (backups: number) => 60_000 + backups * 5_000;
export const BACKUPS_TIMEOUT_MS = timeoutMs(BACKUPS);
/** What the long log had when its Hub took twenty-five backups. The base has no
 * room for the added writes, so eight backups alone would leave too little. */
export const LONG_LOG_TIMEOUT_MS = timeoutMs(25);
/** Bun fails a test at its limit, but what the test began runs on beside the
 * tests after it. So the writes end this long before, which leaves time to stop
 * the Hub and clean up. On a disk so slow that writes are still missing then,
 * the backups and restores to come take longer than this. */
const CLEAN_UP_MS = 5_000;

/** Extra host and work writes added after the first successful backup so the
 * long log grows at least as long as the one that fifty backups leave. */
const LONGER_LOG = { host: 450, work: 900 };
/** About as many writes as land beside seventeen more backups, which this Hub
 * does not take. How many do land there depends on the speed of the writers. */
const SEVENTEEN_BACKUPS = { host: 170, work: 340 };
/** What the Hub with the long log adds, one wait after the other, and what the
 * first restore then replays at least, on any machine: the 1,860 writes are all
 * answered after the first backup, and each is an entry of its own. Ten are
 * left out for answers under way at the start. With the writes that land beside
 * the backups it is usually 2,000 or more, which nothing here promises. */
export const LONG_LOG = {
  writes: [LONGER_LOG, SEVENTEEN_BACKUPS],
  replaysAtLeast: 1_850,
};

/** What the Hub with the long log answers after its last backup. */
const AFTER_BACKUPS = { host: 20, work: 40 };
/** How many times slower than alone the Hub may answer beside every backup. */
const SLOWER_BESIDE_BACKUP = 3;

const sumIn = (path: string, column: string, table: string) => {
  using db = new Database(path, { readonly: true });
  return Number(
    db.query(`SELECT sum(${column}) FROM ${table}`).values()[0]?.[0],
  );
};
/** How many entries of the log a restore of this backup replays. */
const replayedBy = (backup: string, log: string) =>
  sumIn(log, "seq", "anchor_head") -
  sumIn(backup, "applied_seq", "partition_head");

/** Takes the backups beside the writes, kills the Hub and restores them. The
 * writes of `longLog` come between the first backup and the second, so that one
 * restore replays them all without each of the others doing so too. */
export async function backUpBesideWrites(
  backups: number,
  longLog?: typeof LONG_LOG,
) {
  const limit = AbortSignal.timeout(
    (longLog ? LONG_LOG_TIMEOUT_MS : timeoutMs(backups)) - CLEAN_UP_MS,
  );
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
            let hostWrites = 0;
            let workWrites = 0;
            /** How many writes the Hub answers in a millisecond of this. */
            const measured = async <Result>(during: () => Promise<Result>) => {
              const from = hostWrites + workWrites;
              const began = performance.now();
              const result = await during();
              const answered = hostWrites + workWrites - from;
              return { result, pace: answered / (performance.now() - began) };
            };
            const writerHost = (async () => {
              let seq = 1;
              while (writing && !limit.aborted) {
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
                    { signal: limit },
                  )();
                  if (reply.status === 200) hostWrites++;
                } catch {
                  // Hub may stop at the end of the walk.
                }
              }
            })();
            const writerWork = (async () => {
              let i = 1;
              while (writing && !limit.aborted) {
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
              /** Without a window, only the test's own limit ends the wait. */
              const moreWrites = async (
                more: typeof LONGER_LOG,
                windowMs = Number.POSITIVE_INFINITY,
              ) => {
                const host = hostWrites + more.host;
                const work = workWrites + more.work;
                const until = performance.now() + windowMs;
                while (
                  (hostWrites < host || workWrites < work) &&
                  performance.now() < until &&
                  !limit.aborted
                )
                  await Bun.sleep(20);
                const missing = `The Hub still owes ${Math.max(0, host - hostWrites)} of ${more.host} host writes and ${Math.max(0, work - workWrites)} of ${more.work} work writes, and ${limit.aborted ? "the limit of the whole test is near" : "their time is over"}.`;
                expect(hostWrites, missing).toBeGreaterThanOrEqual(host);
                expect(workWrites, missing).toBeGreaterThanOrEqual(work);
              };
              // Wait until both partitions are actively writing.
              await moreWrites({ host: 5, work: 5 }, 10_000);

              const alone: number[] = [];
              const beside: number[] = [];
              let minuteEnds = 0;
              for (let k = 1; k <= backups; k++) {
                const target = join(cwd, `busy-backup-${k}.sqlite`);
                const { result, pace } = await measured(() =>
                  runBeside("backup", { overrides }, [target]),
                );
                if (result.exitCode === 0) {
                  expect(existsSync(target)).toBe(true);
                  succeeded.push(target);
                  // A refused backup leaves the Hub alone between its tries.
                  if (alone.length > 0) beside.push(pace);
                  if (longLog && succeeded.length === 1) {
                    // How long these take says how fast the disk is, not
                    // whether the Hub is well, so they have no window.
                    const growth = await measured(async () => {
                      for (const more of longLog.writes) await moreWrites(more);
                    });
                    alone.push(growth.pace);
                    minuteEnds = performance.now() + 60_000;
                  }
                } else {
                  expect(result.stderr).toContain("hub-busy");
                  expect(result.stderr).not.toContain("recovery-unsafe");
                  expect(result.stderr).not.toContain("Stop the Hub");
                  expect(result.stderr).not.toContain("main.js restore");
                  expect(existsSync(target)).toBe(false);
                  busy.push(result.stderr.trim());
                }
              }
              if (alone.length > 0) {
                expect(
                  beside.length,
                  "No backup succeeded after the log had grown, so there is no pace beside one to compare.",
                ).toBeGreaterThan(0);
                // The other backups and these writes share one minute.
                const leftMs = minuteEnds - performance.now();
                expect(
                  leftMs,
                  "The backups after the log had grown took the whole minute that they share with the last writes.",
                ).toBeGreaterThan(0);
                const after = await measured(() =>
                  moreWrites(AFTER_BACKUPS, leftMs),
                );
                alone.push(after.pace);
                // The Hub answered beside the backups too. It is compared with
                // itself before and after them, as a slow disk slows all three.
                // One backup is enough, as a runner's disk can stall for seconds.
                expect(
                  Math.max(...beside) * SLOWER_BESIDE_BACKUP,
                ).toBeGreaterThan(Math.min(...alone));
              }
            } finally {
              writing = false;
              await Promise.all([writerHost, writerWork]);
            }
            // A Hub that hangs holds a request until then, and the backups, which
            // do not ask it, can all succeed.
            expect(
              limit.aborted,
              "The Hub left a write without an answer until the limit of the whole test was near.",
            ).toBe(false);
          },
          { ...start, crash: true },
        );

        expect(succeeded.length + busy.length).toBe(backups);
        expect(succeeded.length).toBeGreaterThanOrEqual(backups * 0.8);

        if (longLog)
          expect(
            replayedBy(String(succeeded[0]), logPath),
          ).toBeGreaterThanOrEqual(longLog.replaysAtLeast);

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
