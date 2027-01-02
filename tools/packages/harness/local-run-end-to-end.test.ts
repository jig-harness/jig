// The real harness program, compiled and installed outside this repository
// with a clean home, starting skills with no hub, no dispatcher and no
// marketplace: an unmanaged checkout's skill starts, for a person and for
// another skill; and whatever cannot be proven unmanaged starts nothing and
// writes nothing. GitHub is the suite's fake behind the public API's own
// name, and PATH leads only to programs that record being run.
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  LAUNCH_PROOF,
  launchProof,
} from "../../../packages/harness/src/local/launch-proof.ts";
import { git } from "../../plugin/artifact.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  recordText,
  unmanagedRecordText,
} from "../../../packages/hub/src/core/source-bindings/__tests__/fixtures.ts";
import {
  APP,
  Estate,
  PERSON,
  records,
  UNMANAGED,
  NAMED,
  NO_REGISTRY,
} from "./github-estate.ts";
import { type PublicGitHub, startPublicGitHub } from "./public-github.ts";
import { agentEvent, agentLog, isAlive, planAgent } from "./session.ts";
import {
  FORGE_HOST,
  type Home,
  homeEnv,
  installInto,
  type Ran,
  runProgram,
  startSuite,
  type Suite,
} from "./suite.ts";

const PLUGIN = join(import.meta.dir, "..", "..", "..", "plugin");
const SLOW = 60_000;
const SLUG = `${APP.owner}/${APP.name}`;
const ORIGIN = `https://github.com/${SLUG}.git`;

/** Environment variables of one run. */
type Env = Record<string, string>;

describe.skipIf(
  skipsOnWindows(
    "process-lifecycle",
    "the agent runs in a POSIX process group and the fixtures are shell scripts",
  ),
)("jig run without a hub", () => {
  let suite: Suite;
  let github: PublicGitHub;
  let estate: Estate;
  let installed: Home;
  let checkout: string;
  /** The suite's release with both tools in its lockfile. */
  let release: string;

  beforeAll(async () => {
    suite = await startSuite();
    // The estate is another one for every test.
    github = await startPublicGitHub(suite.scratch, (url, init) =>
      estate.fake.fetch(url, init),
    );
    checkout = clone("app");
    release = suite.release;
    const made = await installInto(suite, "person", release, {
      tools: ["codex", "claude-code"],
      forge: "github.com=https://api.github.com",
    });
    expectSpawnExit(made.ran, 0, "jig install");
    installed = made;
  }, SLOW);
  afterAll(() => {
    github?.stop();
    suite?.stop();
  });
  beforeEach(() => {
    estate = new Estate();
    github.asked.length = 0;
    planAgent(suite, { exitCode: 0 });
    stateRegistries(NAMED());
  });

  /** An empty checkout whose remote is `origin`. */
  function clone(name: string, origin = ORIGIN): string {
    const dir = join(suite.scratch, "checkouts", name);
    mkdirSync(dir, { recursive: true });
    git(dir, ["init", "-q"]);
    git(dir, ["remote", "add", "origin", origin]);
    return dir;
  }

  const registriesFile = (): string =>
    join(dirname(installed.recordFile), "registries.json");
  const stateRegistries = (value: unknown): void =>
    writeFileSync(registriesFile(), JSON.stringify(value), { mode: 0o600 });

  /** Runs the installed program in a checkout with the person's token. */
  const jig = (
    args: string[],
    { cwd = checkout, env = {}, input = "", home = installed } = {} as {
      cwd?: string;
      env?: Env;
      input?: string;
      home?: Home;
    },
  ): Promise<Ran> =>
    runProgram(home.record().harness.path, args, {
      cwd,
      env: homeEnv(suite, home.home, {
        GH_TOKEN: PERSON,
        ...github.env,
        ...env,
      }),
      input,
    });

  /** The run was refused before any agent, any program on PATH and any write. */
  const expectRefused = (ran: Ran, exitCode: number, reason: string): void => {
    expectSpawnExit(ran, exitCode, reason);
    expect(ran.stderr).toContain(reason);
    expect(agentLog(suite)).toEqual([]);
    expect(existsSync(join(suite.decoys, "ran.log"))).toBe(false);
    expectOnlyReads();
  };

  /** GitHub knew every request, and none of them could change anything. */
  const expectOnlyReads = (): void => {
    expect(estate.fake.defects).toEqual([]);
    const writes = estate.fake.requests.filter(
      ({ method, operation, body }) =>
        method !== "GET" &&
        (operation === null || /^\s*mutation\b/.test(String(body.query))),
    );
    expect(writes).toEqual([]);
  };

  /** Who the machine's cost ledger says sent requests, from the person's own state folder. */
  const recordedCallers = (): unknown[] => {
    const file = ".local/state/jig/tracker/budget.sqlite";
    const ledger = new Database(join(installed.home, file), { readonly: true });
    try {
      return ledger
        .query(
          "SELECT DISTINCT caller FROM outbound_cost WHERE system = 'github'",
        )
        .all();
    } finally {
      ledger.close();
    }
  };

  const request = (edit: Record<string, unknown> = {}) => ({
    schema: "jig-local-request/v1",
    id: "r1",
    workflow: "followup",
    args: ["7"],
    cwd: checkout,
    ...edit,
  });

  describe("an unmanaged checkout", () => {
    beforeEach(async () => {
      estate.registry(await records(UNMANAGED));
    });

    test("starts the skill with the person's own credentials and only reads before it", async () => {
      const ran = await jig(["run", "do-item", "#12"]);
      expectSpawnExit(ran, 0, "jig run do-item");
      const [started] = agentLog(suite);
      expect(started?.args).toEqual([
        "-p",
        "--plugin-dir",
        suite.pluginRoot,
        "/jig:do-item #12",
      ]);
      expect(started?.cwd).toBe(checkout);
      expect(started?.env).toMatchObject({ GH_TOKEN: PERSON });
      // What a script the tool starts later is held to.
      const proof = launchProof(
        (started?.env as Env | undefined)?.[LAUNCH_PROOF],
      );
      expect(proof).toMatchObject({
        ok: true,
        value: {
          repositories: [{ id: APP.id, owner: APP.owner, name: APP.name }],
        },
      });
      expect(estate.fake.requests.length).toBeGreaterThan(0);
      expectOnlyReads();
      expect(new Set(github.asked)).toEqual(new Set(["api.github.com:443"]));
      expect(recordedCallers()).toEqual([{ caller: "harness/local-run" }]);
      expect(existsSync(join(suite.decoys, "ran.log"))).toBe(false);
    });

    test("starts through the plugin's launcher", async () => {
      const ran = await runProgram(
        process.execPath,
        [
          "--no-env-file",
          `--config=${join(PLUGIN, "runtime/bunfig.toml")}`,
          join(PLUGIN, "runtime/standalone-harness.ts"),
          ...["--operation", "local.unmanaged.run", "--"],
          ...["run", "do-item", "#12"],
        ],
        {
          cwd: checkout,
          env: homeEnv(suite, installed.home, {
            GH_TOKEN: PERSON,
            ...github.env,
          }),
        },
      );
      expectSpawnExit(ran, 0, "the launcher's jig run");
      expect(agentLog(suite)[0]?.args).toContain("/jig:do-item #12");
    });

    test("ends a run at its deadline, the tool and what it left behind with it", async () => {
      planAgent(suite, { stays: "until killed", leaves: "a marked process" });
      const ran = await jig(["run", "--request"], {
        input: `${JSON.stringify(request({ deadlineSeconds: 1 }))}\n`,
      });
      expectSpawnExit(ran, 1, "a run past its deadline");
      expect(JSON.parse(ran.stdout)).toMatchObject({
        id: "r1",
        ok: false,
        code: "deadline-passed",
      });
      const [started, left] = agentLog(suite);
      expect(isAlive(started?.pid)).toBe(false);
      expect(isAlive(left?.pid)).toBe(false);
    });

    test("ends a run that is sent an interrupt directly, the tool and what it left behind with it", async () => {
      planAgent(suite, { stays: "until killed", leaves: "a marked process" });
      const child = Bun.spawn(
        [installed.record().harness.path, "run", "--request"],
        {
          cwd: checkout,
          env: homeEnv(suite, installed.home, {
            GH_TOKEN: PERSON,
            ...github.env,
          }),
          stdin: new Blob([`${JSON.stringify(request())}\n`]),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      await agentEvent(suite, "staying");
      child.kill("SIGINT");
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expectSpawnExit({ exitCode, stdout, stderr }, 1, "an interrupted run");
      expect(JSON.parse(stdout)).toMatchObject({ id: "r1", ok: false });
      const [started, left] = agentLog(suite);
      expect(isAlive(started?.pid)).toBe(false);
      expect(isAlive(left?.pid)).toBe(false);
    });

    test("answers an interrupt as it answers a terminate, so a nested run can end its own tool", async () => {
      planAgent(suite, { stays: "until signalled" });
      const child = Bun.spawn(
        [installed.record().harness.path, "run", "--request"],
        {
          cwd: checkout,
          env: homeEnv(suite, installed.home, {
            GH_TOKEN: PERSON,
            ...github.env,
          }),
          stdin: new Blob([`${JSON.stringify(request())}\n`]),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      await agentEvent(suite, "staying");
      child.kill("SIGINT");
      await agentEvent(suite, "asked to end");
      await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
    });

    test("leaves what a tool that ended by itself armed", async () => {
      planAgent(suite, { leaves: "a marked process" });
      // What the tool left holds its standard error, so none is read.
      const child = Bun.spawn(
        [installed.record().harness.path, "run", "--request"],
        {
          cwd: checkout,
          env: homeEnv(suite, installed.home, {
            GH_TOKEN: PERSON,
            ...github.env,
          }),
          stdin: new Blob([`${JSON.stringify(request())}\n`]),
          stdout: "pipe",
          stderr: "ignore",
        },
      );
      expectSpawnExit(
        { exitCode: await child.exited, stdout: "", stderr: "" },
        0,
        "a run that ended by itself",
      );
      const left = Number(agentLog(suite)[1]?.pid);
      expect(isAlive(left)).toBe(true);
      process.kill(left, "SIGKILL");
    });

    test("gives another skill one JSON answer, and keeps the tool's output off standard output", async () => {
      planAgent(suite, { exitCode: 3, stdout: "words for a person\n" });
      const ran = await jig(["run", "--request"], {
        input: `${JSON.stringify(request())}\n`,
      });
      expectSpawnExit(ran, 1, "jig run --request");
      expect(ran.stdout).toBe(
        `${JSON.stringify({ schema: "jig-local-result/v1", id: "r1", ok: true, tool: "claude-code", exitCode: 3 })}\n`,
      );
      expect(ran.stderr).toContain("words for a person");
      expect(agentLog(suite)[0]?.args).toContain(
        "/jig:followup https://github.com/acme/app/pull/7",
      );
    });

    test("answers a request that is not one with why", async () => {
      for (const input of [
        JSON.stringify(request({ force: true })),
        "",
        `${JSON.stringify(request())}\n${JSON.stringify(request())}`,
      ]) {
        const ran = await jig(["run", "--request"], { input: `${input}\n` });
        expectRefused(ran, 2, "jig: invalid-request: ");
        expect(JSON.parse(ran.stdout)).toMatchObject({
          schema: "jig-local-result/v1",
          id: null,
          ok: false,
          code: "invalid-request",
        });
      }
    });

    test("does not start Codex, which cannot be held to the installed plugin", async () => {
      expectRefused(
        await jig(["run", "--tool", "codex", "do-item", "#12"]),
        1,
        "jig: effect-forbidden: codex skill runs are refused",
      );
      expect(estate.fake.requests).toEqual([]);
      const only = await installInto(suite, "codex-only", suite.release, {
        tools: ["codex"],
        forge: "github.com=https://api.github.com",
      });
      expectSpawnExit(only.ran, 0, "jig install");
      expectRefused(
        await jig(["run", "do-item", "#12"], { home: only }),
        1,
        "jig: effect-forbidden: codex skill runs are refused",
      );
    });

    test("does not start inside a managed worker", async () => {
      expectRefused(
        await jig(["run", "do-item", "12"], {
          env: { JIG_MANAGED_WORKER: "1" },
        }),
        1,
        "jig: effect-forbidden: ",
      );
      expect(estate.fake.requests).toEqual([]);
    });

    test.each([
      ["GH_REPO", "other/managed"],
      ["GH_HOST", "other.example"],
      ["GIT_CONFIG", "/srv/other/gitconfig"],
      ["DRIVE_PR_WORKTREE", "/srv/other"],
      ["JIG_GITHUB_API_URL", "https://other.example/api/v3"],
      ["JIG_GITHUB_GRAPHQL_URL", "https://other.example/api/graphql"],
    ])("does not start with %s, which leads elsewhere", async (name, value) => {
      expectRefused(
        await jig(["run", "do-item", "fix it"], { env: { [name]: value } }),
        1,
        `jig: authority-unverified: ${name} is set`,
      );
      expect(github.asked).toEqual([]);
    });

    test("does not hand on a variable that loads code", async () => {
      const ran = await jig(["run", "do-item", "fix it"], {
        env: { BUN_INSTALL: "/opt/bun" },
      });
      expectSpawnExit(ran, 0, "jig run do-item");
      expect(agentLog(suite)[0]?.env).not.toHaveProperty("BUN_INSTALL");
    });

    test("gives its credential to nobody who cannot prove to be GitHub", async () => {
      const { NODE_EXTRA_CA_CERTS: _, ...untrusted } = github.env;
      const ran = await runProgram(
        installed.record().harness.path,
        ["run", "do-item", "12"],
        {
          cwd: checkout,
          env: homeEnv(suite, installed.home, {
            GH_TOKEN: PERSON,
            NODE_TLS_REJECT_UNAUTHORIZED: "0",
            ...untrusted,
          }),
        },
      );
      expectRefused(ran, 1, "jig: authority-unverified: ");
      expect(estate.fake.requests).toEqual([]);
    });
  });

  describe("what cannot be proven unmanaged is refused", () => {
    test("a fresh clone of a managed repository whose own policy was reverted", async () => {
      estate.registry(await records({}));
      const source = clone("reverted-source");
      const commit = (policy: string, message: string): void => {
        writeFileSync(join(source, "policy.yaml"), policy);
        git(source, ["add", "policy.yaml"]);
        git(source, [
          ...["-c", "user.name=t", "-c", "user.email=t@example.com"],
          ...["commit", "-q", "-m", message],
        ]);
      };
      commit("hub: none\n", "before the hub");
      commit("hub: hub-a\n", "enroll");
      commit("hub: none\n", "revert the enrollment");
      const fresh = join(suite.scratch, "checkouts", "reverted");
      git(suite.scratch, ["clone", "-q", source, fresh]);
      git(fresh, ["remote", "set-url", "origin", ORIGIN]);
      const refused = `jig: authority-unverified: github.com/${SLUG}: it is managed by a hub`;
      expectRefused(
        await jig(["run", "drive-pr", "7"], { cwd: fresh }),
        1,
        refused,
      );
      const ran = await jig(["run", "--request"], {
        input: `${JSON.stringify(request({ cwd: fresh }))}\n`,
      });
      expectRefused(ran, 1, refused);
      expect(JSON.parse(ran.stdout)).toMatchObject({
        id: "r1",
        ok: false,
        code: "authority-unverified",
      });
    });

    test("a checkout on a machine whose operator has not said where registries are", async () => {
      estate.registry(await records(UNMANAGED));
      rmSync(registriesFile());
      expectRefused(
        await jig(["run", "do-item", "12"]),
        1,
        "registries.json does not exist",
      );
      const elsewhere = {
        forgeId: "GitHub.com",
        owner: "acme",
        ownerId: "9001",
        repository: "hub-records",
        repositoryId: "5005",
        branch: "main",
      };
      for (const [registry, reason] of [
        [{ owner: "acme" }, "registries.json: "],
        [elsewhere, 'forgeId "GitHub.com" is not github.com'],
      ] as const) {
        stateRegistries({ registries: [registry] });
        expectRefused(await jig(["run", "do-item", "12"]), 1, reason);
      }
      stateRegistries(NAMED());
      expectSpawnExit(await jig(["run", "do-item", "12"]), 0, "jig run");
    });

    test.each(["Organization", "User"] as const)(
      "a first setup with no registry anywhere, until the operator says so of the owner (%s)",
      async (ownerType) => {
        estate = new Estate({ ownerType });
        const entry = JSON.stringify(NO_REGISTRY);
        stateRegistries({ registries: [] });
        expectRefused(
          await jig(["run", "do-item", "12"]),
          1,
          `only if nobody runs a hub for it, state that by adding ${entry} to "ownersWithoutRegistry"`,
        );
        stateRegistries({
          registries: [],
          ownersWithoutRegistry: [JSON.parse(entry)],
        });
        expectSpawnExit(await jig(["run", "do-item", "12"]), 0, "jig run");
      },
    );

    test("a run with no credential to ask with", async () => {
      expectRefused(
        await jig(["run", "do-item", "12"], { env: { GH_TOKEN: "" } }),
        1,
        "there is no GitHub credential to ask with",
      );
      expectRefused(
        await jig(["run", "do-item", "12"], { env: { GH_TOKEN: "a b" } }),
        1,
        "GH_TOKEN is set, but to nothing that can be a token",
      );
    });

    test("a checkout that changed while it was being proven", async () => {
      estate.registry(await records(UNMANAGED));
      const moving = clone("moving");
      estate.answers.set(`repos/${SLUG}/properties/values`, () => {
        git(moving, ["remote", "set-url", "origin", `${ORIGIN}-managed`]);
        return Response.json([]);
      });
      expectRefused(
        await jig(["run", "do-item", "12"], { cwd: moving }),
        1,
        "changed while it was being proven",
      );
    });

    test("a checkout that changed while it was being proven again", async () => {
      estate.registry(await records(UNMANAGED));
      const moving = clone("moving-late");
      let proofs = 0;
      estate.answers.set(`repos/${SLUG}/properties/values`, () => {
        proofs += 1;
        if (proofs === 2)
          git(moving, ["remote", "set-url", "origin", `${ORIGIN}-managed`]);
        return Response.json([]);
      });
      expectRefused(
        await jig(["run", "do-item", "12"], { cwd: moving }),
        1,
        "changed while it was being proven again",
      );
    });

    test("a run that is asked to stop while its work is being proven", async () => {
      estate.registry(await records(UNMANAGED));
      const { promise: reading, resolve: isReading } =
        Promise.withResolvers<void>();
      estate.fake.hook = () => {
        isReading();
        return Promise.withResolvers<Response>().promise;
      };
      const child = Bun.spawn(
        [installed.record().harness.path, "run", "--request"],
        {
          cwd: checkout,
          env: homeEnv(suite, installed.home, {
            GH_TOKEN: PERSON,
            ...github.env,
          }),
          stdin: new Blob([`${JSON.stringify(request())}\n`]),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      await reading;
      child.kill("SIGTERM");
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expectRefused(
        { exitCode, stdout, stderr },
        1,
        "a stop signal cancelled the request",
      );
      expect(JSON.parse(stdout)).toMatchObject({ id: "r1", ok: false });
    });

    test("what GitHub shows of a repository changing between the proof and the start", async () => {
      estate.registry(await records(UNMANAGED));
      let reads = 0;
      estate.answers.set(`repos/${SLUG}`, () => {
        reads += 1;
        return Response.json({
          id: APP.id,
          name: APP.name,
          owner: { login: APP.owner, id: 9001, type: "Organization" },
          default_branch: reads === 1 ? "main" : "trunk",
          fork: false,
        });
      });
      expectRefused(
        await jig(["run", "do-item", "12"]),
        1,
        "changed while it was being proven",
      );
      expect(reads).toBe(2);
    });

    test("a checkout on another forge, which is sent no credential", async () => {
      const elsewhere = clone(
        "elsewhere",
        `https://${FORGE_HOST}/acme/app.git`,
      );
      expectRefused(
        await jig(["run", "do-item", "12"], { cwd: elsewhere }),
        1,
        `jig: authority-unverified: ${FORGE_HOST}/acme/app: `,
      );
      expect(github.asked).toEqual([]);
    });

    test("an installation whose record gives GitHub another address", async () => {
      const home = await installInto(suite, "redirected", release, {
        tools: ["claude-code"],
        forge: `github.com=${suite.forge.apiBase}`,
      });
      expectSpawnExit(home.ran, 0, "jig install");
      writeFileSync(
        join(dirname(home.recordFile), "registries.json"),
        JSON.stringify(NAMED()),
        { mode: 0o600 },
      );
      expectRefused(
        await jig(["run", "do-item", "12"], { home }),
        1,
        "does not name https://api.github.com for github.com",
      );
      expect(suite.forge.requests).toEqual([]);
      expect(github.asked).toEqual([]);
    });

    test("a repository the arguments name", async () => {
      estate.registry(await records(UNMANAGED));
      for (const argument of [
        "https://github.com/acme/hidden/pull/3",
        "look at acme/hidden#3 first",
        "--repo=acme/hidden",
      ])
        expectRefused(
          await jig(["run", "do-item", argument]),
          1,
          "jig: authority-unverified: github.com/acme/hidden: ",
        );
      expectRefused(
        await jig(["run", "do-item", "https://tracker.example/7"]),
        1,
        "names no repository on a forge",
      );
    });

    test("a pull request named in a form that is not one of the few refuses before the start", async () => {
      estate.registry(await records(UNMANAGED));
      for (const target of ["PR#3", "pr:3", "//pull/3", "3 4", "fix it"])
        expectRefused(
          await jig(["run", "drive-pr", ...target.split(" ")]),
          2,
          "owner/repo#N",
        );
    });

    test("a tracker or a repository the configuration names", async () => {
      estate.registry(await records(UNMANAGED));
      const configured = (name: string, config: string): string => {
        const dir = clone(name);
        mkdirSync(join(dir, ".config"));
        writeFileSync(join(dir, ".config", "jig.yaml"), config);
        return dir;
      };
      for (const [name, config, reason] of [
        [
          "issues-elsewhere",
          "issue_tracker:\n  adapter: github\n  github:\n    repository: acme/hidden\n",
          "github.com/acme/hidden: ",
        ],
        [
          "other-tracker",
          "issue_tracker:\n  adapter: linear\n  team: APP\n",
          "the configured issue tracker is not GitHub Issues",
        ],
      ] as const)
        expectRefused(
          await jig(["run", "do-item", "12"], {
            cwd: configured(name, config),
          }),
          1,
          `jig: authority-unverified: ${reason}`,
        );
    });

    test("a drive-pr pull request whose head configuration names a managed repository", async () => {
      estate.repository("managed-issues", 1002);
      const base = await records(UNMANAGED);
      estate.registry([
        ...base.slice(0, -1),
        {
          ...(base.at(-1) ?? {}),
          "repos/1002.json": recordText({}),
        },
      ]);
      estate.headFiles.set(7, {
        ".config/jig.yaml":
          "issue_tracker:\n  adapter: github\n  github:\n    repository: acme/managed-issues\n",
      });
      const refused =
        "jig: authority-unverified: github.com/acme/managed-issues: it is managed by a hub";
      expectRefused(await jig(["run", "drive-pr", "7"]), 1, refused);
      const ran = await jig(["run", "--request"], {
        input: `${JSON.stringify(request({ workflow: "drive-pr", args: ["7"] }))}\n`,
      });
      expectRefused(ran, 1, refused);
      expect(JSON.parse(ran.stdout)).toMatchObject({
        id: "r1",
        ok: false,
        code: "authority-unverified",
      });
    });

    test("a drive-pr pull request whose head configuration names an unmanaged repository starts with both start and head targets in the launch proof", async () => {
      estate.repository("start-issues", 1002);
      estate.repository("head-issues", 1003);
      // GitHub cannot show transfer history: each target needs its own record.
      estate.registry(
        (await records(UNMANAGED)).map((tree) => ({
          ...tree,
          "repos/1002.json": unmanagedRecordText(),
          "repos/1003.json": unmanagedRecordText(),
        })),
      );
      const start = clone("drive-pr-start-config");
      mkdirSync(join(start, ".config"));
      writeFileSync(
        join(start, ".config", "jig.yaml"),
        "issue_tracker:\n  adapter: github\n  github:\n    repository: acme/start-issues\n",
      );
      estate.headFiles.set(7, {
        ".config/jig.yaml":
          "issue_tracker:\n  adapter: github\n  github:\n    repository: acme/head-issues\n",
      });
      const ran = await jig(["run", "drive-pr", "7"], { cwd: start });
      expectSpawnExit(ran, 0, "jig run drive-pr");
      const [started] = agentLog(suite);
      const proof = launchProof(
        (started?.env as Env | undefined)?.[LAUNCH_PROOF],
      );
      expect(proof.ok).toBe(true);
      if (proof.ok)
        expect(
          proof.value?.repositories.map(
            ({ owner, name }) => `${owner}/${name}`,
          ),
        ).toEqual(["acme/app", "acme/start-issues", "acme/head-issues"]);
      expectOnlyReads();
    });
  });
});
