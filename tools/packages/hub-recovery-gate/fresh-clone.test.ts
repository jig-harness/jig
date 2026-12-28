// The joined proof that a fresh clone cannot write to a repository a hub
// manages: the binding is written by the hub's own service and read by the
// compiled, installed harness, with GitHub the only thing that is faked.
// A clone whose policy is reverted first does its work while the registry is
// silent, so its later refusal has the binding as its one cause.
//
// A managed work order made by hand is not tried here: the suite in
// `../harness/end-to-end.test.ts` sends one before any handshake and one after
// a handshake that is not managed, and both are refused.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { LAUNCH_PROOF } from "../../../packages/harness/src/local/launch-proof.ts";
import { createSystemClock } from "../../../packages/hub/src/adapters/system-clock.ts";
import type { LogInput } from "../../../packages/hub/src/core/log-record.ts";
import { verifyBindings } from "../../../packages/hub/src/program/restore-bindings.ts";
import { readSources } from "../../../packages/hub/src/program/sources-config.ts";
import { git } from "../../plugin/artifact.ts";
import { APP, OWNER, PERSON, REGISTRY } from "../harness/github-estate.ts";
import { Desk, MERGED, servesOrigin, SLUG } from "../harness/local-scripts.ts";
import { agentLog, planAgent } from "../harness/session.ts";
import {
  type Home,
  installInto,
  type Ran,
  runProgram,
  startSuite,
  type Suite,
} from "../harness/suite.ts";
import { seed } from "../source-bindings/github-registry.ts";
import {
  BoundRepository,
  HUB,
  type Kept,
  statement,
} from "./bound-repository.ts";

const SLOW = 60_000;
const ORIGIN = `https://github.com/${SLUG}.git`;
const POLICY = join(".config", "jig.yaml");
const MANAGED = "it is managed by a hub";
/** What the harness answers when the person's file is silent about the owner. */
const UNSAID = "which is not searched for; ask whoever runs a hub for";
const IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@example.com"];

type Env = Record<string, string>;

const DRIVE = ["run", "drive-pr", "7"];
const FOLLOWUP_CLAIM = [
  ...["skill", "followup", "marker", "claim", MERGED],
  ...["--repo", SLUG],
];
/** Work that publishes: two runs of a skill, and two scripts of one. */
const WRITES = [
  DRIVE,
  ["run", "do-item", "#5"],
  FOLLOWUP_CLAIM,
  ["skill", "do-item", "tracker", "claim", "#5"],
];

/** Someone's new clone of the repository, on a machine of their own. */
interface Clone {
  readonly dir: string;
  readonly home: Home;
}

describe.skipIf(
  skipsOnWindows(
    "process-lifecycle",
    "the agent runs in a POSIX process group and the fixtures are shell scripts",
  ),
)("a fresh clone of a repository a hub manages", () => {
  let suite: Suite;
  let desk: Desk;
  let upstream: string;
  /** The commit before the repository's policy named the hub. */
  let before: string;
  let home: Home;
  /** Another installation of the same person, which names no registry. */
  let spare: Home;
  let made = 0;

  beforeAll(async () => {
    desk = new Desk();
    await desk.open();
    suite = await startSuite();
    home = await machine("person");
    spare = await machine("spare");
    stateRegistries(spare, { registries: [] });
    await desk.prepare({});
    upstream = enrolled(desk.checkout);
  }, SLOW);
  afterAll(() => {
    desk?.close();
    suite?.stop();
  });

  test("installed commands use the desk's temporary directory", () => {
    expect(desk.env(home.home).TMPDIR).toBe(desk.scratch);
  });

  /** A clean home with the release installed. */
  async function machine(name: string): Promise<Home> {
    const installed = await installInto(suite, name, suite.release, {
      forge: "github.com=https://api.github.com",
    });
    expectSpawnExit(installed.ran, 0, "jig install");
    return installed;
  }

  const stateRegistries = (at: Home, value: unknown): void =>
    writeFileSync(
      join(dirname(at.recordFile), "registries.json"),
      JSON.stringify(value),
      { mode: 0o600 },
    );

  /** The shared repository: its policy names the hub, its `before-hub` branch is older than that. */
  function enrolled(checkout: string): string {
    git(checkout, ["checkout", "-q", "main"]);
    before = git(checkout, ["rev-parse", "HEAD"]).trim();
    const policy = join(checkout, POLICY);
    writeFileSync(policy, `${readFileSync(policy, "utf8")}hub: ${HUB}\n`);
    git(checkout, [...IDENTITY, "commit", "-q", "-am", "enroll in the hub"]);
    const bare = join(suite.scratch, "upstream.git");
    git(suite.scratch, ["init", "-q", "--bare", "-b", "main", bare]);
    const refs = ["main", `${before}:refs/heads/before-hub`];
    git(checkout, ["push", "-q", bare, ...refs]);
    return bare;
  }

  function cloned(at: Home = home): Clone {
    const dir = join(suite.scratch, "clones", `c${made++}`);
    git(suite.scratch, ["clone", "-q", upstream, dir]);
    git(dir, ["remote", "set-url", "origin", ORIGIN]);
    servesOrigin(dir, upstream);
    return { dir, home: at };
  }

  /** A quiet forge and tracker that show `repository`, and an agent that has not run. */
  async function open(repository: BoundRepository): Promise<void> {
    await desk.prepare({});
    desk.estate = repository.estate;
    repository.estate.fake.requests.length = 0;
    planAgent(suite, { exitCode: 0 });
  }

  const jig = (clone: Clone, args: string[], env: Env = {}): Promise<Ran> =>
    runProgram(clone.home.record().harness.path, args, {
      cwd: clone.dir,
      env: { ...desk.env(clone.home.home), ...env },
    });

  /** What was started or written since the forge was opened, wherever it would show. */
  const effects = () => ({
    agents: agentLog(suite),
    tracker: desk.world.writes,
    comments: desk.forge.comments().map(({ body }) => body),
    github: desk.estate.fake.requests.filter(
      ({ method, operation, body }) =>
        method !== "GET" &&
        (operation === null || /^\s*mutation\b/.test(String(body.query))),
    ),
  });
  const NOTHING = { agents: [], tracker: [], comments: [], github: [] };
  const upstreamRefs = () => git(upstream, ["for-each-ref"]);

  /** The work goes through: its agent starts, or what it publishes is sent. */
  async function expectDone(
    repository: BoundRepository,
    clone: Clone,
    args: string[],
    env: Env = {},
  ): Promise<void> {
    await open(repository);
    const ran = await jig(clone, args, env);
    expectSpawnExit(ran, 0, args.join(" "));
    const { agents, tracker, comments } = effects();
    expect(agents).toHaveLength(args[0] === "run" ? 1 : 0);
    expect(tracker.length + comments.length > 0).toBe(args[0] === "skill");
  }

  /** The work is refused for `reason`, with nothing started and nothing sent. */
  async function expectRefused(
    repository: BoundRepository,
    clone: Clone,
    args: string[],
    reason = MANAGED,
    env: Env = {},
  ): Promise<void> {
    await open(repository);
    const refs = upstreamRefs();
    const ran = await jig(clone, args, env);
    expect(effects(), args.join(" ")).toEqual(NOTHING);
    expectSpawnExitNot(ran, 0);
    expect(ran.stderr).toContain("jig: authority-unverified: ");
    expect(ran.stderr).toContain(reason);
    expect(upstreamRefs()).toBe(refs);
    expect(repository.estate.fake.defects).toEqual([]);
  }

  test(
    "does its work until the hub's own service binds the repository, and nothing after",
    async () => {
      const repository = new BoundRepository();
      stateRegistries(home, repository.statement);
      const early = cloned();
      for (const args of WRITES) await expectDone(repository, early, args);

      expect(await repository.activate()).toMatchObject({
        mode: "managed",
        pinnedInstanceId: HUB,
        authorityGeneration: 1,
      });
      const newcomer = cloned(await machine("newcomer"));
      stateRegistries(newcomer.home, repository.statement);
      for (const clone of [early, newcomer])
        for (const args of WRITES) await expectRefused(repository, clone, args);
    },
    SLOW,
  );

  describe("is refused after its own policy is reverted", () => {
    const registries = (value: unknown) => (): Env => {
      stateRegistries(home, value);
      return {};
    };
    const files = (change: (dir: string) => void) => (dir: string) => {
      change(dir);
      return {};
    };
    const [named] = statement().registries;

    const REVERTS: Readonly<Record<string, (dir: string) => Env>> = {
      "to an earlier revision in the working tree": files((dir) =>
        git(dir, ["checkout", "-q", before, "--", POLICY]),
      ),
      "by a commit": files((dir) =>
        git(dir, [...IDENTITY, "revert", "--no-edit", "HEAD"]),
      ),
      "by deleting the file": files((dir) => rmSync(join(dir, POLICY))),
      "by a branch older than the binding": files((dir) =>
        git(dir, ["checkout", "-q", "before-hub"]),
      ),
      "by a commit older than the binding": files((dir) =>
        git(dir, ["checkout", "-q", "--detach", before]),
      ),
      "by variables that select another policy": (dir) => {
        const policy = join(dir, "..", "overlay.yaml");
        writeFileSync(policy, git(dir, ["show", `${before}:.config/jig.yaml`]));
        return { JIG_OVERLAY: policy, JIG_USER_LAYER: "off" };
      },
    };

    /** The ways that take the owner's registry out of the operator's statement. */
    const SILENCES: Readonly<Record<string, () => Env>> = {
      "by emptying the person's registries": registries({ registries: [] }),
      "by naming only another owner's registry": registries({
        registries: [
          { ...named, owner: "other", ownerId: "7", repositoryId: "8" },
        ],
      }),
      "by another installation that names no registry": () => ({
        JIG_HOME: join(spare.home, ".jig"),
      }),
    };

    for (const [name, silence] of Object.entries(SILENCES))
      test(
        `${name}, which already stops the work before the binding`,
        async () => {
          const repository = new BoundRepository();
          stateRegistries(home, repository.statement);
          const clone = cloned();
          await expectDone(repository, clone, DRIVE);
          const env = silence();
          for (const args of [DRIVE, FOLLOWUP_CLAIM])
            await expectRefused(repository, clone, args, UNSAID, env);
          await repository.activate();
          for (const args of [DRIVE, FOLLOWUP_CLAIM])
            await expectRefused(repository, clone, args, MANAGED, env);
        },
        SLOW,
      );

    for (const [name, revert] of Object.entries(REVERTS))
      test(
        name,
        async () => {
          const repository = new BoundRepository();
          stateRegistries(home, repository.statement);
          const clone = cloned();
          const env = revert(clone.dir);
          for (const args of [DRIVE, FOLLOWUP_CLAIM])
            await expectDone(repository, clone, args, env);
          await repository.activate();
          for (const args of [DRIVE, FOLLOWUP_CLAIM])
            await expectRefused(repository, clone, args, MANAGED, env);
        },
        SLOW,
      );

    test(
      "by naming another registry of the same owner, which calls it unmanaged",
      async () => {
        const repository = new BoundRepository();
        const decoy = repository.estate.registry([{ "README.md": "None.\n" }], {
          name: "my-records",
          id: 5005,
        });
        const { repository: _, repositoryId: __, ...place } = named ?? {};
        stateRegistries(home, {
          registries: [
            {
              ...place,
              repository: decoy.name,
              repositoryId: String(decoy.id),
            },
          ],
        });
        await repository.activate();
        for (const args of [DRIVE, FOLLOWUP_CLAIM])
          await expectRefused(repository, cloned(), args, "registry-ambiguous");
      },
      SLOW,
    );

    test(
      "by keeping the proof of a run from before the binding",
      async () => {
        const repository = new BoundRepository();
        stateRegistries(home, repository.statement);
        const clone = cloned();
        await expectDone(repository, clone, DRIVE);
        const started = agentLog(suite)[0]?.env as Env | undefined;
        const env = { [LAUNCH_PROOF]: started?.[LAUNCH_PROOF] ?? "" };
        expect(env[LAUNCH_PROOF]).toContain(APP.name);
        await expectDone(repository, clone, FOLLOWUP_CLAIM, env);
        await repository.activate();
        await expectRefused(repository, clone, FOLLOWUP_CLAIM, MANAGED, env);
      },
      SLOW,
    );

    // The hub takes both places from its operator, and nothing but the
    // person's own file tells the harness of them. While that file names the
    // registry the work is refused: for what the registry says, or because the
    // conventional place on the default branch is another one. A file that
    // names none is not believed: the harness searches for no other registry,
    // and refuses until the file says of this owner where the registry is.
    describe.each<[string, Kept, string]>([
      [
        "a person keeps under a name of its own",
        { ownerType: "User", repository: "hub-records" },
        MANAGED,
      ],
      [
        "an organization keeps on another branch than the default",
        { branch: "bindings" },
        "registry-ambiguous",
      ],
    ])("with a registry %s", (_name, kept, named) => {
      const WORK = [
        ["a run", DRIVE],
        ["a script", FOLLOWUP_CLAIM],
      ] as const;
      const tried = async (args: string[], value?: unknown) => {
        const repository = new BoundRepository(kept);
        await repository.activate();
        stateRegistries(home, value ?? repository.statement);
        await expectRefused(
          repository,
          cloned(),
          args,
          value === undefined ? named : UNSAID,
        );
      };
      test.each(WORK)("for %s", (_what, args) => tried([...args]), SLOW);
      test.each(WORK)(
        "for %s, when the person's file names no registry",
        (_what, args) => tried([...args], { registries: [] }),
        SLOW,
      );
    });
  });

  describe("is refused when the binding cannot be read", () => {
    const unavailable = () =>
      Response.json({ message: "Unavailable" }, { status: 503 });
    const BREAKS: Readonly<
      Record<string, [reason: string, (at: BoundRepository) => void]>
    > = {
      "because the registry does not answer": [
        "could not be read",
        ({ estate }) =>
          estate.answers.set(`repos/${OWNER.login}/${REGISTRY}`, unavailable),
      ],
      "because the registry's records do not answer": [
        "registry-unavailable",
        ({ estate }) => estate.answers.set("graphql", unavailable),
      ],
      "because the registry is not shown to the person": [
        "is not shown",
        ({ estate }) => estate.hide(`${OWNER.login}/${REGISTRY}`),
      ],
      "because the record is corrupt": [
        "record-corrupt",
        (at) => {
          const broken = { [`repos/${APP.id}.json`]: "{}\n" };
          seed(at.registry, [broken], at.head());
        },
      ],
      "because the record was deleted": [
        "was deleted at commit",
        (at) => {
          seed(at.registry, [{ "README.md": "Records.\n" }], at.head());
        },
      ],
    };

    for (const [name, [reason, breaks]] of Object.entries(BREAKS))
      test(
        name,
        async () => {
          const repository = new BoundRepository();
          stateRegistries(home, repository.statement);
          await repository.activate();
          breaks(repository);
          const clone = cloned();
          for (const args of [DRIVE, FOLLOWUP_CLAIM])
            await expectRefused(repository, clone, args, reason);
        },
        SLOW,
      );
  });

  test(
    "stays refused through a restore, which writes no record, and through the owner's advance to the next generation",
    async () => {
      const repository = new BoundRepository();
      stateRegistries(home, repository.statement);
      await repository.activate();
      const bound = repository.head();
      expect(await restored(repository)).toEqual([]);
      expect(effects().github).toEqual([]);
      expect(repository.head()).toBe(bound);
      const clone = cloned();
      for (const args of WRITES) await expectRefused(repository, clone, args);

      expect(await repository.advance(1)).toMatchObject({
        mode: "managed",
        pinnedInstanceId: HUB,
        authorityGeneration: 2,
      });
      for (const args of WRITES) await expectRefused(repository, clone, args);
    },
    SLOW,
  );

  /** What a restore of the hub does with the registry: the sources it refuses. */
  async function restored(
    repository: BoundRepository,
  ): Promise<readonly string[]> {
    await open(repository);
    const dir = join(suite.scratch, "hub");
    mkdirSync(dir, { recursive: true });
    const secret = (name: string, text: string): string => {
      const file = join(dir, name);
      writeFileSync(file, text, { mode: 0o600 });
      return file;
    };
    const config = readSources({
      ...repository.statement,
      registryTokenFile: secret("registry-token", PERSON),
      github: {
        webhookSecretFiles: [secret("webhook", "0123456789abcdef".repeat(4))],
        tokenFile: secret("github-token", PERSON),
        callsPerHour: 1000,
        repositories: [
          {
            owner: OWNER.login,
            ownerId: String(OWNER.id),
            name: APP.name,
            repositoryId: String(APP.id),
          },
        ],
      },
    });
    const logged: LogInput[] = [];
    const refused = await verifyBindings({
      keptHere: () => false,
      config,
      instanceId: HUB,
      clock: createSystemClock(),
      fetch: repository.estate.fake.fetch,
      log: (entry) => logged.push(entry),
    });
    expect(logged).toEqual([]);
    return refused;
  }
});
