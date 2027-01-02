// Scope: the installer run again on a machine that has an installation. It asks
// only for what is missing or refused, keeps every other saved secret, and
// shows none. The Hub and its commands are the built programs. GitHub is a
// server here that answers as the real one does, also when it fails, and the
// installer runs as a process of its own, so that it can be killed. One machine
// has joined that Hub, and every other one of this file has its key.
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  expectSpawnExit,
  expectSpawnExitNot,
  expectSpawnKilled,
} from "../../lib/test-helpers/expect-spawn-exit.ts";
import { DEFAULT_LAYOUT, pathsOf } from "../hub-install/layout.ts";
import type { MainOptions } from "../hub-install/run.ts";
import type { DriverInput } from "./hub-install-saved-driver.ts";
import { type Program, withProgram } from "./hub-program-install.ts";
import { logIn, openSources, withoutRegistry } from "./hub-sources-fixture.ts";
import { buildName } from "./harness/release.ts";

const DRIVER = join(import.meta.dirname, "hub-install-saved-driver.ts");
const ALICE = "alice@example.com";
const SLUG = "example-owner/sample";
const PAST_HOLD_MS = 420_000;
const ROLES = ["hub", "dispatcher", "publish"] as const;
type Role = (typeof ROLES)[number];
const ASKED = {
  hub: "ub read token (hidden): ",
  dispatcher: "ispatcher read token (hidden): ",
  publish: "ublishing token (hidden): ",
} as const;
const WHAT = {
  hub: "hub read token",
  dispatcher: "dispatcher read token",
  publish: "publishing token",
} as const;
const ENDS = {
  hub: "2027-04-01 10:00:00 UTC",
  dispatcher: "2027-05-02 23:59:59 +0200",
} as const;
const COMPLETE = `From an earlier run, tested at GitHub now:
  ok  Hub read token: works until 1 April 2027
  ok  Dispatcher read token: works until 2 May 2027
  ok  Publishing token: works. GitHub names no end
  ok  Claude Code sign-in: saved. Not tested, because a test uses your account. Its end is not known here. --agent-token-file replaces it
Nothing is missing, so there is no question.
  ok  three distinct tokens can reach ${SLUG}
  ok  the agents' harness is unchanged, so it was not installed again. Allowed dependency directories: none
  ok  ${SLUG} is bound and the agents' files are ready
  ok  ${ALICE} may open the dashboard from another device until `;

const JOINED =
  /\n {2}ok {2}this machine has joined for example-owner\/sample as .+, until .+ UTC\n {6}This run started no agent and no service for it\.\nthe run is over\n$/;
const QUESTION = `This machine joins for ${SLUG}. Join? `;
const NOBODY = "Nobody said yes, so this run joins no machine.";
const COMPLETED = "Nothing is missing, so there is no question.";

const CTRL_C = "\u0003";
/** The terminal's flag for input by lines, which is off while it is raw. */
const ICANON = 2;

const secret = (name: string) => `github_pat_${name}_${"x7Qz".repeat(8)}`;
/** What a printed piece of a secret would show. */
const pieces = (value: string) => [value, value.slice(0, 18), value.slice(-8)];

type Answer = (request: Request, url: URL) => Response | Promise<Response>;

const body = (status: number, message: string, headers = {}) =>
  Response.json({ message, status: String(status) }, { status, headers });
const refuses: Answer = () => body(401, "Bad credentials");

/** GitHub for one machine. Each token has its own answer, and a token that it
 * does not know is refused. */
function github() {
  const answers = new Map<string, Answer>();
  const asked: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const token =
        request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
      asked.push(`${token} ${url.pathname}`);
      return await (answers.get(token) ?? refuses)(request, url);
    },
  });
  /** A token that reaches the repository, and ends then. */
  const works =
    (ends?: string, ids: { id?: number; ownerId?: number } = {}): Answer =>
    (_request, url) => {
      const headers = {
        ...(ends ? { "github-authentication-token-expiration": ends } : {}),
      };
      if (url.pathname === "/user")
        return Response.json({ login: "person", id: 42 }, { headers });
      if (url.pathname.endsWith("/pulls")) return Response.json([]);
      return Response.json(
        {
          id: ids.id ?? 1001,
          name: "sample",
          private: true,
          owner: { id: ids.ownerId ?? 9001, login: "example-owner" },
          permissions: { pull: true, push: true },
        },
        { headers },
      );
    };
  return {
    url: server.url.href,
    answers,
    asked,
    works,
    stop: () => void server.stop(true),
  };
}

let program: Program;
let apis: Awaited<ReturnType<typeof openSources>>;
let installed: string;
let feed: string;
let end: () => void;
let over: Promise<void>;
/** The Hub's command that an administrator gives. */
let administer: (...args: string[]) => Promise<string>;
/** The machine that has joined. */
let joined: Machine;

/** One Hub for all machines of this file: it serves the repository, and Alice
 * has access to its dashboard. */
beforeAll(async () => {
  const ready = Promise.withResolvers<void>();
  const last = Promise.withResolvers<void>();
  end = last.resolve;
  over = withProgram(async (made) => {
    program = made;
    const { cwd, config, clock, run, serve } = made;
    apis = await openSources(config.instanceId);
    // The owner has no registry, so the Hub holds the binding itself.
    apis.state.rest = () => body(404, "Not Found");
    const { linear: _, ...sources } = withoutRegistry(cwd);
    const overrides = { sources, ...logIn(config) };
    run("provision", overrides);
    installed = join(cwd, "a".repeat(40));
    symlinkSync(cwd, installed);
    buildHarness(join(cwd, "harness"));
    try {
      await serve(
        async (addresses) => {
          clock.set(PAST_HOLD_MS);
          administer = async (...args) => {
            const ran = await made.runBeside(
              args[0] ?? "",
              { overrides, preload: apis.start.preload, env: apis.start.env },
              args.slice(1),
            );
            expectSpawnExit(ran, 0, args.join(" "));
            return ran.stdout;
          };
          await administer("bind-source", "bind", SLUG);
          const scope = join(cwd, "scope.json");
          writeFileSync(
            scope,
            JSON.stringify({
              capabilities: ["work.read", "work.operate", "health.read"],
              repositories: [SLUG],
              fleetScope: "all",
            }),
          );
          await administer("allow", `front:${ALICE}`, "--scope", scope);
          // The commands of each machine read a copy of these settings.
          const { hostname, port } = new URL(addresses.host);
          const host = { hostname, port: Number(port) };
          const listeners = { ...config.listeners, host };
          writeFileSync(
            join(cwd, "hub.json"),
            JSON.stringify({ ...config, ...overrides, listeners }),
          );
          // The built programs share the Hub's clock, as one machine's do.
          writeFileSync(
            join(cwd, "bun"),
            `#!/bin/sh\nexec '${process.execPath}' --preload '${cwd}/clock.js' "$@"\n`,
            { mode: 0o755 },
          );
          feed = addresses.feed;
          joined = machine();
          await joined.prepare({ join: SLUG });
          ready.resolve();
          await last.promise;
        },
        { ...apis.start, overrides },
      );
    } finally {
      await apis[Symbol.asyncDispose]();
    }
  });
  await Promise.race([ready.promise, over]);
}, 90_000);

afterAll(async () => {
  end?.();
  await over;
}, 30_000);

/** A harness release as far as the installer reads it. */
function buildHarness(dir: string) {
  mkdirSync(dir);
  writeFileSync(join(dir, buildName()), "the harness", { mode: 0o755 });
  writeFileSync(join(dir, "manifest.json"), "{}");
  const { publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(
    join(dir, "release.pub"),
    publicKey.export({ type: "spki", format: "pem" }),
  );
}

interface RunOptions {
  readonly values?: MainOptions;
  /** On a terminal: what is typed, each once its text is there, in order.
   * The first may stand before any text, as typed during the build. */
  readonly types?: readonly (readonly [string, string])[];
  /** On a terminal that belongs to another job, as after `&` in a shell. */
  readonly isBehind?: boolean;
  readonly input?: Partial<DriverInput>;
}

/** One machine beside the others, with the secrets of a first run in files. */
function machine() {
  const root = mkdtempSync(join(program.cwd, "machine-"));
  const forge = github();
  const layout = {
    ...DEFAULT_LAYOUT,
    etcDir: join(root, "etc"),
    hubHome: join(root, "hub-home"),
    agentsHome: join(root, "agents-home"),
    runDir: join(root, "run"),
    lockFile: join(root, "lock", "install.lock"),
  };
  const paths = pathsOf(layout);
  const bin = join(root, "bin");
  const runtime = join(root, "runtime");
  const stage = join(runtime, `jig-hub-install-${process.getuid?.()}`);
  for (const dir of [layout.etcDir, layout.runDir, bin]) mkdirSync(dir);
  for (const dir of [layout.hubHome, runtime]) mkdirSync(dir, { mode: 0o700 });
  for (const tool of ["git", "gh", "claude"])
    writeFileSync(join(bin, tool), tool, { mode: 0o755 });
  const settings = JSON.parse(
    readFileSync(join(program.cwd, "hub.json"), "utf8"),
  );
  copyFileSync(settings.signingKeyFile, paths.signingKey);
  chmodSync(paths.signingKey, 0o600);
  const socket = Bun.serve({
    unix: paths.feedSocket,
    fetch: (request) => fetch(new URL(new URL(request.url).pathname, feed)),
  });
  settings.sources.github.tokenFile = paths.hubReadToken;
  const hubJson = (repositories: readonly object[]) =>
    writeFileSync(
      paths.hubConfig,
      JSON.stringify({
        ...settings,
        sources: { github: { ...settings.sources.github, repositories } },
      }),
    );
  hubJson(settings.sources.github.repositories);

  const first = {
    hub: secret("FIRSTHUB"),
    dispatcher: secret("FIRSTDISPATCHER"),
    publish: secret("FIRSTPUBLISH"),
    agent: "sk-ant-oat01-FIRSTAGENT-abcdefgh",
  };
  for (const role of ROLES)
    forge.answers.set(
      first[role],
      forge.works(role === "publish" ? undefined : ENDS[role]),
    );
  const secrets: string[] = Object.values(first);
  const saved = {
    hub: paths.hubReadToken,
    dispatcher: paths.dispatcherReadToken,
    publish: paths.publishToken,
    agent: paths.agentEnv,
  };
  const given = (name: string, value: string) => {
    secrets.push(value);
    const path = join(root, `given-${name}`);
    writeFileSync(path, `${value}\n`, { mode: 0o600 });
    return path;
  };
  const calls = join(root, "calls");
  /** What tells this machine that it has joined. */
  const enrollment = {
    key: join(paths.dispatcherDir, "hub.json"),
    record: join(layout.etcDir, "join.json"),
  };

  async function run({
    values = {},
    types,
    isBehind = false,
    input,
  }: RunOptions = {}) {
    const driver: DriverInput = {
      layout,
      installed,
      values,
      login: ALICE,
      github: forge.url,
      bin,
      bun: join(program.cwd, "bun"),
      calls,
      ...input,
    };
    const command = [
      process.execPath,
      "--no-env-file",
      DRIVER,
      JSON.stringify(driver),
    ];
    const env = { ...process.env, XDG_RUNTIME_DIR: runtime };
    if (types === undefined) {
      const child = Bun.spawn(command, {
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        child.stdout.text(),
        child.stderr.text(),
        child.exited,
      ]);
      const wasKilled = child.signalCode === "SIGKILL";
      const ran = { exitCode: wasKilled ? null : exitCode, stdout, stderr };
      expectNoSecret(stdout + stderr);
      return ran;
    }
    let seen = "";
    const left = [...types];
    const behind = ["bash", "-c", 'set -m; "$@" & wait $!', "bash"];
    const child = Bun.spawn(isBehind ? [...behind, ...command] : command, {
      env,
      timeout: 60_000,
      terminal: {
        data(terminal, data) {
          seen += new TextDecoder().decode(data);
          const [next] = left;
          if (next === undefined || !seen.includes(next[0])) return;
          left.shift();
          if (next[1] !== CTRL_C) return void terminal.write(next[1]);
          // Before that, the terminal itself would end the run.
          const whenRaw = setInterval(() => {
            if (!terminal.closed && terminal.localFlags & ICANON) return;
            clearInterval(whenRaw);
            if (!terminal.closed) terminal.write(CTRL_C);
          }, 2);
        },
      },
    });
    const exitCode = await child.exited;
    expectNoSecret(seen);
    return { exitCode, stdout: seen.replaceAll("\r", ""), stderr: "" };
  }

  /** Neither the output nor a command, its arguments or its surroundings. */
  function expectNoSecret(output: string) {
    const all = output + (existsSync(calls) ? readFileSync(calls, "utf8") : "");
    for (const piece of secrets.flatMap(pieces))
      expect(all.includes(piece)).toBe(false);
  }

  /** The saved files, and which files they are: a file written again is another. */
  const files = () =>
    Object.fromEntries(
      Object.entries(saved).map(([name, path]) => [
        name,
        existsSync(path)
          ? `${statSync(path).ino} ${readFileSync(path, "utf8")}`
          : "missing",
      ]),
    );
  const tokenOf = (name: keyof typeof saved) =>
    readFileSync(saved[name], "utf8").trim();
  return {
    root,
    paths,
    forge,
    first,
    saved,
    stage,
    given,
    hubJson,
    run,
    files,
    tokenOf,
    enrollment,
    /** How often the harness was installed. */
    installs: () =>
      readFileSync(calls, "utf8")
        .split("\n")
        .filter((line) => line.includes('"--trust-key"')).length,
    /** The first run, with its secrets in files. */
    async prepare(more: MainOptions = {}) {
      const values = {
        ...more,
        repository: SLUG,
        "hub-token-file": given("hub", first.hub),
        "dispatcher-token-file": given("dispatcher", first.dispatcher),
        "publish-token-file": given("publish", first.publish),
        agent: "claude",
        "agent-token-file": given("agent", first.agent),
      };
      expectSpawnExit(await run({ values }), 0, "the first run");
      forge.asked.length = 0;
    },
    [Symbol.dispose]() {
      forge.stop();
      void socket.stop(true);
      rmSync(root, { recursive: true, force: true });
    },
  };
}
type Machine = ReturnType<typeof machine>;

/** A machine after its first run, in which somebody said yes to everything. */
async function prepared() {
  const one = machine();
  await one.prepare();
  copyFileSync(joined.enrollment.key, one.enrollment.key);
  copyFileSync(joined.enrollment.record, one.enrollment.record);
  return one;
}

/** A new token that GitHub takes, as the person pastes it. */
function fresh(one: Machine, name: string, ids = {}) {
  const token = secret(`NEW${name.toUpperCase()}`);
  one.forge.answers.set(token, one.forge.works("2027-08-03 00:00:00 UTC", ids));
  return { token, file: one.given(`new-${name}`, token) };
}

test("with nothing missing a run asks nothing, says what it found, and changes no secret", async () => {
  using one = await prepared();
  const before = one.files();
  const ran = await one.run();
  expectSpawnExit(ran, 0, "the second run");
  expect(ran.stderr).toBe("");
  expect(ran.stdout).toStartWith(COMPLETE);
  expect(ran.stdout).toMatch(JOINED);
  expect(one.files()).toEqual(before);
  expect(one.installs()).toBe(1);
  // One look per token, and the publishing token's own check of its rights.
  expect(one.forge.asked.toSorted()).toEqual(
    [
      `${one.first.hub} /repos/${SLUG}`,
      `${one.first.dispatcher} /repos/${SLUG}`,
      `${one.first.publish} /repos/${SLUG}`,
      `${one.first.publish} /repos/${SLUG}/pulls`,
    ].toSorted(),
  );

  // The same on a terminal, which it then leaves alone, also in the background.
  for (const isBehind of [false, true]) {
    const shown = await one.run({ types: [], isBehind });
    expectSpawnExit(shown, 0, `on a terminal, in the background: ${isBehind}`);
    expect(shown.stdout).toStartWith(COMPLETE);
    expect(shown.stdout).toMatch(JOINED);
    expect(shown.stdout).not.toMatch(/hidden|\[y\/N\]|owner\/name/);
    expect(one.files()).toEqual(before);
  }
  // Nothing was given, so nothing was laid ready either.
  expect(existsSync(join(one.stage, "secrets"))).toBe(false);
}, 60_000);

test("directories that the machine owner allowed stay while the harness matches", async () => {
  using one = await prepared();
  const path = one.paths.harnessInstallation;
  const change = (changed: object) =>
    writeFileSync(
      path,
      JSON.stringify({
        ...JSON.parse(readFileSync(path, "utf8")),
        ...changed,
      }),
    );
  change({ dependencyDirs: ["node_modules"] });
  const allowed = readFileSync(path, "utf8");
  const kept = await one.run();
  expectSpawnExit(kept, 0, "the second run");
  expect(kept.stdout).toContain(
    "it was not installed again. Allowed dependency directories: node_modules",
  );
  expect(readFileSync(path, "utf8")).toBe(allowed);
  expect(one.installs()).toBe(1);

  // A changed program has to be pinned anew, which empties the list and says so.
  writeFileSync(join(one.root, "bin", "claude"), "a newer claude");
  const again = await one.run();
  expectSpawnExit(again, 0, "after an update of the tool");
  expect(again.stdout).toContain(
    "Removed allowed dependency directories: node_modules.",
  );
  expect(one.installs()).toBe(2);
  // So does a harness that somebody changed after its install.
  writeFileSync(
    join(one.paths.harnessHome, "harness", "a", "jig"),
    "another harness",
  );
  expectSpawnExit(await one.run(), 0, "after a change of the harness");
  expect(one.installs()).toBe(3);
}, 60_000);

test.each([...ROLES])(
  "a refused %s token is asked for alone, and what was typed before does not count",
  async (role) => {
    using one = await prepared();
    one.forge.answers.delete(one.first[role]);
    const before = one.files();
    const { token } = fresh(one, role);
    const ran = await one.run({
      types: [
        // While the tokens are tested: the question has not come yet.
        ["tested at GitHub now", "typed-too-early\n"],
        [`New ${WHAT[role]} (hidden): `, `${token}\n`],
      ],
    });
    expectSpawnExit(ran, 0, "the run");
    expect(ran.stdout).toContain(
      "GitHub refuses it (401). It has ended or was deleted",
    );
    expect(ran.stdout).not.toContain("Nothing is missing");
    for (const other of ROLES)
      expect(ran.stdout.includes(ASKED[other])).toBe(other === role);
    expect(ran.stdout).not.toMatch(/\[y\/N\]|owner\/name|setup token/);
    expect(one.tokenOf(role)).toBe(token);
    expect(statSync(one.saved[role]).mode & 0o777).toBe(0o600);
    expect({ ...one.files(), [role]: "" }).toEqual({ ...before, [role]: "" });
    if (role === "dispatcher")
      expect(
        readFileSync(
          join(one.root, "agents-home/.config/gh/hosts.yml"),
          "utf8",
        ),
      ).toBe(`${token}\n`);

    const again = await one.run();
    expectSpawnExit(again, 0, "the run after it");
    expect(again.stdout).toContain("works until 3 August 2027");
    expect(again.stdout).toContain("there is no question");
  },
  60_000,
);

test("a missing token is asked for, and one of another repository does not take its place", async () => {
  using one = await prepared();
  rmSync(one.saved.publish);
  const before = one.files();
  const other = fresh(one, "other", { id: 2002 });
  const refused = await one.run({
    values: { "publish-token-file": other.file },
  });
  expectSpawnExit(refused, 2, "a token of another repository");
  expect(refused.stderr).toContain(
    "The publishing token reaches another repository than the one this Hub works on",
  );
  expect(one.files()).toEqual(before);

  const { token } = fresh(one, "publish");
  const ran = await one.run({
    types: [["Publishing token (hidden): ", `${token}\n`]],
  });
  expectSpawnExit(ran, 0, "the run");
  expect(ran.stdout).toContain("Publishing token: not saved yet");
  expect(one.tokenOf("publish")).toBe(token);
}, 60_000);

const MOVED = { Location: "https://api.github.com/repositories/1001" };
test.each<[string, Answer, string]>([
  ["403", () => body(403, "Forbidden"), "(GitHub answered 403)"],
  ["404", () => body(404, "Not Found"), "(GitHub answered 404)"],
  ["429", () => body(429, "Too many requests"), "(GitHub answered 429)"],
  ["500", () => new Response("", { status: 500 }), "(GitHub answered 500)"],
  ["503", () => new Response("<html>", { status: 503 }), "answered 503"],
  ["no answer", () => new Promise(() => undefined), "GitHub did not answer"],
  ["no JSON", () => new Response("<html>"), "without JSON"],
  ["a moved repository", () => body(301, "Moved Permanently", MOVED), "moved"],
])(
  "%s is no reason to replace a token: the run stops and says so",
  async (_what, answer, says) => {
    using one = await prepared();
    one.forge.answers.set(one.first.dispatcher, answer);
    const before = one.files();
    const { file } = fresh(one, "dispatcher");
    for (const values of [{}, { "dispatcher-token-file": file }]) {
      const ran = await one.run({ values });
      expectSpawnExit(ran, 2, "the run");
      expect(ran.stderr).toContain(
        "Stopped at the saved dispatcher read token.",
      );
      expect(ran.stderr).toContain(says);
      expect(ran.stderr).toContain("No saved token was changed.");
      expect(one.files()).toEqual(before);
    }
  },
  60_000,
);

test("another repository under the same name stops the run", async () => {
  using one = await prepared();
  const before = one.files();
  for (const ids of [{ id: 2002 }, { ownerId: 7 }]) {
    for (const role of ROLES)
      one.forge.answers.set(one.first[role], one.forge.works(undefined, ids));
    const ran = await one.run();
    expectSpawnExit(ran, 2, "the run");
    expect(ran.stderr).toContain(
      `GitHub now has a different one under the name ${SLUG}. No saved token was changed.`,
    );
    expect(one.files()).toEqual(before);
  }
}, 60_000);

test("a token that GitHub still takes is not replaced by a given one", async () => {
  using one = await prepared();
  const before = one.files();
  const { token, file } = fresh(one, "hub");
  const values = { "hub-token-file": file };
  const kept = await one.run({ values });
  expectSpawnExit(kept, 2, "while the saved one works");
  expect(kept.stderr).toContain(
    "GitHub still takes the saved hub read token, so it was not replaced by the one you gave. No saved token was changed.",
  );
  expect(one.files()).toEqual(before);

  one.forge.answers.delete(one.first.hub);
  expectSpawnExit(await one.run({ values }), 0, "after it was deleted");
  expect(one.tokenOf("hub")).toBe(token);
}, 60_000);

test("two roles never share a token", async () => {
  using one = await prepared();
  one.forge.answers.delete(one.first.publish);
  const before = one.files();
  // The given one equals a saved one, which the person's own process can't see.
  const values = {
    "publish-token-file": one.given("equal", one.first.dispatcher),
  };
  const ran = await one.run({ values });
  expectSpawnExit(ran, 2, "a given token that is saved for another role");
  expect(ran.stderr).toContain("The three GitHub tokens must be different");
  expect(one.files()).toEqual(before);

  writeFileSync(one.saved.publish, `${one.first.dispatcher}\n`);
  const equal = await one.run();
  expectSpawnExit(equal, 2, "two equal saved tokens");
  expect(equal.stderr).toContain(
    "The saved dispatcher read token and publishing token are the same token, and each needs its own. No saved token was changed.",
  );
}, 60_000);

test("a saved file that is not private, not its account's or a link is not read", async () => {
  using one = await prepared();
  const path = one.saved.dispatcher;
  const aside = join(one.root, "aside");
  const check = async (input?: Partial<DriverInput>) => {
    one.forge.asked.length = 0;
    const ran = await one.run(input ? { input } : {});
    expectSpawnExit(ran, 2, "the run");
    expect(ran.stderr).toContain("must be a private file of jig-agents");
    expect(ran.stderr).toContain("Nothing was changed.");
    // Not one token goes to GitHub.
    expect(one.forge.asked).toEqual([]);
  };
  for (const mode of [0o640, 0o604, 0o400]) {
    chmodSync(path, mode);
    await check();
  }
  chmodSync(path, 0o600);
  linkSync(path, aside);
  await check();
  rmSync(path);
  symlinkSync(aside, path);
  await check();
  rmSync(path);
  mkdirSync(path);
  await check();
  rmSync(path, { recursive: true });
  renameSync(aside, path);
  await check({ agentsUid: (process.getuid?.() ?? 0) + 1 });
  chmodSync(one.paths.publisherConfig, 0o644);
  await check();
  chmodSync(one.paths.publisherConfig, 0o600);
  expectSpawnExit(await one.run(), 0, "put right again");
}, 90_000);

test("a saved Claude sign-in is never asked for, and only --agent-token-file replaces it", async () => {
  using one = await prepared();
  const next = "sk-ant-oat01-NEXTAGENT-hgfedcba";
  const values = { "agent-token-file": one.given("next-agent", next) };
  writeFileSync(
    one.saved.agent,
    `${readFileSync(one.saved.agent, "utf8")}HTTPS_PROXY=http://proxy.example\n`,
  );
  const before = one.files();
  const refused = await one.run({ values });
  expectSpawnExit(refused, 2, "a file with more in it");
  expect(refused.stderr).toContain("replacing it would lose the rest");
  expect(one.files()).toEqual(before);
  expectSpawnExit(await one.run(), 0, "the file stays as it is");

  writeFileSync(
    one.saved.agent,
    `CLAUDE_CODE_OAUTH_TOKEN=${one.first.agent}\n`,
  );
  expectSpawnExit(await one.run({ values }), 0, "the new sign-in");
  expect(one.tokenOf("agent")).toBe(`CLAUDE_CODE_OAUTH_TOKEN=${next}`);

  rmSync(one.saved.agent);
  const ran = await one.run({
    types: [["setup token (hidden): ", `${one.first.agent}\n`]],
  });
  expectSpawnExit(ran, 0, "a missing sign-in");
  expect(ran.stdout).toContain("Claude Code sign-in: not there, or ended");
  expect(ran.stdout).not.toContain("read token (hidden)");
  expect(one.tokenOf("agent")).toBe(
    `CLAUDE_CODE_OAUTH_TOKEN=${one.first.agent}`,
  );
}, 90_000);

test("without a terminal a refused token names the option that gives a new one", async () => {
  using one = await prepared();
  one.forge.answers.delete(one.first.publish);
  const before = one.files();
  // A killed run left a token that it had been given.
  mkdirSync(join(one.stage, "secrets"), { recursive: true, mode: 0o700 });
  const left = join(one.stage, "secrets", ".jig-install-0123456789ab");
  writeFileSync(left, one.first.hub, { mode: 0o600 });
  const ran = await one.run();
  expectSpawnExit(ran, 2, "the run");
  expect(ran.stdout).toContain("Publishing token: GitHub refuses it (401)");
  expect(ran.stderr).toContain(
    "there is no terminal to ask for it: pass its secret file with --publish-token-file",
  );
  expect(one.files()).toEqual(before);
  expect(existsSync(left)).toBe(false);

  // Also when the run stops before any question.
  one.forge.answers.set(one.first.hub, () => body(403, "Forbidden"));
  writeFileSync(left, one.first.hub, { mode: 0o600 });
  expectSpawnExit(await one.run(), 2, "an early stop");
  expect(existsSync(left)).toBe(false);
}, 60_000);

test("Ctrl-C right before a question, and at it, ends the run", async () => {
  using one = await prepared();
  one.forge.answers.delete(one.first.hub);
  const before = one.files();
  for (const at of ["sign-in: saved", "New hub read token (hidden): "]) {
    const ran = await one.run({ types: [[at, CTRL_C]] });
    expectSpawnExitNot(ran, 0, "Ctrl-C");
    expect(ran.stdout).not.toContain("the run is over");
    expect(one.files()).toEqual(before);
  }
}, 60_000);

test("a Hub that works on another repository, or an agent tool that is another, is left alone", async () => {
  using one = await prepared();
  const before = one.files();
  const elsewhere = await one.run({ values: { repository: "acme/app" } });
  expectSpawnExit(elsewhere, 2, "another repository");
  expect(elsewhere.stderr).toContain(
    `This Hub works on ${SLUG}, not on acme/app.`,
  );
  const codex = await one.run({ values: { agent: "codex" } });
  expectSpawnExit(codex, 2, "another tool");
  expect(codex.stderr).toContain("use another tool than Codex already");
  expect(one.files()).toEqual(before);
}, 60_000);

test("a run killed at any change of a file is finished by the next one", async () => {
  const replaced = async () => {
    const one = await prepared();
    const values: Record<string, string> = {};
    const next: Partial<Record<Role | "agent", string>> = {};
    for (const role of ROLES) {
      one.forge.answers.delete(one.first[role]);
      const { token, file } = fresh(one, role);
      values[`${role}-token-file`] = file;
      next[role] = token;
    }
    const agent = "sk-ant-oat01-NEXTAGENT-hgfedcba";
    values["agent-token-file"] = one.given("next-agent", agent);
    next.agent = `CLAUDE_CODE_OAUTH_TOKEN=${agent}`;
    return { one, values, next };
  };
  const names = ["hub", "dispatcher", "publish", "agent"] as const;
  const whole = await replaced();
  const steps = join(whole.one.root, "steps");
  expectSpawnExit(
    await whole.one.run({ values: whole.values, input: { steps } }),
    0,
    "a whole run",
  );
  const count = readFileSync(steps, "utf8").trim().split("\n").length;
  whole.one[Symbol.dispose]();
  // Four secrets, each opened, written and renamed.
  expect(count).toBe(12);

  async function killAt(killAt: number) {
    const { one, values, next } = await replaced();
    using _ = one;
    const old = {
      ...one.first,
      agent: `CLAUDE_CODE_OAUTH_TOKEN=${one.first.agent}`,
    };
    expectSpawnKilled(await one.run({ values, input: { killAt } }), "the run");
    const done = Math.floor((killAt - 1) / 3);
    // Each is the old one or the new one, whole.
    for (const [at, name] of names.entries())
      expect({ killAt, name, text: one.tokenOf(name) }).toEqual({
        killAt,
        name,
        text: (at < done ? next[name] : old[name]) ?? "",
      });
    // What is new already is not asked for again, and the rest is.
    const look = await one.run();
    expectSpawnExit(look, done >= 3 ? 0 : 2, "a look");
    for (const [at, role] of ROLES.entries()) {
      const line = look.stdout
        .split("\n")
        .find((one) => one.toLowerCase().includes(`  ${WHAT[role]}: `));
      expect(line).toContain(
        at < done ? "works until 3 August 2027" : "GitHub refuses it (401)",
      );
    }
    // A secret that the killed run wrote beside its file is gone as well.
    const noLeftover = () => {
      for (const dir of [join(one.root, "hub-home"), one.paths.dispatcherDir])
        expect(
          readdirSync(dir).filter((file) => file.startsWith(".jig-install-")),
        ).toEqual([]);
    };
    if (done >= 3) noLeftover();
    expectSpawnExit(await one.run({ values }), 0, "the next run");
    for (const name of names) expect(one.tokenOf(name)).toBe(next[name] ?? "");
    noLeftover();
  }
  let next = 1;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (next <= count) await killAt(next++);
    }),
  );
}, 180_000);

test("after a no, each run on a terminal asks again whether the machine joins", async () => {
  using one = machine();
  await one.prepare();
  const unasked = await one.run();
  expectSpawnExit(unasked, 0, "without a terminal");
  expect(unasked.stdout).toContain(NOBODY);
  for (const answer of ["n\n", "\n"]) {
    const ran = await one.run({ types: [["[y/N] ", answer]] });
    expectSpawnExit(ran, 0, "a no");
    expect(ran.stdout.split(QUESTION)).toHaveLength(2);
    expect(ran.stdout).toContain(NOBODY);
    // Only the join is open, and a run that asks doesn't say that nothing is.
    expect(ran.stdout).not.toContain("is the Tailscale name of this machine");
    expect(ran.stdout).not.toContain(COMPLETED);
    expect(ran.stdout).not.toContain("this machine has joined");
  }
  expect(existsSync(one.enrollment.key)).toBe(false);
  expect(existsSync(one.enrollment.record)).toBe(false);
}, 60_000);

test("--join on a machine that has joined asks nothing and joins no second time", async () => {
  using one = await prepared();
  const key = readFileSync(one.enrollment.key, "utf8");
  const before = await administer("hosts");
  const ran = await one.run({ types: [], values: { join: SLUG } });
  expectSpawnExit(ran, 0, "with the option");
  expect(ran.stdout).toStartWith(COMPLETE);
  expect(ran.stdout).toMatch(JOINED);
  expect(ran.stdout).not.toContain("asks to join with the code");
  const other = await one.run({ values: { join: "acme/other" } });
  expectSpawnExit(other, 2, "another repository");
  expect(other.stderr).toContain('--join names "acme/other"');
  expect(readFileSync(one.enrollment.key, "utf8")).toBe(key);
  expect(await administer("hosts")).toBe(before);
}, 60_000);

// This one ends the machine whose key the others have, so it is the last.
test("a machine that somebody ended is not asked about until its key is gone", async () => {
  using one = await prepared();
  const { hostId } = JSON.parse(readFileSync(one.enrollment.record, "utf8"));
  await administer("revoke", "host", hostId);
  const runs: RunOptions[] = [
    {},
    { types: [] },
    { types: [], isBehind: true },
    { types: [], values: { join: SLUG } },
  ];
  for (const how of runs) {
    const ran = await one.run(how);
    expectSpawnExit(ran, 0, JSON.stringify(how));
    expect(ran.stdout).toStartWith(COMPLETE);
    expect(ran.stdout).toContain("someone ended that at the Hub");
    expect(ran.stdout).not.toMatch(/\[y\/N\]|Nobody said yes|asks to join/);
  }
  const hosts = async (): Promise<{ hostId: string; status: string }[]> =>
    JSON.parse(await administer("hosts"));
  expect(await hosts()).toMatchObject([{ hostId, status: "revoked" }]);

  rmSync(one.enrollment.key);
  const again = await one.run({ types: [["[y/N] ", "y\n"]] });
  expectSpawnExit(again, 0, "a yes without the old key");
  expect(again.stdout).not.toContain(COMPLETED);
  expect(again.stdout).toContain("asks to join with the code");
  expect(again.stdout).toMatch(JOINED);
  const active = (await hosts()).filter(({ status }) => status === "active");
  expect(active).toHaveLength(1);
  expect(active[0]?.hostId).not.toBe(hostId);
}, 90_000);
