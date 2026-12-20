import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { once } from "node:events";
import {
  provisionAnchor,
  readFenceToken,
  withProgram,
} from "./hub-program-install.ts";
import { armShutdownDeadline } from "../../packages/hub/src/program/shutdown.ts";
import { sendRequest } from "./hub-server-wire.ts";

test("the installed Hub checks the entire configuration before opening storage", async () => {
  await withProgram(async ({ config, run }) => {
    const front = (name: string, secret: string) => {
      const frontSecretFile = `${config.databasePath}.${name}`;
      writeFileSync(frontSecretFile, secret);
      return { authMode: "both", frontSecretFile };
    };
    const trusted = front("front", "f".repeat(32));
    for (const override of [
      { authMode: undefined },
      { authMode: "both" },
      { ...trusted, authMode: "hub" },
      front("short", "f".repeat(31)),
      { unexpected: true },
      { listeners: { ...config.listeners, extra: {} } },
    ]) {
      run("start", override, "invalid-configuration");
      run("provision", override, "invalid-configuration");
    }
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
    await withProgram(async ({ config, run, serve, enrollment }) => {
      run("provision");
      const anchor = await provisionAnchor(postgres ?? "");
      const anchorUrl = anchor.writer;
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
      const ready = async (feed: string) => {
        const reply = await sendRequest(new URL(feed), {
          path: "/ready",
          method: "GET",
        });
        expect(reply.status).toBe(200);
        expect(reply.bytes.toString()).toBe("ready");
      };
      let held: ReturnType<typeof connect> | undefined;
      try {
        await serve(async ({ auth, feed }) => {
          await ready(feed);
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
          await ready(feed);
          expect(held.destroyed).toBe(false);
        });
      } finally {
        held?.destroy();
      }
      // Every start that reaches the listeners fenced the anchor once; the two
      // refused starts above never touched it.
      expect(await readFenceToken(anchorUrl)).toBe(2);
      await serve(async ({ feed, host }) => {
        await ready(feed);
        // A host enrolled on a database that already served one Hub.
        const programs = enrollment(host);
        await programs.walk();
        await programs.walkViewer(new URL(feed).origin);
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
      expect(await readFenceToken(anchorUrl)).toBe(4);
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
