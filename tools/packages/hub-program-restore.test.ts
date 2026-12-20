import { expect, test } from "bun:test";
import { copyFileSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../../packages/hub/src/recovery-log/postgres.ts";
import { recoverHubStorage } from "../../packages/hub/src/storage/index.ts";
import { grant } from "../design/hub-storage-fixture.ts";
import {
  provisionAnchor,
  readCoordinator,
  readFenceToken,
  withProgram,
} from "./hub-program-install.ts";
import { sendRequest } from "./hub-server-wire.ts";

const postgres = process.env.JIG_HUB_POSTGRES_TEST_URL;

/** What an enrolled host learns from the running Hub about its epoch. */
async function currentEpoch(host: string) {
  const challenge = "c".repeat(43);
  const reply = await sendRequest(new URL(host), {
    path: "/v1/epoch",
    method: "POST",
    headers: [
      ["Host", new URL(host).host],
      ["Content-Type", "application/json"],
    ],
    body: JSON.stringify({
      kind: "epoch.fetch",
      v: 1,
      id: "epoch-1",
      payload: { challenge },
    }),
  });
  expect(reply.status).toBe(200);
  return JSON.parse(reply.bytes.toString()).payload;
}

test.skipIf(!postgres)(
  "the installed Hub refuses a backup until the restore command has opened it",
  async () => {
    await withProgram(async ({ config, run, serve }) => {
      const { databasePath } = config;
      const anchor = await provisionAnchor(postgres ?? "");
      writeFileSync(config.recoveryUrlFile, anchor.writer);
      writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
      const backup = join(dirname(databasePath), "backup.sqlite");
      run("provision");
      await serve(async ({ host, feed }) => {
        expect(await currentEpoch(host)).toMatchObject({
          recoveryEpoch: 0,
          quarantineActive: false,
        });
        // A backup is taken while the Hub serves.
        run("backup", {}, undefined, [backup]);
        // A second start of the same configuration is refused, and the Hub
        // that serves keeps its fence.
        const fence = await readFenceToken(anchor.writer);
        run("start", {}, "listener-bind-failed");
        expect(await readFenceToken(anchor.writer)).toBe(fence);
        const ready = await sendRequest(new URL(feed), {
          path: "/ready",
          method: "GET",
        });
        expect(ready.status).toBe(200);
      });

      // A copy that misses no decision.
      copyFileSync(backup, databasePath);
      const before = await readCoordinator(anchor.writer);
      expect(run("start", {}, "restore-required")).toContain("main.js restore");
      expect(await readCoordinator(anchor.writer)).toEqual(before);
      run("restore");
      expect(await readCoordinator(anchor.writer)).toEqual({
        fence: before.fence + 1,
        epoch: 1,
      });

      // Record one decision, then put back a backup that misses it.
      rmSync(backup);
      run("backup", {}, undefined, [backup]);
      {
        const log = openPostgresRecoveryLog(anchor.writer);
        const coordinator = openPostgresRecoveryCoordinator(anchor.operator);
        const { fence, epoch } = await readCoordinator(anchor.writer);
        const opened = await recoverHubStorage(
          {
            databasePath,
            instance: {
              instanceId: config.instanceId,
              generation: config.generation,
              manifestDigest: config.expectedManifestDigest,
            },
          },
          {
            log,
            coordinator,
            expectedFence: {
              instanceId: config.instanceId,
              coordinatorFenceToken: fence,
              recoveryEpoch: epoch,
            },
            reason: "reconcile",
          },
        );
        if (!opened.ok) throw new Error(opened.code);
        using hub = opened.value;
        expect(
          await hub.recordDirectoryGrant({ ...grant, destinations: ["work"] }),
        ).toEqual({ ok: true, changed: true });
        await log.close();
        await coordinator.close();
      }
      for (const suffix of ["", "-wal", "-shm"])
        rmSync(databasePath + suffix, { force: true });
      copyFileSync(backup, databasePath);
      const stale = await readCoordinator(anchor.writer);
      run("start", {}, "restore-required");
      expect(await readCoordinator(anchor.writer)).toEqual(stale);

      run("restore");
      await serve(async ({ host }) => {
        const epoch = await currentEpoch(host);
        expect(epoch).toMatchObject({
          recoveryEpoch: 2,
          quarantineActive: true,
        });
        expect(epoch.quarantineEndsAtMs).toBeGreaterThan(
          Temporal.Now.instant().epochMilliseconds + 300_000,
        );
      });
    });
  },
  60000,
);
