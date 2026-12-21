// Scope: what a restore does about sources that moved, or whose registry gives
// no answer, as the installed commands do it.
import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { SQL } from "bun";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import type { LogInput } from "../../packages/hub/src/core/log-record.ts";
import { serializeModeRecord } from "../../packages/hub/src/core/source-bindings/mode-record.ts";
import { registryPath } from "../../packages/hub/src/core/source-bindings/subjects.ts";
import { verifyBindings } from "../../packages/hub/src/program/restore-bindings.ts";
import {
  configuredSubjects,
  readSources,
} from "../../packages/hub/src/program/sources-config.ts";
import { replied } from "./hub-intake-fixture.ts";
import {
  provisionAnchor,
  readCoordinator,
  withProgram,
} from "./hub-program-install.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { sendRequest } from "./hub-server-wire.ts";
import {
  CREDENTIALS,
  ISSUE_PARTITION,
  LINEAR_PARTITION,
  openSources,
  pullDelivery,
  readHub,
  REPO_PARTITION,
  sourcesConfig,
  teamDelivery,
  until,
} from "./hub-sources-fixture.ts";
import { githubRegistry, seed } from "./source-bindings/github-registry.ts";

const postgres = process.env.JIG_HUB_POSTGRES_TEST_URL;

const generationOf = (db: Database) =>
  db.query("SELECT generation FROM instance_root").values()[0]?.[0];

const bound = (db: Database) => {
  const held = db.query("SELECT p FROM partition_head").values().flat();
  return [REPO_PARTITION, ISSUE_PARTITION, LINEAR_PARTITION].every((p) =>
    held.includes(p),
  );
};

/** Every advance of the authority generation that the recovery log holds. */
async function advances(owner: string) {
  await using sql = new SQL(owner, { max: 1 });
  const rows = await sql`SELECT authority_generation, coordinator_fence_token,
    recovery_epoch FROM public.authority_advance ORDER BY 1`;
  return rows.map((row: Record<string, unknown>) => [
    Number(row.authority_generation),
    Number(row.coordinator_fence_token),
    Number(row.recovery_epoch),
  ]);
}

test.skipIf(!postgres)(
  "a restore refuses the source that moved since the backup, and stops when a registry gives no answer",
  async () => {
    await withProgram(async ({ cwd, config, run, runBeside, serve }) => {
      await using apis = await openSources(config.instanceId);
      const { databasePath } = config;
      const overrides = { sources: sourcesConfig(cwd, apis.registry) };
      const start = { ...apis.start, overrides };
      await using anchor = await provisionAnchor(postgres ?? "");
      const { owner } = anchor;
      writeFileSync(config.recoveryUrlFile, anchor.writer);
      writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
      run("provision", overrides);
      const backup = join(dirname(databasePath), "backup.sqlite");
      await serve(async () => {
        await until("the bound partitions", () => readHub(databasePath, bound));
        run("backup", overrides, undefined, [backup]);
      }, start);

      await apis.moveRepository();
      for (const suffix of ["", "-wal", "-shm"])
        rmSync(databasePath + suffix, { force: true });
      copyFileSync(backup, databasePath);
      const before = await readCoordinator(owner);
      /** Nothing was restored, and no command opens a listener. */
      const closed = async () => {
        run("start", overrides, "restore-required");
        expect(await readCoordinator(owner)).toEqual(before);
        expect(await advances(owner)).toEqual([]);
        expect(readHub(databasePath, generationOf)).toBe(1);
      };

      // The registry is down.
      apis.state.registry = () =>
        Promise.resolve(new Response("unavailable", { status: 503 }));
      const stopped = await runBeside("restore", start);
      expectSpawnExit(stopped, 1, "restore without a registry");
      expect(stopped.stdout).toBe("");
      expect(stopped.stderr).toContain("registry-unavailable: ");
      expect(stopped.stderr).toContain("main.js restore <configuration>");
      expect(stopped.stderr).toContain("no registry-write credential");
      for (const source of ["example-owner/sample", "team-1"])
        expect(stopped.stderr).toContain(`"source":"${source}"`);
      await closed();

      // The registry is slow. The Hub stays closed while it is asked.
      const asked = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<void>();
      apis.state.registry = async () => {
        asked.resolve();
        await answer.promise;
        return undefined;
      };
      const restoring = runBeside("restore", start);
      await asked.promise;
      await closed();
      answer.resolve();
      const restored = await restoring;
      expectSpawnExit(restored, 0, "restore");
      expect(JSON.parse(restored.stdout)).toMatchObject({
        restored: {
          recoveryEpoch: 1,
          authorityGeneration: 2,
          refusedSources: ["example-owner/sample"],
        },
      });
      expect(JSON.parse(restored.stderr)).toEqual({
        event: "hub.binding-refused",
        kind: "repository",
        source: "example-owner/sample",
        cause: "not-bound-to-this-hub",
      });
      const fence = before.fence + 1;
      expect(await readCoordinator(owner)).toEqual({ fence, epoch: 1 });
      expect(await advances(owner)).toEqual([[2, fence, 1]]);
      expect(readHub(databasePath, generationOf)).toBe(2);

      // The Hub starts with the binding that verified, and only with that one.
      await serve(async ({ webhooks }) => {
        const send = async (source: "github" | "linear", delivery: object) =>
          replied(
            await sendRequest(new URL(webhooks), {
              path: `/webhooks/${source}`,
              ...delivery,
            }),
          );
        expect(await send("github", pullDelivery())).toEqual({
          status: 401,
          result: "unauthorized",
        });
        expect(await send("linear", teamDelivery())).toEqual({
          status: 200,
          result: "recorded",
        });
      }, start);
      // Provisioning again accepts the database that a restore moved on.
      run("provision", overrides);
      expect(readHub(databasePath, generationOf)).toBe(2);
      for (const credential of CREDENTIALS)
        expect(JSON.stringify([stopped, restored])).not.toContain(credential);
    });
  },
  120_000,
);

test("a record that cannot be trusted refuses its own source only, and a check that broke off stops the restore", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-restore-bindings-"));
  try {
    const registry = githubRegistry();
    const config = readSources(sourcesConfig(dir, registry));
    const team = configuredSubjects(config).find(
      ({ kind }) => kind === "tracker",
    );
    if (!team) throw new HubFixtureError("The sources name no team");
    const record = {
      schemaVersion: 1,
      mode: "managed",
      pinnedInstanceId: "hub",
      authorityGeneration: 1,
      updatedAtMs: 1_700_000_000_000,
      priorDigest: null,
    } as const;
    seed(registry.repository, [
      { "README.md": "Source bindings.\n" },
      {
        "README.md": "Source bindings.\n",
        "repos/1001.json": "{}\n",
        [await registryPath(team)]: serializeModeRecord(record),
      },
    ]);
    const logged: LogInput[] = [];
    const verify = (clock = createSystemClock()) =>
      verifyBindings({
        keptHere: () => false,
        config,
        instanceId: "hub",
        clock,
        fetch: registry.fake.fetch,
        log: (entry) => logged.push(entry),
      });
    expect(await verify()).toEqual(["example-owner/sample"]);
    expect(logged).toMatchObject([
      {
        event: "hub.binding-refused",
        fields: {
          source: "example-owner/sample",
          cause: expect.stringMatching(
            /^authority-unverified: record-corrupt: /,
          ),
        },
      },
    ]);

    const stops = async (clock = createSystemClock()) => {
      logged.length = 0;
      await expect(verify(clock)).rejects.toMatchObject({
        code: "registry-unavailable",
      });
      expect(logged.map(({ fields }) => fields?.source)).toEqual([
        "example-owner/sample",
        "team-1",
      ]);
    };
    // The verification itself breaks off, so it settles nothing.
    const clock = createSystemClock();
    let readings = 0;
    await stops({
      ...clock,
      wallMs() {
        readings += 1;
        if (readings > 1) throw new HubFixtureError("the clock broke off");
        return clock.wallMs();
      },
    });
    expect(logged[0]?.fields?.cause).toStartWith(
      "authority-unverified: verification-failed: ",
    );
    // Nobody can read the token any more.
    rmSync(config.registryTokenFile ?? "");
    await stops();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
