// Scope: one whole execution host for the tests of its loop: a real Hub with
// real storage, the installed harness with the suite's scripted agent, a real
// repository, and the dispatcher as a process of its own that a test can kill.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import type { Held, Offer } from "../../packages/dispatcher/src/host/slot.ts";
import { hostUnit } from "../../packages/dispatcher/src/host/unit.ts";
import type { HubHandler } from "../../packages/hub/src/server/types.ts";
import { measureProgram } from "../../packages/protocol/src/package-digest.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import { memoryScratchRoot } from "../design/memory-scratch.ts";
import { git, gitEnv, runChecked } from "../plugin/artifact.ts";
import {
  FORGE_HOST,
  type Home,
  homeEnv,
  installInto,
  newHome,
  releaseWith,
  type Suite,
} from "./harness/suite.ts";
import {
  enrollmentScratch,
  joinUntilAnswered,
  openHost,
  openHub,
  request,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { OFFER, workIdOf, workOffers } from "./hub-offer-fixture.ts";

import {
  fixtureUnitLimits,
  startGuardedUnit,
} from "./package-test-unit-owner.ts";

export { joinUntilAnswered };

const REPO = "acme/app";
const ITEM = 12;
const WAIT_MS = 30_000;

export type Call = Record<string, unknown> & { call: string };

/** The feed a test writes: each event once after the cursor, in held polls. */
function scriptedFeed() {
  const events: { kind: string; payload: Record<string, unknown> }[] = [];
  let polls = 0;
  const handler: HubHandler = async ({ message, signal }) => {
    const { id, payload } = message as {
      id: string;
      payload: { cursor: string | null; waitMs: number };
    };
    polls += 1;
    const after = Number(payload.cursor ?? 0);
    const until = performance.now() + payload.waitMs;
    while (
      events.length <= after &&
      performance.now() < until &&
      !signal.aborted
    )
      await Bun.sleep(20);
    const nowMs = Temporal.Now.instant().epochMilliseconds;
    return {
      status: 200,
      message: {
        kind: "host.batch",
        v: 1,
        id: crypto.randomUUID(),
        replyTo: id,
        payload: {
          cursor: String(events.length),
          grantRevision: 1,
          grantExpiresAtMs: nowMs + 86_400_000,
          serverTimeMs: nowMs,
          events: events.slice(after).map((event, index) => ({
            ...event,
            v: 1,
            id: `event-${after + index + 1}`,
            payload: { ...event.payload, streamSeq: after + index + 1 },
          })),
        },
      },
    };
  };
  return {
    handler,
    polls: () => polls,
    push: (kind: string, payload: Record<string, unknown>) =>
      events.push({ kind, payload }),
    /** Serve the last event with these changes, at the position it has. */
    amend: (changes: Record<string, unknown>) =>
      Object.assign(events.at(-1)?.payload ?? {}, changes),
  };
}

/** The loop's program as one bundle, whose digest the Hub admits. `mark` makes it another one. */
async function buildProgram(directory: string, mark = "") {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, "dispatcher-released-program.ts")],
    outdir: directory,
    naming: "main.js",
    target: "bun",
    banner: `// ${mark}`,
  });
  assert(built.success, built.logs.join("\n"));
  writeFileSync(join(directory, "package.json"), '{"type":"module"}');
}

function createClone(
  at: string,
  files: Readonly<Record<string, string>>,
  repo: string,
) {
  mkdirSync(at);
  const run = (...args: string[]) => git(at, args).trim();
  run("init", "-q");
  run("config", "user.name", "Jig");
  run("config", "user.email", "jig@example");
  run("remote", "add", "origin", `https://${FORGE_HOST}/${repo}.git`);
  writeFileSync(join(at, "README.md"), "The app.\n");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(at, name)), { recursive: true });
    writeFileSync(join(at, name), text);
  }
  run("add", ".");
  // Hosts of one repository share its base, so it must not depend on the clock.
  const date = "2026-01-01T00:00:00Z";
  runChecked("git", ["-C", at, "commit", "-qm", "base"], {
    env: gitEnv({ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
  });
  // A hook that ran for the host's own git would leave this file.
  const hook = join(at, ".git", "hooks", "post-checkout");
  writeFileSync(hook, `#!/bin/sh\ntouch '${at}.hooked'\n`);
  chmodSync(hook, 0o755);
  const baseSha = run("rev-parse", "HEAD");
  writeFileSync(join(at, "README.md"), "The app, later.\n");
  run("commit", "-qam", "later");
  return baseSha;
}

/** Whether a line names itself by a string under `key`. */
const names =
  <Key extends string>(key: Key) =>
  (line: unknown): line is Record<string, unknown> & Record<Key, string> =>
    typeof line === "object" &&
    line !== null &&
    typeof Reflect.get(line, key) === "string";

const readLines = <T>(file: string, isLine: (line: unknown) => line is T) =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line): unknown => JSON.parse(line))
        .filter(isLine)
    : [];

const userManager = (...args: string[]) =>
  Bun.spawnSync(["systemctl", "--user", ...args]).exitCode === 0;

/** Whether this machine runs units for the user, as a host does. */
export const hasUserManager =
  Bun.which("systemd-run") !== null && userManager("show-environment");

/** How the dispatcher's unit runs its command, for a unit of a test's own. */
export function unitProperties(): string[] {
  const unit = hostUnit({
    command: [],
    program: "",
    signInFile: "/dev/null",
  });
  return unit
    .slice(unit.indexOf("[Service]"), unit.indexOf("[Install]"))
    .split("\n")
    .filter((line) =>
      /^(Environment|Delegate|KillMode|Timeout|Restart)/.test(line),
    );
}

/** Poll until `read` finds something. */
export async function eventually<T>(
  what: string,
  read: () => T | undefined | false | Promise<T | undefined | false>,
  waitMs = WAIT_MS,
): Promise<T> {
  const until = performance.now() + waitMs;
  for (;;) {
    const found = await read();
    if (found !== undefined && found !== false) return found;
    assert(performance.now() < until, `never saw: ${what}`);
    await Bun.sleep(20);
  }
}

/** Memory that programs may run from, or nothing. A host test keeps its `gh`
 * beside its files, and containers often mount /dev/shm with `noexec`. */
function programScratchRoot(): string | undefined {
  const root = memoryScratchRoot();
  if (!root) return undefined;
  const probe = join(root, `jig-exec-${crypto.randomUUID()}`);
  try {
    writeFileSync(probe, "", { mode: 0o700 });
    accessSync(probe, constants.X_OK);
    return root;
  } catch (error) {
    swallow(error, "tmpfs that runs no programs is no place for a host test");
    return undefined;
  } finally {
    rmSync(probe, { force: true });
  }
}

/** A release of the suite's whose dispatcher is the loop's program. */
export async function releaseWithLoop(
  suite: Suite,
  name: string,
  sequence: number,
) {
  const program = join(suite.scratch, "dispatchers", name);
  await buildProgram(program, name);
  return {
    program,
    digest: measureProgram(program),
    release: releaseWith(
      suite,
      name,
      (list) => ({ ...list, sequence }),
      suite.key,
      program,
    ),
  };
}

const installs = new WeakMap<
  Suite,
  Promise<Home & { readonly program: string }>
>();

async function installOnce(suite: Suite) {
  const { program, release } = await releaseWithLoop(suite, "host", 3);
  const { ran, ...home } = await installInto(suite, "host-installed", release);
  expectSpawnExit(ran, 0, "jig install");
  return { ...home, program };
}

/** A home of its own for one host, with what `jig install` left in the suite's
 * first. An install copies the program and reads all of it again to check it,
 * so the hosts of a suite share that read-only file by a link instead. */
async function installedHome(
  suite: Suite,
  name: string,
): Promise<Home & { readonly program: string }> {
  const first = installs.get(suite) ?? installOnce(suite);
  installs.set(suite, first);
  const from = await first;
  const program = from.record().harness.path;
  const home = { ...newHome(suite, name), program: from.program };
  // A host that is opened again under its name has one already: the record is
  // written last, so what has one is whole.
  if (existsSync(home.recordFile)) return home;
  const own = [program, from.recordFile];
  cpSync(from.home, home.home, {
    recursive: true,
    filter: (source) => !own.includes(source),
  });
  linkSync(program, join(home.home, relative(from.home, program)));
  const record = readFileSync(from.recordFile, "utf8");
  const inJson = (path: string) => JSON.stringify(path).slice(1, -1);
  writeFileSync(
    home.recordFile,
    record.replaceAll(inJson(from.home), () => inJson(home.home)),
    { mode: 0o600 },
  );
  chmodSync(home.recordFile, 0o600);
  return home;
}

interface FleetFixture {
  readonly hub: TestHub;
  readonly feeds: Map<string, HubHandler>;
  readonly offerWork: Awaited<ReturnType<typeof workOffers>>;
  readonly rememberTarget: (offerId: string, target: Offer["target"]) => void;
}

/** `files` are in the repository beside its README. `rollout` is what the Hub
 * needs for rolling upgrades, from the dispatcher's digest. */
export async function openExecutionHost(
  suite: Suite,
  name: string,
  files: Readonly<Record<string, string>> = {},
  rollout?: (
    dispatcher: string,
  ) => ReturnType<
    NonNullable<NonNullable<Parameters<typeof openHub>[2]>["rollout"]>
  >,
  options: {
    fleet?: FleetFixture;
    totalSlots?: number;
    liveRepo?: string;
    repositories?: NonNullable<Parameters<typeof openHub>[2]>["repositories"];
    spendCaps?: NonNullable<Parameters<typeof openHub>[2]>["spendCaps"];
    payingAccounts?: NonNullable<
      Parameters<typeof openHub>[2]
    >["payingAccounts"];
    watched?: NonNullable<Parameters<typeof openHub>[2]>["watched"];
    recovery?: NonNullable<Parameters<typeof openHub>[2]>["recovery"];
    postgres?: NonNullable<Parameters<typeof openHub>[2]>["postgres"];
    /** Dispatchers of later releases, which the Hub works with as well. */
    laterHostPackages?: readonly string[];
  } = {},
) {
  const {
    fleet,
    totalSlots,
    liveRepo,
    repositories,
    spendCaps,
    payingAccounts,
    watched,
    recovery,
    postgres,
    laterHostPackages = [],
  } = options;
  const repo = liveRepo ?? REPO;
  // The Hub and the dispatcher flush each commit to disk, and on a busy disk
  // that alone passes the deadlines between them. Nothing here loses power, so
  // the files are kept in memory where the machine has it.
  const scratch = enrollmentScratch({
    realTime: true,
    parent: programScratchRoot(),
  });
  const at = (...parts: string[]) => join(scratch.directory, ...parts);
  const home = await installedHome(suite, `host-${name}`);
  const program = at("program");
  cpSync(home.program, program, { recursive: true });
  const baseSha = createClone(at("clone"), files, repo);

  const targetOf = (item: number) => ({
    targetKind: "pickup" as const,
    itemId: String(item),
    baseSha,
  });
  const targets = new Map<string, Offer["target"]>();
  const feed = scriptedFeed();
  const hostPackage = measureProgram(program);
  const feeds = fleet?.feeds ?? new Map<string, HubHandler>();
  const rememberTarget =
    fleet?.rememberTarget ??
    ((offerId, target) => {
      targets.set(offerId, target);
    });
  const hub: TestHub =
    fleet?.hub ??
    (await openHub(scratch, "hub", {
      hostPackage,
      laterHostPackages,
      ...(repositories ? { repositories } : {}),
      ...(spendCaps ? { spendCaps } : {}),
      ...(payingAccounts ? { payingAccounts } : {}),
      ...(watched ? { watched } : {}),
      ...(recovery ? { recovery } : {}),
      ...(postgres ? { postgres } : {}),
      ...(liveRepo
        ? {}
        : {
            offeredTarget: (offerId) => targets.get(offerId),
            feed: (input: Parameters<HubHandler>[0]) => {
              const { principal } = input;
              const found =
                principal.kind === "host"
                  ? hub.hub.findCredential(principal.credentialId)
                  : undefined;
              const id = found?.enrollment.hostId;
              if (id) hub.hub.feedAsked(id);
              return ((id && feeds.get(id)) || feed.handler)(input);
            },
          }),
      ...(rollout ? { rollout: () => rollout(`sha256:${hostPackage}`) } : {}),
    }));
  const host = openHost(scratch, hub, "host", hostPackage);
  const enrolled = await joinUntilAnswered(host, {
    ...request,
    ...(totalSlots !== undefined
      ? { scope: { repositories: [repo], queues: ["default"] } }
      : {}),
    totalSlots: totalSlots ?? request.totalSlots,
  });
  feeds.set(enrolled.hostId, feed.handler);
  const offerWork = fleet?.offerWork ?? (await workOffers(hub, scratch));

  const issue = {
    state: "open",
    title: "Add it",
    body: "Why.",
    repository_url: `https://api.${FORGE_HOST}/repos/${repo}`,
    labels: [{ name: "small" }],
  };
  const setIssue = (edit: object = {}, number = ITEM) =>
    writeFileSync(
      at(`issue-${number}.json`),
      JSON.stringify({ number, ...issue, ...edit }),
    );
  setIssue();
  const gh = at("gh");
  writeFileSync(
    gh,
    `#!/bin/sh\necho "$*" >> '${at("gh.log")}'\nfor last; do :; done\n[ ! -e '${at("gh.sh")}' ] || . '${at("gh.sh")}'\nexec /bin/cat "${scratch.directory}/issue-\${last##*/}.json"\n`,
  );
  chmodSync(gh, 0o755);

  const state = at("host");
  const configFile = at("host.json");
  const { harness, manifest } = home.record();
  /** Let a stand-in answer for Codex, and the installed harness for the rest. */
  function planCodex(plan: object) {
    writeFileSync(at("codex.json"), JSON.stringify(plan));
    mkdirSync(at("codex-home"), { recursive: true });
    const stand = join(import.meta.dir, "codex-harness-program.ts");
    writeFileSync(
      at("harness"),
      `#!/bin/sh\n[ "$CODEX_HOME" = '${at("codex-home")}' ] && exec '${process.execPath}' --no-env-file '${stand}' '${scratch.directory}' "$@"\nexec '${harness.path}' "$@"\n`,
    );
    chmodSync(at("harness"), 0o755);
  }
  function configure(
    edit: { manifestDigest?: string; program?: string } = {},
    runners?: { runners: readonly object[]; limit?: number },
    extra: {
      installation?: string;
      memory?: object;
      git?: string;
      preparationMiBPerSecond?: number;
      repositories?: Readonly<Record<string, string>>;
    } = {},
  ) {
    const { repositories, ...rest } = extra;
    const execution = {
      model: "claude-sonnet-5-5",
      effort: "high",
      procedure: "do-item",
      minutes: 5,
    };
    const config = {
      instance: "hub",
      state,
      harness: {
        program: existsSync(at("harness")) ? at("harness") : harness.path,
        manifestDigest: manifest.digest,
        packageDigest: harness.digest,
        ...edit,
      },
      repositories: { [repo]: at("clone"), ...repositories },
      ...(runners
        ? {
            ...runners,
            runners: runners.runners.map((each) => ({
              kind: "claude",
              ...execution,
              ...each,
            })),
          }
        : { execution }),
      git: suite.git,
      gh,
      ...rest,
    };
    writeFileSync(configFile, JSON.stringify(config));
  }
  configure();
  const callsFile = at("calls.jsonl");
  writeFileSync(callsFile, "");

  const started: Bun.Subprocess[] = [];
  const units = new Map<string, Disposable>();
  const executable = join(program, "main.js");
  const ownCommand = [
    process.execPath,
    "--no-env-file",
    executable,
    configFile,
  ];
  /** The first such event after as many others as `after` says. */
  const eventIn =
    (output: string) =>
    (event: string, after = 0) =>
      eventually(
        `the event ${event}`,
        () =>
          readLines(output, names("event")).filter(
            (each) => each.event === event,
          )[after],
      );

  /** Start the dispatcher as its unit does, under a name of this test's own. */
  function startUnit() {
    const output = at("events-unit.jsonl");
    const unit = `jig-host-test-${crypto.randomUUID()}.service`;
    const owner = startGuardedUnit(
      unit,
      { directory: scratch.directory, program: executable },
      (dependencies) => {
        const ran = Bun.spawnSync([
          "systemd-run",
          "--user",
          "--quiet",
          "--collect",
          `--unit=${unit}`,
          ...Object.entries(homeEnv(suite, home.home)).map(
            ([name, value]) => `--setenv=${name}=${value}`,
          ),
          ...[
            ...unitProperties(),
            ...dependencies,
            ...fixtureUnitLimits,
            `StandardOutput=append:${output}`,
            `StandardError=append:${at("errors-unit.txt")}`,
          ].flatMap((property) => ["-p", property]),
          ...ownCommand,
        ]);
        expectSpawnExit(ran, 0, "systemd-run");
      },
    );
    units.set(unit, owner);
    return {
      event: eventIn(output),
      /** Kill the dispatcher alone. The rest is left to systemd. */
      kill: () =>
        userManager("kill", "--kill-whom=main", "--signal=KILL", unit),
      /** Have the dispatcher read its file again, as `ExecReload` does. */
      reload: () =>
        userManager("kill", "--kill-whom=main", "--signal=HUP", unit),
      /** Every event until now, as it was written. */
      journal: () => readFileSync(output, "utf8"),
    };
  }

  /** Start the dispatcher. Its events are read from its output file. */
  function start(
    extraEnv: Record<string, string> = {},
    command: readonly string[] = ownCommand,
  ) {
    const output = at(`events-${started.length}.jsonl`);
    const child = Bun.spawn([...command], {
      cwd: scratch.directory,
      env: homeEnv(suite, home.home, extraEnv),
      stdout: Bun.file(output),
      stderr: "inherit",
    });
    started.push(child);
    return {
      child,
      async ended(code: number) {
        const exitCode = await child.exited;
        const stdout = readFileSync(output, "utf8");
        expectSpawnExit({ exitCode, stdout, stderr: "" }, code, "dispatcher");
      },
      event: eventIn(output),
      /** Every such event until now. */
      events: (event: string) =>
        readLines(output, names("event")).filter(
          (each) => each.event === event,
        ),
    };
  }

  return {
    hub,
    host,
    peer: (name: string, totalSlots: number) =>
      openExecutionHost(suite, name, files, undefined, {
        fleet: { hub, feeds, rememberTarget, offerWork },
        totalSlots,
        ...(liveRepo ? { liveRepo } : {}),
      }),
    baseSha,
    setIssue,
    configure,
    /** Tell the Hub which packages this host runs, from now on. */
    reportPackages: () =>
      configure({}, undefined, { installation: home.recordFile }),
    manifestDigest: manifest.digest,
    /** The harness as `jig install` recorded it. */
    installed: harness,
    configFile,
    planCodex,
    /** What the stand-in for Codex was asked. */
    codexCalls: () => readLines<Call>(at("codex.jsonl"), names("call")),
    start,
    /** Start whichever dispatcher is installed, by the path its unit names. */
    startInstalled: () =>
      start({}, [
        process.execPath,
        "--no-env-file",
        join(dirname(home.recordFile), "dispatcher.js"),
        configFile,
      ]),
    home,
    startUnit,
    feed,
    clock: scratch.clock,
    path: at,
    /** Where a dispatcher of one attempt at a time kept it. */
    slotFile: join(state, "hub.attempt.json"),
    /** The attempts on disk. */
    slots: (): Held[] =>
      existsSync(join(state, "hub.attempts"))
        ? readdirSync(join(state, "hub.attempts"))
            .filter((name) => name.endsWith(".json"))
            .flatMap((name) => {
              try {
                return [
                  JSON.parse(
                    readFileSync(join(state, "hub.attempts", name), "utf8"),
                  ),
                ];
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT")
                  return [];
                throw error;
              }
            })
        : [],
    pauseFile: join(state, "hub.paused"),
    /** An event that asks nothing of the host but to look again. */
    branchMoved: () => ({
      repo: REPO,
      defaultBranch: "main",
      previousSha: baseSha,
      newSha: baseSha,
      observedAtMs: scratch.clock.now(),
    }),
    calls: () => readLines<Call>(callsFile, names("call")),
    /** Whether an attempt left what it used until now. */
    hasUsage: () =>
      existsSync(join(state, "attempts")) &&
      readdirSync(join(state, "attempts")).some((name) =>
        existsSync(join(state, "attempts", name, "usage.json")),
      ),
    /** The attempt directories and worktrees that are left. */
    leftovers: () => [
      ...(existsSync(join(state, "attempts"))
        ? readdirSync(join(state, "attempts"))
        : []),
      ...readdirSync(at("clone", ".git")).filter(
        (each) => each === "worktrees",
      ),
    ],
    /** Offer the work in storage and on the feed. An `evidence` other than 1
     * reaches the feed alone, so the Hub refuses a claim that names it. */
    async offer(
      edit: {
        item?: number;
        offerId?: string;
        evaluation?: number;
        remaining?: number;
        labels?: readonly string[];
        evidence?: number;
        /** What is asked for, unless it is the pickup of the item. */
        target?: Extract<
          Offer["target"],
          { targetKind: "pickup" | "followup" }
        >;
      } = {},
    ) {
      const { evidence = 1, target: named, ...stored } = edit;
      await offerWork(host, stored);
      const { item = ITEM, offerId = OFFER, evaluation = 1 } = edit;
      const target = named ?? targetOf(item);
      rememberTarget(offerId, target);
      const labels = edit.labels?.map((name) => ({ name }));
      if (item !== ITEM) setIssue(labels && { labels }, item);
      const offer: Omit<Offer, "streamSeq"> = {
        offerId,
        workId: workIdOf(item),
        repo,
        actionKind:
          target.targetKind === "followup" ? "followup.execute" : "pickup",
        target,
        evidenceRevision: evidence,
        evaluationGeneration: evaluation,
        grantRevision: host.state.current().grantRevision,
        offerExpiresAtMs: scratch.clock.now() + 60_000,
      };
      feed.push("work.offered", offer);
      return { ...offer, streamSeq: 1 };
    },
    async [Symbol.asyncDispose]() {
      // With a failed test these say how far the host came.
      for (const index of started.keys())
        console.error(readFileSync(at(`events-${index}.jsonl`), "utf8"));
      for (const [unit, owner] of units) {
        owner[Symbol.dispose]();
        userManager("stop", unit);
        userManager("reset-failed", unit);
      }
      for (const child of started) {
        child.kill("SIGKILL");
        await child.exited;
      }
      if (!fleet) await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}

export const digestOfText = (text: string) =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;
