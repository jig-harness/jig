import { expect, test } from "bun:test";
import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { expectSpawnExited } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { HUB_SCHEMA_VERSION } from "../../packages/hub/src/storage/version.ts";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { type AddressInfo, connect, createServer } from "node:net";
import { once } from "node:events";
import { dirname, join } from "node:path";
import {
  expectUnaskedSocket,
  fenceAnchor,
  holdLog,
  provisionAnchor,
  readCoordinator,
  readFenceToken,
  refuseAppends,
  withProgram,
} from "./hub-program-install.ts";
import { grant } from "../design/hub-storage-fixture.ts";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../../packages/hub/src/recovery-log/postgres.ts";
import { recoverHubStorage } from "../../packages/hub/src/storage/index.ts";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import { hello, signedBy } from "./hub-enrollment-fixture.ts";
import { armShutdownDeadline } from "../../packages/hub/src/program/shutdown.ts";
import { sendRequest } from "./hub-server-wire.ts";

test("the installed Hub checks the entire configuration before opening storage", async () => {
  await withProgram(async ({ config, run }) => {
    const front = (name: string, secret: string) => {
      const frontSecretFile = `${config.databasePath}.${name}`;
      writeFileSync(frontSecretFile, secret, { mode: 0o600 });
      return { authMode: "both", frontSecretFile };
    };
    const trusted = front("front", "f".repeat(32));
    for (const override of [
      { authMode: undefined },
      { authMode: "both" },
      { ...trusted, authMode: "hub" },
      { ...trusted, frontSecretFile: "front" },
      { unexpected: true },
      { listeners: { ...config.listeners, extra: {} } },
    ]) {
      run("start", override, "invalid-configuration");
      run("provision", override, "invalid-configuration");
    }
    const short = front("short", "f".repeat(31));
    run("start", short, "invalid-configuration");
    chmodSync(trusted.frontSecretFile, 0o640);
    run("start", trusted, "insecure-secret-file");
    chmodSync(trusted.frontSecretFile, 0o600);
    run("start", {}, "unprovisioned-database");
    run("start", trusted, "unprovisioned-database");
    run(
      "provision",
      { databasePath: `${config.databasePath}/missing.sqlite` },
      "storage-unavailable",
    );
    expect(existsSync(config.databasePath)).toBe(false);
  });
}, 30000);

test("only explicit provisioning initializes the instance and its partitions", async () => {
  await withProgram(async ({ config, run }) => {
    run("provision");
    const foreign = { instanceId: "other" };
    run("provision", foreign, "foreign-database");
    run("start", foreign, "foreign-database");
    using db = new Database(config.databasePath, { readonly: true });
    expect(db.query("SELECT instance_id FROM instance_root").all()).toEqual([
      { instance_id: "hub" },
    ]);
    expect(db.query("SELECT p FROM partition_head ORDER BY p").all()).toEqual([
      { p: "directory" },
      { p: "work" },
    ]);
  });
}, 30000);

test("an unfinished provisioning is refused by start and finished by the next provision", async () => {
  await withProgram(async ({ config, run }) => {
    // A crash after the file was created leaves it empty.
    writeFileSync(config.databasePath, "");
    run("start", {}, "unprovisioned-database");
    // A schema without its instance row is not a provisioned instance either.
    run("provision");
    {
      using db = new Database(config.databasePath, { readwrite: true });
      db.exec("PRAGMA foreign_keys=OFF");
      db.run("DELETE FROM partition_head");
      db.run("DELETE FROM instance_root");
    }
    run("start", {}, "unprovisioned-database");
    run("provision");
    using db = new Database(config.databasePath, { readonly: true });
    expect(db.query("SELECT instance_id FROM instance_root").all()).toEqual([
      { instance_id: "hub" },
    ]);
    expect(db.query("SELECT p FROM partition_head ORDER BY p").all()).toEqual([
      { p: "directory" },
      { p: "work" },
    ]);
  });
}, 30000);

test("a stop that outlives its limit is ended, and a finished stop is left alone", async () => {
  const expired = Promise.withResolvers<void>();
  armShutdownDeadline(10, expired.resolve);
  await expired.promise;
  let late = false;
  armShutdownDeadline(10, () => {
    late = true;
  }).cancel();
  await Bun.sleep(50);
  expect(late).toBe(false);
});

test("secret files that others can read or write are refused at start, and provisioning reads none", async () => {
  await withProgram(async ({ config, run }) => {
    // Provisioning touches only the database, so it needs no secret file.
    run("provision", { recoveryUrlFile: `${config.databasePath}.none` });
    for (const file of [
      config.signingKeyFile,
      config.recoveryUrlFile,
      config.recoveryOperatorUrlFile,
    ])
      for (const mode of [0o640, 0o604, 0o620, 0o602, 0o666]) {
        chmodSync(file, mode);
        run("start", {}, "insecure-secret-file");
        chmodSync(file, 0o600);
      }
    run("start", {}, "recovery-unavailable");
  });
}, 30000);

test("the installed Hub refuses an unreachable anchor", async () => {
  await withProgram(async ({ run }) => {
    run("provision");
    run("start", {}, "recovery-unavailable");
  });
}, 30000);

test("a refusal checked after a crash does not depend on another process leaving the crashed Hub's ports alone", async () => {
  await withProgram(async ({ config, run }) => {
    run("provision");
    // Another process took a port the crashed Hub held.
    const taken = createServer();
    taken.listen({ host: "127.0.0.1", port: 0 });
    await once(taken, "listening");
    try {
      const { port } = taken.address() as AddressInfo;
      config.listeners.webhooks = { hostname: "127.0.0.1", port };
      run("start", {}, "recovery-unavailable");
      run("start", {}, "listener-bind-failed");
    } finally {
      taken.close();
    }
  });
}, 30000);

const postgres = process.env.JIG_HUB_POSTGRES_TEST_URL;
test.skipIf(!postgres)(
  "open Relay, try login and work, stop during a held request and restart",
  async () => {
    await withProgram(async (program) => {
      const { config, run, serve, enrollment, clock, signIn } = program;
      run("provision");
      await using anchor = await provisionAnchor(postgres ?? "");
      writeFileSync(config.recoveryUrlFile, anchor.writer);
      writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
      run(
        "start",
        { expectedPackageDigest: "0".repeat(64) },
        "package-incompatible",
      );
      run(
        "start",
        { expectedRelayDigest: "0".repeat(64) },
        "relay-incompatible",
      );
      const headers = [["Host", new URL(config.dashboardOrigin).host]] as const;
      const readiness = async (feed: string) => {
        const reply = await sendRequest(new URL(feed), {
          path: "/ready",
          method: "GET",
        });
        expect(reply.status).toBe(200);
        return reply.bytes.toString();
      };
      const ready = async (feed: string) =>
        expect(await readiness(feed)).toBe("ready");
      // A new Hub admits no work for six minutes. Its first start reads a
      // clock that far behind, so the hold ends at the real time.
      const holdMs = 360_000;
      const held503 = /^quarantine-active:/;
      const heldSession = { ok: false, code: "quarantine-active" };
      let notice = "";
      clock.set(-holdMs);
      let held: ReturnType<typeof connect> | undefined;
      try {
        await serve(async ({ auth, feed, host }) => {
          notice = await readiness(feed);
          const until = notice.match(/^ready\nquarantine-active until (.+)$/);
          const endsAtMs = Date.parse(until?.[1] ?? "");
          expect(endsAtMs - clock.now()).toBeGreaterThan(holdMs - 60_000);
          expect(endsAtMs - clock.now()).toBeLessThanOrEqual(holdMs);
          const programs = enrollment(host);
          expect(await programs.refusedJoin()).toMatch(held503);
          await programs.refusedGrants();
          expect(await signIn.open("front:nobody")).toMatchObject(heldSession);
          // A second start on the same ports and database refuses before it
          // moves the fence, so the running hub still signs and reports ready.
          const fence = await readFenceToken(anchor.owner);
          run("start", {}, "listener-bind-failed");
          expect(await readFenceToken(anchor.owner)).toBe(fence);
          expect(await readiness(feed)).toBe(notice);
          const foreign = await sendRequest(new URL(auth), {
            method: "GET",
            path: "/",
          });
          expect(foreign.status).not.toBe(200);
          for (const [path, text] of [
            ["/", "<title>Jig</title>"],
            ["/styles.css", "{"],
            ["/favicon.svg", "<svg"],
            ["/license.third-party.txt", "SIL Open Font License"],
            ["/manrope.ttf", "glyf"],
            ["/relay.js", "function"],
          ] as const) {
            const asset = await sendRequest(new URL(auth), {
              method: "GET",
              path,
              headers,
            });
            expect(asset.status).toBe(200);
            expect(asset.bytes.toString()).toContain(text);
            // The browser applies this header and the page's own policy, so
            // the header has to allow what the app calls: GitHub, nothing else.
            const policy = asset.headers[
              asset.headers.findIndex(
                (name, i) =>
                  i % 2 === 0 &&
                  name.toLowerCase() === "content-security-policy",
              ) + 1
            ] as string;
            expect(policy).toContain(
              "connect-src 'self' https://api.github.com;",
            );
            expect(policy.match(/https?:\/\/[^\s;]+/g)).toEqual([
              "https://api.github.com",
            ]);
            if (path === "/")
              expect(
                asset.bytes
                  .toString()
                  .match(
                    /Content-Security-Policy"[^>]*connect-src ([^;]*);/,
                  )?.[1],
              ).toBe(policy.match(/connect-src ([^;]*);/)?.[1]);
            expect(policy).toContain("frame-ancestors 'none'");
            expect(policy).toContain("base-uri 'none'");
            expect(policy).toContain("object-src 'none'");
          }
          // Every answer on the viewer origin refuses framing, errors included.
          for (const path of ["/", "/nope", "/auth/login"] as const) {
            const answer = await sendRequest(new URL(auth), {
              method: "GET",
              path,
              headers,
            });
            const at = answer.headers.findIndex(
              (name, i) =>
                i % 2 === 0 && name.toLowerCase() === "content-security-policy",
            );
            expect(answer.headers[at + 1]).toContain("frame-ancestors 'none'");
          }
          const login = await sendRequest(new URL(auth), {
            method: "GET",
            path: "/auth/login",
            headers,
          });
          expect(login.status).toBe(404);
          expect(JSON.parse(login.bytes.toString()).payload.code).toBe(
            "not-found",
          );
          const { browser, writeRequest } = await import(
            "../../packages/protocol/src/bindings/browser.ts"
          );
          const request = writeRequest(
            browser,
            "work.show",
            {
              kind: "work.show",
              v: 1,
              id: "request-1",
              payload: { workId: "w7" },
            },
            { versions: [1], capabilities: ["work.read"] },
            { listener: "auth" },
          );
          expect(request.ok).toBe(true);
          if (!request.ok) return;
          expect(request.wire.method).toBe("POST");
          const work = await sendRequest(new URL(auth), {
            path: request.wire.path,
            method: "POST",
            body: request.wire.body,
            headers: [
              ...headers,
              ["Origin", config.dashboardOrigin],
              ["Content-Type", "application/json"],
            ],
          });
          expect(work.status).toBe(401);
          expect(JSON.parse(work.bytes.toString()).payload.code).toBe(
            "unauthorized",
          );
          const url = new URL(auth);
          held = connect(Number(url.port), url.hostname);
          await once(held, "connect");
          held.write(
            "POST /feed/work/show HTTP/1.1\r\nHost: viewer.test\r\nContent-Length: 2\r\n\r\n{",
          );
          expect(await readiness(feed)).toBe(notice);
          expect(held.destroyed).toBe(false);
        });
      } finally {
        held?.destroy();
      }
      // Every start that reaches the listeners fenced the anchor once; the two
      // refused starts above never touched it.
      expect(await readFenceToken(anchor.owner)).toBe(2);
      // A restart halfway through keeps the end it stored.
      clock.set(-holdMs / 2);
      await serve(async ({ auth, feed, host }) => {
        expect(await readiness(feed)).toBe(notice);
        expect(await enrollment(host).refusedJoin()).toMatch(held503);
        // Past that end the running Hub admits work.
        clock.set(0);
        await ready(feed);
        // A host enrolled on a database that already served one Hub.
        const programs = enrollment(host);
        await programs.walk();
        await programs.walkViewer(new URL(feed).origin);
        // A person with a grant signs in now, and could not during the hold.
        await programs.allowViewer();
        const session = async (
          method: "GET" | "POST",
          path: string,
          csrf = "",
        ) => {
          const { status, bytes } = await sendRequest(new URL(auth), {
            path,
            method,
            headers: [
              ...headers,
              ["Cookie", `__Host-jig_session=${signIn.token}`],
              ["Origin", config.dashboardOrigin],
              ["X-Jig-Csrf", csrf],
            ],
          });
          return { status, message: JSON.parse(bytes.toString()) };
        };
        const principalId = "front:alice:40example.com";
        clock.set(-holdMs / 2);
        expect(await signIn.open(principalId)).toMatchObject(heldSession);
        expect(await session("GET", "/auth/me")).toMatchObject({ status: 401 });
        clock.set(0);
        expect(await signIn.open(principalId)).toMatchObject({ ok: true });
        const me = await session("GET", "/auth/me");
        expect(me).toMatchObject({ status: 200, message: { principalId } });
        // Signing out works during the hold too.
        clock.set(-holdMs / 2);
        expect(
          await session("POST", "/auth/logout", me.message.csrfToken),
        ).toMatchObject({ status: 200 });
        expect(await session("GET", "/auth/me")).toMatchObject({ status: 401 });
        clock.set(0);
      });
      await serve(async ({ host }) => {
        const programs = enrollment(host);
        expect(await programs.administer(["hosts"])).toMatchObject([
          { status: "revoked" },
        ]);
        await programs.join();
        expect(await programs.host("status")).toMatchObject({
          grantRevision: 1,
        });
      });
      expect(await readFenceToken(anchor.owner)).toBe(4);
      // Another hub's start moves the fence: this one can no longer decide,
      // so it must stop answering as ready before any request finds out.
      const fencedLogs = await serve(async ({ feed }) => {
        await ready(feed);
        await fenceAnchor(anchor.owner);
        const reply = await sendRequest(new URL(feed), {
          path: "/ready",
          method: "GET",
        });
        expect(reply.status).toBe(503);
        expect(reply.bytes.toString()).toBe("not ready");
      });
      expect(await readFenceToken(anchor.owner)).toBe(6);
      // A pause reaches the Hub's log once, with its code and the partition and
      // entry it concerns, and with nothing a person or a secret file supplied.
      const pauses = (logs: typeof fencedLogs) => {
        expect(JSON.stringify(logs)).not.toMatch(
          /postgres:|hub_writer|private|runner|sample\/widgets/,
        );
        return logs
          .filter((line) => line.event === "hub.recovery-failure")
          .map((line) => line.fields);
      };
      const entry = {
        partition: expect.stringMatching(/^(?:directory|work|host)$/),
        seq: expect.any(Number),
      };
      expect(pauses(fencedLogs)).toEqual([{ code: "stale-fence", ...entry }]);
      const appendLogs = await serve(async ({ feed, host }) => {
        await ready(feed);
        await refuseAppends(anchor.owner);
        expect(await enrollment(host).host("restart", [], 1)).not.toBe("");
        const reply = await sendRequest(new URL(feed), {
          path: "/ready",
          method: "GET",
        });
        expect(reply.status).toBe(503);
      });
      expect(pauses(appendLogs)).toEqual([{ code: "unavailable", ...entry }]);
      // A local write lock is available again. No acknowledged recovery entry
      // authorizes this checkpoint, so every command has to refuse it.
      {
        using db = new Database(config.databasePath, { readwrite: true });
        db.run(
          "UPDATE partition_head SET applied_seq=1,entry_digest=? WHERE p='work'",
          ["b".repeat(64)],
        );
      }
      const fence = await readFenceToken(anchor.owner);
      run("start", {}, "recovery-unsafe");
      run("restore", {}, "recovery-unsafe");
      expect(await readFenceToken(anchor.owner)).toBe(fence);
    });
  },
  90000,
);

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
    await withProgram(async ({ config, run, serve, enrollment, clock }) => {
      const { databasePath } = config;
      await using anchor = await provisionAnchor(postgres ?? "");
      const { owner } = anchor;
      writeFileSync(config.recoveryUrlFile, anchor.writer);
      writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
      const backup = join(dirname(databasePath), "backup.sqlite");
      run("provision");
      let replay: ReturnType<typeof signedBy> | undefined;
      using reader = new Database(databasePath, { readonly: true });
      // The quarantine of a first start has ended by the real time.
      clock.set(-360_000);
      await serve(async ({ host, feed }) => {
        clock.set(0);
        expect(await currentEpoch(host)).toMatchObject({
          recoveryEpoch: 0,
          quarantineActive: false,
        });
        await enrollment(host).join();
        // A backup is taken while the Hub serves.
        run("backup", {}, undefined, [backup]);
        // The database remembers the nonce of this request. The backup does
        // not, though it misses no decision.
        const enrolled = openEnrollmentState(
          join(dirname(databasePath), "state"),
          config.instanceId,
        ).current();
        const { payload, ...message } = hello();
        replay = signedBy(
          enrolled,
          enrolled,
          { now: () => Temporal.Now.instant().epochMilliseconds },
          "/v1/hello",
          {
            ...message,
            payload: {
              ...payload,
              packageDigest: `sha256:${config.compatiblePackageDigests[0]}`,
            },
          },
        );
        expect(await replay()).toMatchObject({ status: 200 });
        expect(await replay()).toMatchObject({
          payload: { code: "nonce-reused" },
        });
        // A second start of the same configuration is refused, and the Hub
        // that serves keeps its fence.
        const fence = await readFenceToken(owner);
        run("start", {}, "listener-bind-failed");
        // Neither does one that finds free ports but not the recovery log.
        const unreachable = join(dirname(databasePath), "unreachable");
        writeFileSync(unreachable, "postgres://hub_writer@127.0.0.1:1/none", {
          mode: 0o600,
        });
        const free = { hostname: "127.0.0.1", port: 0 };
        const elsewhere = {
          recoveryUrlFile: unreachable,
          listeners: { webhooks: free, host: free, feed: free, auth: free },
        };
        for (const command of ["start", "restore"])
          run(command, elsewhere, "recovery-unavailable");
        run("provision");
        expect(await readFenceToken(owner)).toBe(fence);
        const ready = await sendRequest(new URL(feed), {
          path: "/ready",
          method: "GET",
        });
        expect(ready.status).toBe(200);
        // The Hub stops while a backup is still reading.
        reader.run("BEGIN");
        reader.query("SELECT * FROM partition_head").all();
      });
      await serve(async ({ host }) => {
        expect(await currentEpoch(host)).toMatchObject({ recoveryEpoch: 0 });
      });
      reader.close();

      // A copy that misses no decision.
      copyFileSync(backup, databasePath);
      const before = await readCoordinator(owner);
      expect(run("start", {}, "restore-required")).toContain("main.js restore");
      expect(await readCoordinator(owner)).toEqual(before);
      run("restore");
      expect(await readCoordinator(owner)).toEqual({
        fence: before.fence + 1,
        epoch: 1,
      });
      await serve(async ({ host }) => {
        // Only the new epoch refuses the request that the copy forgot. The
        // host itself learns that epoch and signs again.
        expect(await replay?.()).toMatchObject({
          payload: { code: "stale-recovery-epoch" },
        });
        await enrollment(host).host("status");
        const { authorityGeneration } = openEnrollmentState(
          join(dirname(databasePath), "state"),
          config.instanceId,
        ).current();
        expect(authorityGeneration).toBe(2);
      });

      // Record one decision, then put back a backup that misses it.
      rmSync(backup);
      run("backup", {}, undefined, [backup]);
      {
        const log = openPostgresRecoveryLog(anchor.writer);
        const coordinator = openPostgresRecoveryCoordinator(anchor.operator);
        const { fence, epoch } = await readCoordinator(owner);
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
      const stale = await readCoordinator(owner);
      run("start", {}, "restore-required");
      expect(await readCoordinator(owner)).toEqual(stale);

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

      // The log loses an old entry. Every command checks the whole log.
      {
        await using sql = new SQL(owner);
        const lost = await sql`DELETE FROM public.recovery_entry
          WHERE instance_id=${config.instanceId} AND p='directory' AND seq=1`;
        expect(lost.count).toBe(1);
      }
      const damaged = await readCoordinator(owner);
      rmSync(backup);
      run("backup", {}, "recovery-unsafe", [backup]);
      expect(existsSync(backup)).toBe(false);
      for (const command of ["start", "restore"])
        expect(run(command, {}, "recovery-unsafe")).toContain(
          "main.js restore",
        );
      expect(await readCoordinator(owner)).toEqual(damaged);
    });
  },
  90000,
);

test("provision leaves an already-current serving SQLite Hub alone, refuses an upgrade while open, and upgrades after kill -9", async () => {
  await withProgram(async ({ config, run, serve }) => {
    const local = {
      recoveryLogPath: join(config.databasePath, "..", "log.sqlite"),
      recoveryUrlFile: undefined,
      recoveryOperatorUrlFile: undefined,
    };
    run("provision", local);
    // Already at the current schema: provision succeeds while the Hub serves.
    await serve(
      async () => {
        run("provision", local);
      },
      { overrides: local },
    );

    // Step back to schema 13, then hold a WAL connection open in another process.
    run("provision", local, undefined, ["--schema", "13"]);
    const holder = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `import { Database } from "bun:sqlite";
           const db = new Database(${JSON.stringify(config.databasePath)}, { readwrite: true });
           db.query("SELECT 1 FROM main.sqlite_schema").get();
           console.log("held");
           setInterval(() => db, 60_000);`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    try {
      const reader = holder.stdout.getReader();
      const { value } = await reader.read();
      reader.releaseLock();
      expect(new TextDecoder().decode(value)).toContain("held");

      const refusal = run("provision", local, "storage-unavailable");
      expect(refusal).toContain("nothing was changed");
      expect(refusal).toContain("Stop the Hub");
      expect(refusal).toContain("main.js provision <configuration>");
      {
        using db = new Database(config.databasePath, { readonly: true });
        expect(
          Number(db.query("PRAGMA main.user_version").values()[0]?.[0]),
        ).toBe(13);
      }

      // SIGKILL releases kernel locks immediately; provision upgrades at once.
      holder.kill("SIGKILL");
      await holder.exited;
    } finally {
      holder.kill("SIGKILL");
      await holder.exited;
    }
    run("provision", local);
    using after = new Database(config.databasePath, { readonly: true });
    expect(
      Number(after.query("PRAGMA main.user_version").values()[0]?.[0]),
    ).toBe(HUB_SCHEMA_VERSION);
  });
}, 60_000);

test("concurrent SQLite provision upgrades serialize cleanly without corrupting the database", async () => {
  await withProgram(async ({ config, cwd, run }) => {
    const local = {
      recoveryLogPath: join(config.databasePath, "..", "log.sqlite"),
      recoveryUrlFile: undefined,
      recoveryOperatorUrlFile: undefined,
    };
    run("provision", local);
    run("provision", local, undefined, ["--schema", "13"]);
    const configPath = join(cwd, "config.json");
    const procs = Array.from({ length: 4 }, () =>
      Bun.spawn(
        [
          process.execPath,
          "--no-install",
          "--no-env-file",
          "hub/main.js",
          "provision",
          configPath,
        ],
        { cwd, stdout: "pipe", stderr: "pipe" },
      ),
    );
    await Promise.all(
      procs.map((proc) => expectSpawnExited(proc, 0, "concurrent provision")),
    );
    using check = new Database(config.databasePath, { readonly: true });
    expect(
      Number(check.query("PRAGMA main.user_version").values()[0]?.[0]),
    ).toBe(HUB_SCHEMA_VERSION);
    expect(check.query("PRAGMA integrity_check").values()).toEqual([["ok"]]);
    expect(check.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });
}, 60_000);

test("provision refuses a busy or missing log before it upgrades a SQLite database", async () => {
  await withProgram(async ({ config, run, serve }) => {
    const log = join(config.databasePath, "..", "log.sqlite");
    const local = {
      recoveryLogPath: log,
      recoveryUrlFile: undefined,
      recoveryOperatorUrlFile: undefined,
    };
    const version = () => {
      using db = new Database(config.databasePath, { readonly: true });
      return Number(db.query("PRAGMA main.user_version").values()[0]?.[0]);
    };
    /** A stored database of the release before, which has served. */
    const stepBack = async () => {
      run("provision", local);
      await serve(async () => expect(version()).toBe(HUB_SCHEMA_VERSION), {
        overrides: local,
      });
      run("provision", local, undefined, ["--schema", "13"]);
      expect(version()).toBe(13);
    };
    await stepBack();
    {
      await using _holder = await holdLog(log, 'db.run("BEGIN IMMEDIATE");');
      run("provision", local, "log-busy");
      expect(version()).toBe(13);
    }
    await stepBack();
    renameSync(log, `${log}-moved`);
    run("provision", local, "log-missing");
    expect(version()).toBe(13);
  });
}, 60_000);

test("a refused SQLite upgrade leaves a copy of the log that lags as it is", async () => {
  await withProgram(async ({ config, run, serve }) => {
    const directory = join(config.databasePath, "..");
    const copy = join(directory, "copy", "log.sqlite");
    mkdirSync(dirname(copy), { mode: 0o700 });
    const alone = {
      recoveryLogPath: join(directory, "log.sqlite"),
      recoveryUrlFile: undefined,
      recoveryOperatorUrlFile: undefined,
    };
    const both = { ...alone, recoveryCopyPath: copy };
    const look = (path: string, query: string) => {
      using db = new Database(path, { readonly: true });
      return Number(db.query(query).values()[0]?.[0]);
    };
    const version = () => look(config.databasePath, "PRAGMA main.user_version");
    const changes = (path: string) =>
      look(path, "SELECT changes FROM log_home");
    const digests = () =>
      ["", "-wal", "-note"].flatMap((end) =>
        [alone.recoveryLogPath, copy].map((path) => [
          path + end,
          Bun.SHA256.hash(readFileSync(path + end), "hex"),
        ]),
      );
    run("provision", both);
    // This run of the Hub leaves the copy behind the log.
    await serve(async () => expect(version()).toBe(HUB_SCHEMA_VERSION), {
      overrides: alone,
    });
    run("provision", both, undefined, ["--schema", "13"]);
    expect(changes(copy)).toBeLessThan(changes(alone.recoveryLogPath));
    const before = digests();
    {
      await using _holder = await holdLog(config.databasePath, "");
      run("provision", both, "storage-unavailable");
    }
    expect(digests()).toEqual(before);
    expect(version()).toBe(13);
    // Root may look into every folder.
    if (process.getuid?.() !== 0) {
      chmodSync(dirname(copy), 0);
      try {
        const refusal = run("provision", both, "log-unavailable");
        expect(refusal).toContain(copy);
        expect(version()).toBe(13);
      } finally {
        chmodSync(dirname(copy), 0o700);
      }
    }
    run("provision", both);
    expect(version()).toBe(HUB_SCHEMA_VERSION);
    expect(changes(copy)).toBe(changes(alone.recoveryLogPath));
  });
}, 60_000);

// Root may open every file, so nothing shuts it out.
test.skipIf(process.getuid?.() === 0)(
  "provision names a killed Hub's socket that it may not ask, and what to do",
  async () => {
    await withProgram(async ({ config, run, serve }) => {
      const local = {
        recoveryLogPath: join(config.databasePath, "..", "log.sqlite"),
        recoveryUrlFile: undefined,
        recoveryOperatorUrlFile: undefined,
      };
      const version = () => {
        using db = new Database(config.databasePath, { readonly: true });
        return Number(db.query("PRAGMA main.user_version").values()[0]?.[0]);
      };
      run("provision", local);
      await serve(async () => expect(version()).toBe(HUB_SCHEMA_VERSION), {
        overrides: local,
        crash: true,
      });
      run("provision", local, undefined, ["--schema", "13"]);
      expectUnaskedSocket(`${config.databasePath}.admin`, () => {
        const refusal = run("provision", local, "storage-unavailable");
        expect(version()).toBe(13);
        return refusal;
      });
      run("provision", local);
      expect(version()).toBe(HUB_SCHEMA_VERSION);
    });
  },
  60_000,
);
