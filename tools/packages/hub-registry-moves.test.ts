// Scope: the installed Hub's move of an owner's bindings from its store into a
// registry and back: one command each way, generation and history kept, one
// answer at every moment, also after a move that ended in between, and no way
// back into the store that the operator did not ask for.
import { expect, test } from "bun:test";
import { copyFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { type Program, withProgram } from "./hub-program-install.ts";
import {
  CREDENTIALS,
  openSources,
  runningList,
  sourcesConfig,
} from "./hub-sources-fixture.ts";

const REPO = "example-owner/sample";
const OWNER = "example-owner";
const HOLD_MS = 360_000;
const UNVERIFIED = expect.stringContaining("transfer-history-unverified");

type Administer = ReturnType<Program["enrollment"]>["administer"];

test("an owner's bindings move into a registry and back, with their history, and one place answers throughout", async () => {
  await withProgram(async (program) => {
    const { cwd, config, clock, run, runBeside, serve, enrollment } = program;
    await using apis = await openSources(config.instanceId, undefined, {
      bound: false,
    });
    apis.state.rest = () =>
      Response.json({ message: "Not Found" }, { status: 404 });
    const { linear: _, ...named } = sourcesConfig(cwd, apis.registry);
    const { registries: _r, registryTokenFile: _t, ...alone } = named;
    const starting = (sources: object) => ({
      ...apis.start,
      overrides: {
        sources,
        recoveryLogPath: join(dirname(config.databasePath), "log.sqlite"),
        recoveryUrlFile: undefined,
        recoveryOperatorUrlFile: undefined,
      },
    });
    const token = (name: string) => {
      const path = join(cwd, `${name}-token`);
      writeFileSync(path, `${name}\n`, { mode: 0o600 });
      return path;
    };
    const head = () => apis.registry.repository.refs.get("refs/heads/main");
    run("provision", starting(alone).overrides);

    const list = () => runningList(config.databasePath);

    /** Run the Hub, and give the commands of one life. */
    const live = (
      sources: object,
      walk: (
        bindSource: (args: string[], code?: number) => ReturnType<Administer>,
        toRegistry: (tokenFile: string) => ReturnType<typeof runBeside>,
        administer: (args: string[], code?: number) => ReturnType<Administer>,
      ) => Promise<void>,
    ) =>
      serve(async ({ host }) => {
        const { administer } = enrollment(host, REPO);
        await walk(
          (args, code) => administer(["bind-source", ...args], code),
          (tokenFile) =>
            runBeside("bind-source", starting(sources), [
              "to-registry",
              OWNER,
              "--registry-token",
              tokenFile,
            ]),
          administer,
        );
      }, starting(sources));
    const state = (state: string, bindings: string) => [
      { source: REPO, state, bindings },
    ];

    /** A Hub keeps "not bound" for a few seconds before it asks again. */
    const served = async (bindings: string) => {
      const end = performance.now() + 25_000;
      let found = await list();
      while (found[0]?.state !== "served" && performance.now() < end) {
        await Bun.sleep(200);
        found = await list();
      }
      expect(found).toEqual(state("served", bindings));
    };

    clock.set(-HOLD_MS);
    await live(alone, async (bindSource, toRegistry) => {
      clock.set(0);
      await bindSource(["bind", REPO]);
      await bindSource(["remove", REPO]);
      expect(await bindSource(["bind", REPO])).toMatchObject({
        authorityGeneration: 3,
      });
      // The registry has to be named before anything can go into it.
      expect((await toRegistry(token("admin"))).stderr).toStartWith(
        "registry-not-named: ",
      );
    });

    const empty = head();
    // A command with another registry in its file writes nowhere.
    await live(named, async () => {
      const { registries, ...rest } = named;
      const other = {
        ...rest,
        registries: registries.map((one) => ({ ...one, repositoryId: "1" })),
      };
      const strayed = await runBeside("bind-source", starting(other), [
        "to-registry",
        OWNER,
        "--registry-token",
        token("admin"),
      ]);
      expect(strayed.stderr).toStartWith("registry-not-written: ");
      expect(strayed.stderr).toContain("names another registry");
      expect(head()).toBe(empty);
    });
    // The registry stayed empty, so the operator can still turn back.
    await live(named, async (bindSource) => {
      await bindSource(["from-registry", OWNER, "--without-outside-check"]);
    });
    await live(alone, async () => {
      expect(await list()).toEqual(state("served", "hub"));
    });
    await live(named, async (bindSource, toRegistry) => {
      // A named registry decides at once, and it binds nothing yet.
      expect(await list()).toMatchObject([
        { source: REPO, state: UNVERIFIED, bindings: "registry" },
      ]);
      expect(await bindSource(["to-registry", OWNER], 1)).toContain(
        "needs --registry-token",
      );
      // The Hub makes the registry the one answer, and then the write fails.
      const failed = await toRegistry(token("reader"));
      expectSpawnExit(failed, 1, "a write that is refused");
      expect(failed.stderr).toStartWith("registry-not-written: ");
      expect(failed.stderr).toContain("run the command again");
      expect(head()).toBe(empty);
      expect(await list()).toMatchObject([
        { source: REPO, state: UNVERIFIED, bindings: "registry" },
      ]);
    });

    // Without the entry nothing answers. The store never steps in.
    await live(alone, async (bindSource, _toRegistry, administer) => {
      expect(await list()).toMatchObject([
        { source: REPO, state: "registry-required" },
      ]);
      for (const [verb = "", target = ""] of [
        ["bind", REPO],
        ["remove", REPO],
        ["confirm", OWNER],
      ])
        expect(await bindSource([verb, target], 1)).toStartWith(
          "registry-required: ",
        );
      expect(await administer(["dispatch", `${REPO}#12`], 1)).toStartWith(
        "registry-required: ",
      );
    });

    let full: ReturnType<typeof head>;
    await live(named, async (bindSource, toRegistry) => {
      const moved = await toRegistry(token("admin"));
      expect(moved.stderr).toBe("");
      expect(JSON.parse(moved.stdout)).toEqual({
        owner: OWNER,
        bindings: "registry",
      });
      full = head();
      expect(full).not.toBe(empty);
      await served("registry");
      // A second run finds everything there.
      expectSpawnExit(await toRegistry(token("admin")), 0, "to-registry");
      expect(head()).toBe(full);
      for (const credential of CREDENTIALS)
        expect(moved.stdout + moved.stderr).not.toContain(credential);

      const warned = await bindSource(["from-registry", OWNER], 1);
      expect(warned).toStartWith("confirmation-required: ");
      expect(warned).toContain("--without-outside-check");
      expect(
        await bindSource(["from-registry", OWNER, "--without-outside-check"]),
      ).toMatchObject({
        owner: OWNER,
        next: expect.stringContaining("Remove the registry"),
      });
      await served("registry");
    });

    await live(alone, async (bindSource) => {
      expect(await list()).toEqual(state("served", "hub"));
      expect(await bindSource(["remove", REPO])).toMatchObject({
        authorityGeneration: 4,
      });
    });

    // The next move adds only what came since.
    await live(named, async (_, toRegistry) => {
      await served("registry");
      expectSpawnExit(await toRegistry(token("admin")), 0, "to-registry");
      expect(apis.registry.repository.commit(head() ?? "")?.parents).toEqual([
        full ?? "",
      ]);
    });
  });
}, 120_000);

test("a registry that binds the owner to another Hub is neither overwritten nor copied", async () => {
  await withProgram(async (program) => {
    const { cwd, config, clock, run, runBeside, serve, enrollment } = program;
    await using apis = await openSources(config.instanceId);
    apis.state.rest = () =>
      Response.json({ message: "Not Found" }, { status: 404 });
    const { linear: _, ...named } = sourcesConfig(cwd, apis.registry);
    const { registries: _r, registryTokenFile: _t, ...alone } = named;
    const log = {
      recoveryLogPath: join(dirname(config.databasePath), "log.sqlite"),
      recoveryUrlFile: undefined,
      recoveryOperatorUrlFile: undefined,
    };
    const starting = (sources: object) => ({
      ...apis.start,
      overrides: { sources, ...log },
    });
    run("provision", starting(alone).overrides);
    clock.set(-HOLD_MS);
    await serve(async ({ host }) => {
      clock.set(0);
      await enrollment(host).administer(["bind-source", "bind", REPO]);
    }, starting(alone));
    await apis.moveRepository();
    const before = apis.registry.repository.refs.get("refs/heads/main");
    await serve(async ({ host }) => {
      const writer = join(cwd, "writer-token");
      writeFileSync(writer, "admin\n", { mode: 0o600 });
      const moved = await runBeside("bind-source", starting(named), [
        "to-registry",
        OWNER,
        "--registry-token",
        writer,
      ]);
      expect(moved.stderr).toStartWith("registry-disagrees: ");
      expect(
        await enrollment(host).administer(
          ["bind-source", "from-registry", OWNER, "--without-outside-check"],
          1,
        ),
      ).toStartWith("registry-disagrees: ");
    }, starting(named));
    expect(apis.registry.repository.refs.get("refs/heads/main")).toBe(before);
    // The registry gave the source away, so removing its entry does not bring
    // the store's older binding back.
    await serve(async ({ host }) => {
      expect(
        await enrollment(host).administer(["bind-source", "list"]),
      ).toMatchObject([{ state: "registry-required" }]);
    }, starting(alone));
  });
}, 120_000);

test("after a restore, an owner is confirmed before its bindings go into a registry that is named already", async () => {
  await withProgram(async (program) => {
    const { cwd, config, clock, run, runBeside, serve, enrollment } = program;
    await using apis = await openSources(config.instanceId, undefined, {
      bound: false,
    });
    apis.state.rest = () =>
      Response.json({ message: "Not Found" }, { status: 404 });
    const { linear: _, ...named } = sourcesConfig(cwd, apis.registry);
    const { registries: _r, registryTokenFile: _t, ...alone } = named;
    const starting = (sources: object) => ({
      ...apis.start,
      overrides: {
        sources,
        recoveryLogPath: join(dirname(config.databasePath), "log.sqlite"),
        recoveryUrlFile: undefined,
        recoveryOperatorUrlFile: undefined,
      },
    });
    const backup = join(cwd, "backup.sqlite");
    run("provision", starting(alone).overrides);
    clock.set(-HOLD_MS);
    await serve(async ({ host }) => {
      clock.set(0);
      await enrollment(host).administer(["bind-source", "bind", REPO]);
      run("backup", starting(alone).overrides, undefined, [backup]);
    }, starting(alone));
    for (const suffix of ["", "-wal", "-shm"])
      rmSync(config.databasePath + suffix, { force: true });
    copyFileSync(backup, config.databasePath);
    expectSpawnExit(
      await runBeside("restore", starting(named)),
      0,
      "restore with the registry named",
    );
    clock.set(HOLD_MS + 1_000);

    const writer = join(cwd, "writer-token");
    writeFileSync(writer, "admin\n", { mode: 0o600 });
    await serve(async ({ host }) => {
      const { administer } = enrollment(host);
      const move = () =>
        runBeside("bind-source", starting(named), [
          "to-registry",
          OWNER,
          "--registry-token",
          writer,
        ]);
      expect((await move()).stderr).toStartWith("restore-unconfirmed: ");
      expect(await administer(["bind-source", "confirm", OWNER])).toMatchObject(
        { owner: OWNER, sources: [REPO] },
      );
      // The word of the operator starts nothing: the registry still decides.
      expect(await runningList(config.databasePath)).toMatchObject([
        { state: UNVERIFIED, bindings: "registry" },
      ]);
      expectSpawnExit(await move(), 0, "to-registry");
      expect(
        await administer(["bind-source", "confirm", OWNER], 1),
      ).toStartWith("not-found: ");
    }, starting(named));
  });
}, 60_000);
