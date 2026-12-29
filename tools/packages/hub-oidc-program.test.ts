// Scope: company sign-in in an installed Hub: its settings and the file of its
// client secret, both routes, and what the operator reads when the provider
// does not answer, in the log and from `doctor`. Also whose devices the program
// forgets when it starts without a provider.
import { expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PushStore, pushStorePath } from "../../packages/hub/src/push/store.ts";
import { initVapidKeyFile } from "../../packages/hub/src/push/vapid.ts";
import { withProgram } from "./hub-program-install.ts";
import { companySignIn, PROGRAM_CLIENT_SECRET } from "./hub-program-oidc.ts";

test("an installed Hub serves sign-in with its settings, and logs why it fails without the secret", async () => {
  await withProgram(async ({ cwd, config, run, runBeside, serve }) => {
    const { oidc, ...front } = companySignIn(cwd);
    const recoveryLogPath = join(cwd, "recovery.sqlite");
    // This Hub keeps its recovery log in a file, so it names no server.
    Object.assign(config, {
      recoveryUrlFile: undefined,
      recoveryOperatorUrlFile: undefined,
    });
    const start = { ...front, recoveryLogPath, oidc };
    run("provision", start);
    run("start", { ...start, authMode: "hub" }, "invalid-configuration");
    run(
      "start",
      { ...start, oidc: { ...oidc, issuer: "http://company.invalid" } },
      "invalid-configuration",
    );
    // A browser sends the sign-in's cookies over HTTPS only.
    run(
      "start",
      { ...start, dashboardOrigin: "http://viewer.test" },
      "invalid-configuration",
    );
    for (const mode of [0o640, 0o400]) {
      chmodSync(oidc.clientSecretFile, mode);
      run("start", start, "insecure-secret-file");
    }
    chmodSync(oidc.clientSecretFile, 0o600);

    const doctor = async (overrides: object = start) => {
      const { stdout, stderr, exitCode } = await runBeside("doctor", {
        overrides,
      });
      expect(stdout + stderr).not.toContain(PROGRAM_CLIENT_SECRET);
      const lines = stdout.trim().split("\n");
      return { exitCode, said: lines.map((line) => line.split(":")[0]) };
    };
    // The provider's name is nowhere, which is a fault of its own.
    const checked = [
      "ok   settings",
      "ok   redirect",
      "ok   secret",
      "fail provider",
    ];
    expect(await doctor()).toEqual({
      exitCode: 1,
      said: [...checked, "warn hub", "ok   groups"],
    });
    expect(await doctor({ ...front, recoveryLogPath })).toEqual({
      exitCode: 0,
      said: ["warn settings"],
    });

    const logs = await serve(
      async ({ auth }) => {
        const get = async (path: string) => {
          const answer = await fetch(new URL(path, auth), {
            redirect: "manual",
          });
          return { status: answer.status, body: await answer.text() };
        };
        for (let tries = 0; tries < 2; tries += 1)
          expect(await get("/auth/login")).toMatchObject({
            status: 503,
            body: expect.stringContaining("Nobody can sign in"),
          });
        expect(await get("/auth/callback?code=a&state=b")).toMatchObject({
          status: 403,
          body: expect.stringContaining("You are not signed in"),
        });
        expect((await get("/auth/me")).status).toBe(401);
        // It names no group and allows nobody, so sign-in lets nobody in.
        expect(await doctor()).toEqual({
          exitCode: 1,
          said: [
            ...checked,
            "ok   issuer",
            "ok   front",
            "warn people",
            "ok   groups",
          ],
        });
      },
      { overrides: start },
    );
    // One line for the operator, however often people try.
    expect(
      logs.filter(({ event }) => event === "hub.sign-in-failed"),
    ).toMatchObject([{ fields: { code: "provider-unavailable" } }]);
    expect(JSON.stringify(logs)).not.toContain(PROGRAM_CLIENT_SECRET);
  });
}, 60_000);

test("an installed Hub that starts without a provider forgets the devices of its people, and keeps the owner's", async () => {
  await withProgram(async ({ cwd, config, clock, run, serve, enrollment }) => {
    const { oidc, ...front } = companySignIn(cwd);
    const off = {
      ...front,
      recoveryLogPath: join(cwd, "recovery.sqlite"),
      recoveryUrlFile: undefined,
      recoveryOperatorUrlFile: undefined,
    };
    const viewers = [`oidc:${"1".repeat(64)}`, "front:owner"];
    /** How many devices of each the stopped Hub keeps, after a change of them. */
    const devices = (change?: (store: PushStore) => void) => {
      using store = new PushStore(
        pushStorePath(config.databasePath),
        config.instanceId,
      );
      change?.(store);
      return viewers.map((viewer) => store.countForViewer(viewer));
    };
    initVapidKeyFile(config.signingKeyFile);
    writeFileSync(
      join(cwd, "reader.json"),
      JSON.stringify({
        capabilities: ["work.read"],
        repositories: ["sample/widgets"],
        fleetScope: "none",
      }),
    );
    const ready = async ({ feed }: { readonly feed: string }) =>
      expect((await fetch(new URL("/ready", feed))).status).toBe(200);
    // A Hub that is seven minutes old is out of its first quarantine.
    clock.set(-7 * 60_000);
    run("provision", { ...off, oidc });
    await serve(ready, { overrides: { ...off, oidc } });
    clock.set(0);
    // Each is allowed by name, so no notice is refused for want of access.
    await serve(
      async ({ host }) => {
        for (const viewer of viewers)
          await enrollment(host).administer([
            "allow",
            viewer,
            "--scope",
            "reader.json",
          ]);
      },
      { overrides: { ...off, oidc } },
    );
    const subscribed = devices((store) => {
      for (const viewer of viewers)
        store.upsertSubscription({
          viewer,
          sessionHash: null,
          grantRevision: 1,
          endpoint: `https://fcm.googleapis.com/${viewer}`,
          p256dh: "key",
          authSecret: "secret",
          eventKinds: ["pr-ready"],
          nowMs: clock.now(),
          currentSerial: 0,
        });
    });
    expect(subscribed).toEqual([1, 1]);
    await serve(ready, { overrides: { ...off, oidc } });
    expect(devices()).toEqual([1, 1]);
    await serve(ready, { overrides: off });
    expect(devices()).toEqual([0, 1]);
  });
}, 60_000);
