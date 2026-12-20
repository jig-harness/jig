import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { once } from "node:events";
import {
  fenceAnchor,
  provisionAnchor,
  readFenceToken,
  refuseAppends,
  withProgram,
} from "./hub-program-install.ts";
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

const postgres = process.env.JIG_HUB_POSTGRES_TEST_URL;
test.skipIf(!postgres)(
  "open Relay, try login and work, stop during a held request and restart",
  async () => {
    await withProgram(async (program) => {
      const { config, run, serve, enrollment, clock, signIn } = program;
      run("provision");
      const anchor = await provisionAnchor(postgres ?? "");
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
          const fence = await readFenceToken(postgres ?? "");
          run("start", {}, "listener-bind-failed");
          expect(await readFenceToken(postgres ?? "")).toBe(fence);
          expect(await readiness(feed)).toBe(notice);
          const foreign = await sendRequest(new URL(auth), {
            method: "GET",
            path: "/",
          });
          expect(foreign.status).not.toBe(200);
          for (const [path, text] of [
            ["/", "<title>Relay"],
            ["/styles.css", "{"],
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
      expect(await readFenceToken(postgres ?? "")).toBe(2);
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
      expect(await readFenceToken(postgres ?? "")).toBe(4);
      // Another hub's start moves the fence: this one can no longer decide,
      // so it must stop answering as ready before any request finds out.
      const fencedLogs = await serve(async ({ feed }) => {
        await ready(feed);
        await fenceAnchor(postgres ?? "");
        const reply = await sendRequest(new URL(feed), {
          path: "/ready",
          method: "GET",
        });
        expect(reply.status).toBe(503);
        expect(reply.bytes.toString()).toBe("not ready");
      });
      expect(await readFenceToken(postgres ?? "")).toBe(6);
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
        await refuseAppends(postgres ?? "");
        expect(await enrollment(host).host("restart", [], 1)).not.toBe("");
        const reply = await sendRequest(new URL(feed), {
          path: "/ready",
          method: "GET",
        });
        expect(reply.status).toBe(503);
      });
      expect(pauses(appendLogs)).toEqual([{ code: "unavailable", ...entry }]);
      // A local write lock is available again. No acknowledged recovery entry
      // authorizes this checkpoint, so the next start has to refuse it.
      {
        using db = new Database(config.databasePath, { readwrite: true });
        db.run(
          "UPDATE partition_head SET applied_seq=1,entry_digest=? WHERE p='work'",
          ["b".repeat(64)],
        );
      }
      run("start", {}, "recovery-unsafe");
    });
  },
  90000,
);
