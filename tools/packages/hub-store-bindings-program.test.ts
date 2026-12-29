// Scope: the installed Hub without a registry: one command binds a repository
// or a team in the Hub's own store, a restart keeps the binding, and a restore
// pauses its owner until the operator confirms that no other Hub serves it.
import { expect, test } from "bun:test";
import { copyFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { pullEvent, replied, REPO_ID } from "./hub-intake-fixture.ts";
import {
  LINEAR_READ_KEY,
  startStandInWorld,
  TEAM_ENG_ID,
  TEAM_ENG_KEY,
} from "./hub-linear-bind-source-fixture.ts";
import { withProgram } from "./hub-program-install.ts";
import { sendRequest } from "./hub-server-wire.ts";
import {
  CREDENTIALS,
  LINEAR_PARTITION,
  logIn,
  openSources,
  pullDelivery,
  readHub,
  REPO_PARTITION,
  sourcesConfig,
  teamDelivery,
  until,
  runningList,
  withoutRegistry,
} from "./hub-sources-fixture.ts";
import { LOCATION } from "./source-bindings/github-registry.ts";

const REPO = "example-owner/sample";
const TEAM = "team-1";
const REGISTRY = "example-owner/.jig-hub-authority";
/** The quarantine of a first start and of a restore. */
const HOLD_MS = 360_000;

const absent = (path: string) =>
  path === `repos/${REGISTRY}`
    ? Response.json({ message: "Not Found" }, { status: 404 })
    : undefined;

const partitions = (databasePath: string) =>
  readHub(databasePath, (db) =>
    db.query("SELECT p FROM partition_head").values().flat(),
  );

const deliver = async (
  webhooks: string,
  source: "github" | "linear",
  delivery: object,
) =>
  replied(
    await sendRequest(new URL(webhooks), {
      path: `/webhooks/${source}`,
      ...delivery,
    }),
  );

test("one command binds a repository without a registry, a restart keeps it, and a restore waits for the operator", async () => {
  await withProgram(async (program) => {
    const { cwd, config, clock, run, runBeside, serve, enrollment } = program;
    await using apis = await openSources(config.instanceId);
    apis.state.rest = absent;
    const { databasePath } = config;
    const overrides = { sources: withoutRegistry(cwd), ...logIn(config) };
    const start = { ...apis.start, overrides };
    const backup = join(dirname(databasePath), "backup.sqlite");
    run("provision", overrides);

    clock.set(-HOLD_MS);
    await serve(async ({ host, webhooks }) => {
      clock.set(0);
      const programs = enrollment(host, REPO);
      const { hostId } = await programs.join();
      const bindSource = (args: string[], code?: number) =>
        programs.administer(["bind-source", ...args], code);

      // Nothing is served, and the refusal names the command that changes it.
      expect(await bindSource(["list"])).toEqual([
        { source: REPO, state: "not-bound", bindings: "hub" },
        { source: TEAM, state: "not-bound", bindings: "hub" },
      ]);
      expect(await programs.administer(["dispatch", `${REPO}#12`], 1)).toBe(
        `not-bound: the repository is not bound to this Hub. Run: main.js bind-source <configuration> bind ${REPO}`,
      );
      expect((await deliver(webhooks, "github", pullDelivery())).status).toBe(
        401,
      );

      expect(await bindSource(["bind", "example-owner/unknown"], 1)).toBe(
        "not-found: the configuration names no such repository or team",
      );
      // A backup from before the first binding: the log still has it.
      run("backup", overrides, undefined, [backup]);
      const bound = { source: REPO, state: "served", authorityGeneration: 1 };
      expect(await bindSource(["bind", REPO])).toEqual({
        ...bound,
        note: expect.stringContaining("that this Hub's token cannot see"),
      });
      // A second command changes nothing.
      expect(await bindSource(["bind", REPO])).toEqual(bound);
      expect(await bindSource(["bind", TEAM])).toMatchObject({
        source: TEAM,
        state: "served",
      });
      expect(await bindSource(["list"])).toEqual([
        { source: REPO, state: "served", bindings: "hub" },
        { source: TEAM, state: "served", bindings: "hub" },
      ]);

      // Served at once, with no restart.
      expect(await deliver(webhooks, "github", pullDelivery())).toEqual({
        status: 202,
        result: "recorded",
      });
      expect(partitions(databasePath)).toContain(REPO_PARTITION);
      expect(partitions(databasePath)).toContain(LINEAR_PARTITION);
      expect(
        await programs.administer(["dispatch", `${REPO}#12`]),
      ).toMatchObject({ hostId });
      // Work is open, so the binding stays.
      expect(await bindSource(["remove", REPO], 1)).toStartWith("work-open: ");
      for (const wrong of [["bind"], ["confirm"], ["list", REPO]])
        expect(await bindSource(wrong, 1)).toContain(
          "expected bind-source <configuration> list",
        );
    }, start);

    // A restart needs no command, and no request for a registry.
    let looked = 0;
    apis.state.rest = (path) => {
      if (path === `repos/${REGISTRY}`) looked += 1;
      return absent(path);
    };
    await serve(async ({ host, webhooks }) => {
      expect(
        await enrollment(host, REPO).administer(["bind-source", "list"]),
      ).toMatchObject([{ state: "served" }, { state: "served" }]);
      expect(
        (await deliver(webhooks, "linear", teamDelivery())).status,
      ).toBeLessThan(300);
    }, start);
    expect(looked).toBe(0);

    for (const suffix of ["", "-wal", "-shm"])
      rmSync(databasePath + suffix, { force: true });
    copyFileSync(backup, databasePath);
    // GitHub is not needed: the store itself says who holds the sources.
    apis.state.rest = () => {
      looked += 1;
      return new Response("unavailable", { status: 503 });
    };
    const restored = await runBeside("restore", start);
    expectSpawnExit(restored, 0, "restore");
    expect(JSON.parse(restored.stdout)).toMatchObject({
      restored: {
        recoveryEpoch: 1,
        refusedSources: [],
        unconfirmedOwners: ["example-owner", "tracker-1"],
      },
    });
    expect(looked).toBe(0);

    clock.set(HOLD_MS + 1_000);
    const paused = { state: "restore-unconfirmed", bindings: "hub" };
    await serve(async ({ host, webhooks }) => {
      const programs = enrollment(host, REPO);
      const bindSource = (args: string[], code?: number) =>
        programs.administer(["bind-source", ...args], code);
      expect(await bindSource(["list"])).toEqual([
        { source: REPO, ...paused },
        { source: TEAM, ...paused },
      ]);
      expect((await deliver(webhooks, "github", pullDelivery())).status).toBe(
        503,
      );
      const refused = await programs.administer(["dispatch", `${REPO}#13`], 1);
      expect(refused).toStartWith("restore-unconfirmed: ");
      expect(refused).toContain(
        "main.js bind-source <configuration> confirm example-owner",
      );
      // Binding again is no confirmation.
      expect(await bindSource(["bind", REPO], 1)).toStartWith(
        "restore-unconfirmed: ",
      );

      expect(await bindSource(["confirm", "example-owner"])).toMatchObject({
        owner: "example-owner",
        sources: [REPO],
      });
      expect(await bindSource(["list"])).toEqual([
        { source: REPO, state: "served", bindings: "hub" },
        { source: TEAM, ...paused },
      ]);
      expect(
        (await deliver(webhooks, "github", pullDelivery())).status,
      ).toBeLessThan(300);
    }, start);

    // The confirmation counts for this restore, and for every start after it.
    const logs = await serve(async ({ host }) => {
      const { administer } = enrollment(host, REPO);
      expect(await administer(["bind-source", "list"])).toMatchObject([
        { state: "served" },
        paused,
      ]);
      // A binding ends without that word, and a second removal says that none is
      // left, which the list does not tell while the owner waits.
      await administer(["bind-source", "remove", TEAM]);
      expect(await administer(["bind-source", "remove", TEAM], 1)).toStartWith(
        "not-bound: ",
      );
    }, start);
    for (const credential of CREDENTIALS)
      expect(JSON.stringify([restored, logs])).not.toContain(credential);
  });
}, 120_000);

test("another Hub's pull request stops the repository until the operator confirms", async () => {
  await withProgram(async (program) => {
    const { cwd, config, clock, run, serve, enrollment } = program;
    await using apis = await openSources(config.instanceId);
    apis.state.rest = absent;
    const overrides = { sources: withoutRegistry(cwd), ...logIn(config) };
    run("provision", overrides);
    clock.set(-HOLD_MS);
    const served = { source: REPO, state: "served", bindings: "hub" };
    const logs = await serve(
      async ({ host, webhooks }) => {
        clock.set(0);
        const { administer } = enrollment(host, REPO);
        const bindSource = (args: string[], code?: number) =>
          administer(["bind-source", ...args], code);
        await bindSource(["bind", REPO]);
        const showing = async (hub: string) => {
          apis.state.pull = {
            createdAt: new Date(clock.now() + 60_000).toISOString(),
            headRefName: "jig/issue-12-1",
            headRepository: { databaseId: REPO_ID },
            body: `Says two.\n\n<!-- jig:publication ${"0".repeat(32)} -->\n<!-- jig:hub ${hub} -->`,
          };
          const reads = () =>
            apis.asked.filter((operation) => operation === "JigPull").length;
          const before = reads();
          expect(
            await deliver(
              webhooks,
              "github",
              pullDelivery(
                {
                  pull_request: {
                    ...pullEvent().pull_request,
                    updated_at: new Date(clock.now()).toISOString(),
                  },
                },
                undefined,
                `delivery-of-${hub}`,
              ),
            ),
          ).toMatchObject({ status: 202 });
          await until("a read of the pull request", () => reads() > before);
        };
        // This Hub's own mark says nothing new.
        await showing(config.instanceId);
        expect((await bindSource(["list"]))[0]).toEqual(served);
        clock.set(1_000);
        await showing("hub-b");
        let [seen] = await bindSource(["list"]);
        for (
          let looks = 0;
          looks < 100 && seen.state === "served";
          looks += 1
        ) {
          await Bun.sleep(100);
          [seen] = await bindSource(["list"]);
        }
        expect(seen).toEqual({
          ...served,
          state: "another-hub",
          otherHub: "hub-b",
        });

        const refused = await administer(["dispatch", `${REPO}#12`], 1);
        expect(refused).toStartWith("another-hub: ");
        expect(refused).toContain("confirm example-owner");
        expect(await bindSource(["bind", REPO], 1)).toStartWith(
          "another-hub: hub-b opened a pull request there.",
        );
        clock.set(120_000);
        await bindSource(["confirm", "example-owner"]);
        expect((await bindSource(["list"]))[0]).toEqual(served);
      },
      { ...apis.start, overrides },
    );
    expect(JSON.stringify(logs)).toContain("another-hub");
  });
}, 60_000);

test("a registry that is named, or that the owner keeps, is never passed over for the store", async () => {
  await withProgram(async (program) => {
    const { cwd, config, clock, run, serve, enrollment } = program;
    await using apis = await openSources(config.instanceId);
    apis.state.rest = absent;
    const { databasePath } = config;
    const named = sourcesConfig(cwd, apis.registry);
    const alone = withoutRegistry(cwd);
    const log = logIn(config);
    run("provision", { sources: alone, ...log });
    clock.set(-HOLD_MS);
    const withSources = (sources: object) => ({
      ...apis.start,
      overrides: { sources, ...log },
    });

    // Without a named registry, one that the owner keeps by convention counts.
    await serve(async ({ host }) => {
      clock.set(0);
      const bind = (code?: number) =>
        enrollment(host).administer(["bind-source", "bind", REPO], code);
      apis.state.rest = () =>
        Response.json({
          id: 5001,
          name: ".jig-hub-authority",
          owner: { id: Number(LOCATION.ownerId) },
          default_branch: "main",
        });
      expect(await bind(1)).toStartWith(`registry-in-use: ${REGISTRY}`);
      // One that cannot be read might be there.
      apis.state.rest = () => Response.json({}, { status: 403 });
      expect(await bind(1)).toStartWith("registry-unread: ");
      // This run saw one, so it did not become no registry at all.
      apis.state.rest = absent;
      expect(await bind(1)).toStartWith("registry-unread: ");
    }, withSources(alone));
    await serve(async ({ host }) => {
      expect(
        await enrollment(host).administer(["bind-source", "bind", REPO]),
      ).toMatchObject({ state: "served" });
    }, withSources(alone));

    // The store holds a binding now. The registry decides all the same.
    await serve(async ({ host }) => {
      const administer = enrollment(host).administer;
      expect(await runningList(databasePath)).toEqual([
        { source: REPO, state: "served", bindings: "registry" },
        { source: TEAM, state: "served", bindings: "registry" },
      ]);
      for (const verb of ["bind", "remove"])
        expect(await administer(["bind-source", verb, REPO], 1)).toStartWith(
          "registry-in-use: ",
        );
    }, withSources(named));
    await apis.moveRepository();
    await serve(async () => {
      expect(await runningList(databasePath)).toMatchObject([
        { state: "not-bound" },
        { state: "served" },
      ]);
    }, withSources(named));

    apis.state.registry = () =>
      Promise.resolve(new Response("unavailable", { status: 503 }));
    await serve(async ({ webhooks }) => {
      const list = await runningList(databasePath);
      expect(list).toMatchObject([
        { state: expect.stringContaining("authority-unverified") },
        { state: expect.stringContaining("authority-unverified") },
      ]);
      expect((await deliver(webhooks, "github", pullDelivery())).status).toBe(
        503,
      );
    }, withSources(named));
    apis.state.registry = () =>
      Promise.resolve(Response.json({ message: "Not Found" }, { status: 404 }));
    await serve(async () => {
      const [repository] = await runningList(databasePath);
      expect(repository?.state).toContain("authority-unverified");
    }, withSources(named));
    expect(partitions(databasePath)).toContain(REPO_PARTITION);
  });
}, 120_000);

test("a binding is removed once its work has ended, and can be made again", async () => {
  await withProgram(async (program) => {
    const { cwd, config, clock, run, serve, enrollment } = program;
    await using apis = await openSources(config.instanceId);
    apis.state.rest = absent;
    const overrides = { sources: withoutRegistry(cwd), ...logIn(config) };
    run("provision", overrides);
    clock.set(-HOLD_MS);
    await serve(
      async ({ host, webhooks }) => {
        clock.set(0);
        const bindSource = (args: string[], code?: number) =>
          enrollment(host).administer(["bind-source", ...args], code);
        expect(await bindSource(["remove", REPO], 1)).toStartWith("not-bound");
        await bindSource(["bind", REPO]);
        await until("the partitions", () =>
          partitions(config.databasePath).includes(REPO_PARTITION),
        );
        expect(await bindSource(["remove", REPO])).toEqual({
          source: REPO,
          state: "not-bound",
          authorityGeneration: 2,
        });
        expect((await deliver(webhooks, "github", pullDelivery())).status).toBe(
          401,
        );
        expect(await bindSource(["bind", REPO])).toMatchObject({
          state: "served",
          authorityGeneration: 3,
        });
      },
      { ...apis.start, overrides },
    );
  });
}, 60_000);

test("a team bound without a registry works for the repository it is mapped to, and for no other", async () => {
  await withProgram(async (program) => {
    const { cwd, config, clock, run, serve, enrollment } = program;
    await using apis = await openSources(config.instanceId);
    apis.state.rest = absent;
    const alone = withoutRegistry(cwd);
    const [first] = alone.github.repositories;
    const mappedTo = (repositoryId: string) => ({
      ...apis.start,
      overrides: {
        ...logIn(config),
        sources: {
          ...alone,
          github: {
            ...alone.github,
            repositories: [
              first,
              { ...first, name: "other", repositoryId: "1002" },
            ],
          },
          linear: {
            ...alone.linear,
            teamRepositories: { [TEAM]: repositoryId },
          },
        },
      },
    });
    const team = async (state: string) =>
      expect(await runningList(config.databasePath)).toContainEqual({
        source: TEAM,
        state,
        bindings: "hub",
      });
    run("provision", mappedTo("1001").overrides);
    clock.set(-HOLD_MS);
    await serve(async ({ host }) => {
      const bindSource = (args: string[], code?: number) =>
        enrollment(host).administer(["bind-source", ...args], code);
      expect(await bindSource(["bind", TEAM])).toMatchObject({
        state: "served",
      });
      await team("served");
      // An option of the registry's commands never writes to the store.
      expect(await bindSource(["remove", REPO, "--drained"], 1)).not.toContain(
        "not-bound",
      );
    }, mappedTo("1001"));

    await serve(async ({ host }) => {
      const bindSource = (args: string[], code?: number) =>
        enrollment(host).administer(["bind-source", ...args], code);
      await team("not-bound");
      expect(await bindSource(["bind", TEAM], 1)).toStartWith("target-changed");
      await bindSource(["remove", TEAM]);
      await bindSource(["bind", TEAM]);
      await team("served");
    }, mappedTo("1002"));
  });
}, 60_000);

test("a person confirms each repository of a team whose issues go to several, and a restart keeps them", async () => {
  await withProgram(async (program) => {
    const { cwd, config, clock, run, serve, enrollment } = program;
    await using apis = await openSources(config.instanceId);
    apis.state.rest = absent;
    const alone = withoutRegistry(cwd);
    const [first] = alone.github.repositories;
    const start = {
      ...apis.start,
      overrides: {
        ...logIn(config),
        sources: {
          ...alone,
          github: {
            ...alone.github,
            repositories: [
              first,
              { ...first, name: "other", repositoryId: "1002" },
            ],
          },
          linear: {
            ...alone.linear,
            teamRepositories: {
              [TEAM]: { byLabel: { sample: "1001", other: "1002" } },
            },
          },
        },
      },
    };
    const OTHER = "example-owner/other";
    const team = async (state: string, confirmed: readonly string[]) =>
      expect(await runningList(config.databasePath)).toContainEqual({
        source: TEAM,
        state,
        bindings: "hub",
        repositories: [REPO, OTHER].map((repository) => ({
          repository,
          confirmed: confirmed.includes(repository),
        })),
      } as never);
    /** The team's newest stored record that names a repository. */
    const record = () =>
      readHub(config.databasePath, (db) => {
        const [body] = db
          .query(
            "SELECT body FROM event_record WHERE body LIKE '%trackerBinding%' ORDER BY revision DESC LIMIT 1",
          )
          .values()
          .flat();
        return JSON.parse(String(body)).record;
      });
    run("provision", start.overrides);
    clock.set(-HOLD_MS);
    await serve(async ({ host }) => {
      const bindSource = (args: string[], code?: number) =>
        enrollment(host).administer(["bind-source", ...args], code);
      // No repository is confirmed without being named.
      const unnamed = await bindSource(["bind", TEAM], 1);
      expect(unnamed).toStartWith("repository-required");
      expect(unnamed).toContain(OTHER);
      expect(
        await bindSource(["bind", TEAM, "example-owner/third"], 1),
      ).toStartWith("repository-not-mapped");
      await team("not-bound", []);

      await bindSource(["bind", TEAM, REPO]);
      await team("served", [REPO]);
      expect(record()).toMatchObject({ schemaVersion: 1 });
      await bindSource(["bind", TEAM, REPO]);
      expect(record()).toMatchObject({ authorityGeneration: 1 });

      await bindSource(["bind", TEAM, OTHER]);
      await team("served", [REPO, OTHER]);
      expect(record()).toMatchObject({
        schemaVersion: 2,
        authorityGeneration: 2,
        trackerBinding: {
          targetRepository: { repoId: "1001" },
          moreRepositories: [{ repoId: "1002" }],
        },
      });
    }, start);
    await serve(async ({ host }) => {
      const bindSource = (...args: string[]) =>
        enrollment(host).administer(["bind-source", ...args]);
      await team("served", [REPO, OTHER]);
      await bindSource("remove", TEAM);
      await team("not-bound", []);
      // A team bound again starts with the repository that is named now.
      await bindSource("bind", TEAM, OTHER);
      await team("served", [OTHER]);
      expect(record()).toMatchObject({ schemaVersion: 1 });
    }, start);
  });
}, 60_000);

test("a team bound without a registry is checked against Linear by asking the running Hub", async () => {
  await withProgram(async (program) => {
    const { cwd, config, clock, run, runBeside, serve, enrollment } = program;
    await using apis = await openSources(config.instanceId);
    await using workspace = startStandInWorld();
    apis.state.rest = absent;
    const { linear, ...others } = withoutRegistry(cwd);
    const tokenFile = join(cwd, "linear-read-token");
    writeFileSync(tokenFile, `${LINEAR_READ_KEY}\n`, { mode: 0o600 });
    const sources = {
      ...others,
      linear: {
        ...linear,
        tokenFile,
        teamIds: [TEAM_ENG_ID],
        teamRepositories: { [TEAM_ENG_ID]: String(REPO_ID) },
        pickupLabel: "ready-for-hub",
      },
    };
    const start = { ...apis.start, overrides: { sources, ...logIn(config) } };
    run("provision", start.overrides);
    const check = () =>
      runBeside(
        "bind-source",
        { ...start, env: { JIG_TEST_SOURCES_URL: workspace.url } },
        ["check", TEAM_ENG_KEY, "--json"],
      );
    const checked = async () => {
      const ended = await check();
      expectSpawnExit(ended, 0, "bind-source check");
      expect(ended.stdout + ended.stderr).not.toContain(LINEAR_READ_KEY);
      return JSON.parse(ended.stdout).binding;
    };
    const stopped = await check();
    expectSpawnExit(stopped, 1, "bind-source check without a Hub");
    expect(stopped.stderr).toStartWith("hub-unreachable: ");

    clock.set(-HOLD_MS);
    await serve(async ({ host }) => {
      clock.set(0);
      const bindSource = (...args: string[]) =>
        enrollment(host).administer(["bind-source", ...args]);
      const none = {
        mode: "unmanaged",
        authorityGeneration: 0,
        boundToThisHub: false,
      };
      expect(await checked()).toMatchObject({ team: none, repository: none });
      await bindSource("bind", REPO);
      await bindSource("bind", TEAM_ENG_ID);
      const bound = {
        mode: "managed",
        pinnedInstanceId: config.instanceId,
        authorityGeneration: 1,
        boundToThisHub: true,
      };
      expect(await checked()).toMatchObject({ team: bound, repository: bound });
    }, start);

    // The team was bound for another repository than it is mapped to now.
    const other = sources.github.repositories.map((repository) => ({
      ...repository,
      name: "other",
      repositoryId: "1002",
    }));
    const moved = {
      ...sources,
      github: {
        ...sources.github,
        repositories: [...sources.github.repositories, ...other],
      },
      linear: {
        ...sources.linear,
        teamRepositories: { [TEAM_ENG_ID]: "1002" },
      },
    };
    start.overrides = { sources: moved, ...logIn(config) };
    await serve(async () => {
      const drifted = await check();
      expectSpawnExit(drifted, 1, "bind-source check of a changed mapping");
      expect(drifted.stderr).toContain(`remove ${TEAM_ENG_ID} && bind-source`);
      expect(drifted.stderr).not.toContain("--drained");
    }, start);
  });
}, 60_000);
