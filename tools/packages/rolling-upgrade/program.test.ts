// The installed Hub in a rolling upgrade: its configuration, the operator's
// commands, the signer and the way back to the release before this one.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { appendFileSync, chmodSync, cpSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { HUB_SCHEMA_VERSION } from "../../../packages/hub/src/storage/version.ts";
import { measureProgram } from "../../../packages/protocol/src/package-digest.ts";
import { FLUSH_PRELOAD } from "../hub-flush-preload.ts";
import { type Program, withProgram } from "../hub-program-install.ts";
import { within } from "../hub-server-inbox.ts";
import { sendRequest } from "../hub-server-wire.ts";
import {
  manifestOf,
  NOW,
  packageSet,
  releaseKey,
  stepsBetween,
  transitionOf,
} from "./files-fixture.ts";

function opened({ config, cwd, run }: Program) {
  const { key, root, freshness } = releaseKey();
  const overrides = {
    recoveryLogPath: join(dirname(config.databasePath), "log.sqlite"),
    recoveryUrlFile: undefined,
    recoveryOperatorUrlFile: undefined,
  };
  const rollout = {
    trustRoots: [root.key.export({ format: "pem", type: "spki" })],
    revocationMaxAgeHours: 24,
  };
  /** Write a value as JSON, or a text as it is. */
  const put = (name: string, value: unknown) => {
    writeFileSync(
      join(cwd, name),
      typeof value === "string" ? value : JSON.stringify(value),
    );
    return name;
  };
  writeFileSync(
    join(cwd, "release-key"),
    key.export({ format: "pem", type: "pkcs8" }),
    { mode: 0o600 },
  );
  /** Sign a body with the installed program, as whoever cuts a release does. */
  function sign(kind: string, body: unknown, refusal?: string) {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-install",
        "--no-env-file",
        "hub/main.js",
        "sign-release",
        kind,
        put(`${kind}-body.json`, body),
        "release-key",
      ],
      { cwd, timeout: 15_000 },
    );
    expectSpawnExit(result, refusal ? 1 : 0, "sign-release");
    if (refusal) expect(result.stderr.toString()).toContain(refusal);
    return refusal ? undefined : JSON.parse(result.stdout.toString());
  }
  const schema = () => {
    using db = new Database(config.databasePath, { readonly: true });
    return {
      version: db.query("PRAGMA user_version").values()[0]?.[0],
      tables: db
        .query(
          "SELECT count(*) FROM sqlite_schema WHERE type='table' AND name GLOB 'rollout_*'",
        )
        .values()[0]?.[0],
    };
  };
  const goBack = (error?: string, version = 7) =>
    run("provision", overrides, error, ["--schema", String(version)]);
  return { overrides, rollout, put, sign, schema, goBack, freshness };
}

test("an operator signs, brings, starts and ends a rollout from the command line", async () => {
  await withProgram(async (program) => {
    const { config, cwd, run, serve, enrollment, clock } = program;
    const { overrides, rollout, put, sign, goBack, freshness } =
      opened(program);
    const old = {
      ...packageSet("A"),
      hub: `sha256:${config.expectedPackageDigest}`,
    };
    const next = packageSet("B");
    const source = manifestOf(old, 1, HUB_SCHEMA_VERSION);
    const target = manifestOf(next, 2, HUB_SCHEMA_VERSION);
    const transition = transitionOf(
      source,
      target,
      stepsBetween(old, next, [HUB_SCHEMA_VERSION]),
    );
    sign("release", source, "expected sign-release");
    sign("manifest", { ...source, platforms: [] }, "not valid at");
    sign(
      "manifest",
      JSON.stringify(source).replace(
        '"sequence":1',
        '"sequence":9,"sequence":1',
      ),
      "has a key twice",
    );
    chmodSync(join(cwd, "release-key"), 0o644);
    sign("manifest", source, "insecure-secret-file");
    chmodSync(join(cwd, "release-key"), 0o600);
    const files = [
      put("source.json", sign("manifest", source)),
      put("target.json", sign("manifest", target)),
      put("freshness.json", freshness([])),
      put("transition.json", sign("transition", transition)),
    ];

    clock.freeze(NOW - 360_000);
    run("provision", overrides);
    for (const wrong of [
      { ...rollout, trustRoots: [] },
      { ...rollout, trustRoots: ["not a key"] },
      { ...rollout, revocationMaxAgeHours: 0 },
      { ...rollout, more: true },
    ])
      run("start", { ...overrides, rollout: wrong }, "invalid-configuration");

    // Without a release key the Hub answers, and takes nothing.
    await serve(
      async ({ host }) => {
        clock.freeze(NOW);
        const { administer } = enrollment(host);
        expect(await administer(["rollout", "status"])).toMatchObject({
          state: "off",
          hub: { digest: old.hub },
        });
        expect(await administer(["rollout", "add", ...files], 1)).toStartWith(
          "not-configured:",
        );
      },
      { overrides },
    );

    await serve(
      async ({ host }) => {
        const { administer } = enrollment(host);
        const ask = (...args: string[]) => administer(["rollout", ...args]);
        const refused = (...args: string[]) =>
          administer(["rollout", ...args], 1);
        expect(await ask("status")).toMatchObject({ state: "idle" });
        expect(await refused("begin")).toContain("rollout takes one of");
        expect(await refused("start")).toContain("rollout takes one of");
        expect(await refused("add", files[3] ?? "")).toContain(
          "add the manifests of both its releases first",
        );
        put("other.json", { schema: "something else" });
        expect(await refused("add", "other.json")).toContain("no signed file");
        // The last of two equal keys would count, whatever a reader sees first.
        const twice = join(cwd, "twice.json");
        writeFileSync(
          twice,
          JSON.stringify(sign("manifest", source)).replace(
            '"sequence":1',
            '"sequence":9,"sequence":1',
          ),
        );
        expect(await refused("add", twice)).toContain(
          `${twice} has a key twice`,
        );
        writeFileSync(twice, "MC4CAQAwBQYDK2VwBCIEIA");
        expect(await refused("add", twice)).toBe(
          `invalid-configuration: ${twice} is not readable JSON`,
        );
        expect(await ask("add", ...files)).toMatchObject({
          added: expect.arrayContaining([
            `transition ${transition.transitionId}`,
          ]),
        });
        expect(
          await ask("start", transition.transitionId, "--hours", "48"),
        ).toMatchObject({ generation: 1 });
        expect(await ask("status")).toMatchObject({
          state: "active",
          hub: { step: "baseline" },
          approval: { expiresAtMs: NOW + 48 * 3_600_000, maxUnavailable: 1 },
        });
        expect(await refused("reserve", "dispatcher", "nobody")).toContain(
          "nobody is no enrolled dispatcher",
        );
        expect(await refused("release-host", "nobody")).toContain(
          "is not reserved",
        );
        expect(await ask("prepare-hub", "writer")).toMatchObject({
          handover: { targetDigest: next.hub },
        });
        await ask("abort-hub");
        await ask("pause", "lunch");
        expect(await refused("prepare-hub", "writer")).toContain("lunch");
        await ask("resume", "back again");
        goBack("storage-unavailable");
        expect(await ask("finish")).toMatchObject({ step: "baseline" });
        expect(await ask("log")).toMatchObject(
          [
            "finish",
            "resume",
            "pause",
            "abort-handover",
            "prepare-handover",
            "start",
            "add",
          ].map((action) => ({ action })),
        );
      },
      { overrides: { ...overrides, rollout } },
    );
    goBack("has recorded a rollout");
    goBack(undefined, 13);
    run("provision", overrides);
    goBack(undefined, 12);
  });
}, 90_000);

test("a prepared Hub goes on at once although the stop before it met its limit on a slow disk", async () => {
  await withProgram(async (program) => {
    const { config, cwd, run, serve, enrollment, clock } = program;
    const { overrides, rollout, put, sign, freshness } = opened(program);
    const at = (name: string) => join(cwd, name);
    // The next package is this one with another digest.
    cpSync(at("hub"), at("hub-next"), { recursive: true });
    appendFileSync(at("hub-next/main.js"), "\n// the next package\n");
    const nextDigest = measureProgram(at("hub-next"));
    const digest = (hub: string) => `sha256:${hub}`;
    const old = {
      ...packageSet("A"),
      hub: digest(config.expectedPackageDigest),
    };
    const next = { ...packageSet("B"), hub: digest(nextDigest) };
    const source = manifestOf(old, 1, HUB_SCHEMA_VERSION);
    const target = manifestOf(next, 2, HUB_SCHEMA_VERSION);
    const steps = stepsBetween(old, next, [HUB_SCHEMA_VERSION]);
    const transition = transitionOf(source, target, steps);
    const files = [
      put("source.json", sign("manifest", source)),
      put("target.json", sign("manifest", target)),
      put("freshness.json", freshness([])),
      put("transition.json", sign("transition", transition)),
    ];
    clock.freeze(NOW - 360_000);
    run("provision", overrides);
    const configured = { ...overrides, rollout };
    const preload = at("flushes.js");
    writeFileSync(preload, FLUSH_PRELOAD);
    let signal: unknown;
    await serve(
      async ({ host }) => {
        clock.freeze(NOW);
        const { administer } = enrollment(host);
        await administer(["rollout", "add", ...files]);
        await administer(["rollout", "start", transition.transitionId]);
        await administer(["rollout", "prepare-hub", "writer"]);
      },
      {
        overrides: { ...configured, shutdownMs: 1_500 },
        preload,
        env: {
          FLUSH_FROM: "stop",
          FLUSH_LOG: at("flushes"),
          FLUSH_STOP: at("stop-now"),
          FLUSH_MS: "9000",
        },
        async fault(child) {
          writeFileSync(at("stop-now"), "");
          expect(await within(child.exited, 10_000)).toBeDefined();
          signal = child.signalCode;
        },
      },
    );
    expect(signal).toBe("SIGKILL");
    cpSync(at("hub-next"), at("hub"), { recursive: true });
    await serve(
      async ({ host, feed }) => {
        const { administer } = enrollment(host);
        expect(await administer(["rollout", "status"])).toMatchObject({
          state: "active",
          hub: { digest: next.hub },
        });
        const ready = await sendRequest(new URL(feed), {
          path: "/ready",
          method: "GET",
        });
        expect(ready.bytes.toString()).not.toContain("quarantine");
      },
      { overrides: { ...configured, expectedPackageDigest: nextDigest } },
    );
  });
}, 60_000);

test("a database without a rollout goes back to schema 13, to schema 12, to schema 7 and forward again", async () => {
  await withProgram(async (program) => {
    const { config, run, serve, enrollment, clock } = program;
    const { overrides, schema, goBack } = opened(program);
    run("provision", overrides);
    expect(schema()).toEqual({ version: HUB_SCHEMA_VERSION, tables: 8 });
    let hostId = "";
    clock.set(-360_000);
    await serve(
      async ({ host }) => {
        clock.set(0);
        ({ hostId } = await enrollment(host).join());
        goBack("storage-unavailable");
        goBack("storage-unavailable", 13);
        goBack("storage-unavailable", 12);
      },
      { overrides },
    );
    goBack("invalid-configuration", 6);
    goBack(undefined, 13);
    expect(schema()).toEqual({ version: 13, tables: 8 });
    run("start", overrides, "storage-unavailable");
    run("provision", overrides);
    goBack(undefined, 12);
    expect(schema()).toEqual({ version: 12, tables: 8 });
    run("start", overrides, "storage-unavailable");
    run("provision", overrides);
    goBack();
    expect(schema()).toEqual({ version: 7, tables: 0 });
    // A Hub of this release does not serve it until it is provisioned again.
    run("start", overrides, "storage-unavailable");
    run("provision", overrides);
    expect(schema()).toEqual({ version: HUB_SCHEMA_VERSION, tables: 8 });
    await serve(
      async ({ host }) => {
        expect(await enrollment(host).administer(["hosts"])).toMatchObject([
          { hostId, status: "active" },
        ]);
      },
      { overrides },
    );
    // Once topics_used has a row (even with all topic tables empty), every way
    // back to 13, 12 or 7 refuses and leaves schema 14 intact.
    {
      using db = new Database(config.databasePath);
      db.run("INSERT INTO topics_used VALUES (1, 1000)");
    }
    goBack("has recorded topics or shelf data (topics_used)", 13);
    goBack("has recorded topics or shelf data (topics_used)", 12);
    goBack("has recorded topics or shelf data (topics_used)", 7);
    expect(schema()).toEqual({ version: HUB_SCHEMA_VERSION, tables: 8 });
  });
}, 90_000);

test("schema return preserves an unapplied Push seed boundary", async () => {
  await withProgram(async (program) => {
    const { config, run } = program;
    const { overrides, schema, goBack } = opened(program);
    run("provision", overrides);
    const seed = () => {
      using db = new Database(config.databasePath);
      return db.query("SELECT serial, at_ms FROM push_seed_boundary").get();
    };
    {
      using db = new Database(config.databasePath);
      db.run("INSERT INTO push_seed_boundary VALUES (1, 23, 1000)");
    }
    goBack("unapplied Push seed");
    expect(schema().version).toBe(HUB_SCHEMA_VERSION);
    expect(seed()).toEqual({ serial: 23, at_ms: 1000 });
  });
}, 90_000);

test("the installed Hub captures its first Push boundary before accepting work", async () => {
  await withProgram(async (program) => {
    const { cwd, run, serve, clock, enrollment } = program;
    const { overrides } = opened(program);
    run("provision", overrides);
    run("push-init", overrides);
    clock.set(-360_000);
    const preload = join(cwd, "fail-push-capture.ts");
    writeFileSync(
      preload,
      `
      import { Database } from "bun:sqlite";
      const prepare = Database.prototype.prepare;
      Database.prototype.prepare = function (statement, ...args) {
        if (statement.includes("INSERT INTO push_seed_boundary"))
          throw new Error("seed write failed");
        return prepare.call(this, statement, ...args);
      };
    `,
    );
    await expect(
      serve(async () => undefined, { overrides, preload }),
    ).rejects.toThrow("recovery-unavailable");
    await serve(
      async ({ host }) => {
        clock.set(0);
        expect((await enrollment(host).join()).hostId).toBeTruthy();
      },
      { overrides },
    );
  });
}, 90_000);
