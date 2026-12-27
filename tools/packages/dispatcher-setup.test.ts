// How a repository has its workspace prepared: by the commands that the base
// commit's .config/jig.yaml lists, in order, in the isolation of the install.
// What the checked-out commit says instead does not count, nothing of the
// host's user is in reach, and a command that fails says what it said last.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  watch,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { prepareWorkspace } from "../../packages/dispatcher/src/host/dependencies.ts";
import {
  parseSetup,
  readSetup,
  registriesOf,
} from "../../packages/dispatcher/src/host/setup.ts";
import {
  attemptWorkspace,
  type PreparationTurns,
  WORKSPACE,
} from "../../packages/dispatcher/src/host/workspace.ts";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { unshimmedGit } from "../../lib/test-helpers/unshimmed-git.ts";
import { atMost } from "../../packages/dispatcher/src/turns.ts";
import { git } from "../plugin/artifact.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";

const SLOW = 60_000;
const never = new AbortController().signal;

const configured = (setup: unknown, more: object = {}) => ({
  ".config/jig.yaml": JSON.stringify({ workspace: { setup, ...more } }),
});

describe("the workspace section", () => {
  test("gives its commands in order and the minutes for all of them", () => {
    expect(parseSetup("")).toEqual({ minutes: 5 });
    expect(parseSetup("gates: { command: x }")).toEqual({ minutes: 5 });
    expect(parseSetup("workspace: { setup: [] }")).toEqual({
      commands: [],
      minutes: 5,
    });
    expect(
      parseSetup(
        "workspace:\n  setup:\n    - pnpm install\n    - make\n  setup_timeout_minutes: 20\n",
      ),
    ).toEqual({ commands: ["pnpm install", "make"], minutes: 20 });
  });

  test.each([
    ["no YAML", "workspace: [", "it is not YAML"],
    ["no mapping", "../elsewhere", "it is not a mapping"],
    ["a section of another kind", "workspace: yes", "not a mapping"],
    ["one command", "workspace: { setup: make }", "not a list of commands"],
    ["an empty command", "workspace: { setup: [' '] }", "not a list"],
    ["a number", "workspace: { setup: [1] }", "not a list of commands"],
    ["a misspelt field", "workspace: { setpu: [make] }", "field, setpu"],
    ["no time", "workspace: { setup_timeout_minutes: 0 }", "from 1 to 60"],
    [
      "too much time",
      "workspace: { setup_timeout_minutes: 61 }",
      "from 1 to 60",
    ],
    [
      "a time in words",
      "workspace: { setup_timeout_minutes: 5m }",
      "from 1 to 60",
    ],
  ])("is refused with %s", (_what, text, reason) => {
    expect(() => parseSetup(text)).toThrow(reason);
  });
});

describe("mise tools of the base commit", () => {
  let scratch: string;
  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "jig-mise-setup-"));
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  test("are read from the base commit, not from the checked-out one", async () => {
    const clone = join(scratch, "clone");
    mkdirSync(clone);
    git(clone, ["init", "-q"]);
    git(clone, ["config", "user.name", "Jig"]);
    git(clone, ["config", "user.email", "jig@example"]);
    writeFileSync(join(clone, "mise.toml"), '[tools]\nbiome = "1"\n');
    writeFileSync(
      join(clone, ".mise.toml"),
      '[tools]\nbiome = ["2.1.3", "2.1.4"]\n',
    );
    git(clone, ["add", "."]);
    git(clone, ["commit", "-q", "-m", "base"]);
    const base = git(clone, ["rev-parse", "HEAD"]).trim();
    writeFileSync(join(clone, ".mise.toml"), '[tools]\nbiome = "9.9.9"\n');
    git(clone, ["commit", "-q", "-am", "head"]);
    const head = git(clone, ["rev-parse", "HEAD"]).trim();
    const read = async (sha: string) =>
      await readSetup(async (args) => git(clone, [...args]), sha, never);
    expect((await read(base)).tools).toEqual([
      { name: "biome", version: "2.1.3", source: ".mise.toml" },
      { name: "biome", version: "2.1.4", source: ".mise.toml" },
    ]);
    expect((await read(head)).tools).toEqual([
      { name: "biome", version: "9.9.9", source: ".mise.toml" },
    ]);
  });

  test("refuse an attempt before any command runs when the host lacks a pinned tool", async () => {
    const root = join(scratch, "missing");
    mkdirSync(join(root, "workspace"), { recursive: true });
    mkdirSync(join(root, "mise", "installs"), { recursive: true });
    await expect(
      prepareWorkspace(
        root,
        join(root, "workspace"),
        {
          minutes: 5,
          lockfiles: [],
          tools: [{ name: "biome", version: "9.9.9", source: ".mise.toml" }],
        },
        never,
        { env: { MISE_DATA_DIR: join(root, "mise"), HOME: root } },
      ),
    ).rejects.toThrow(
      "The base commit pins biome 9.9.9 (.mise.toml), which is not installed on this host under mise",
    );
    expect(readdirSync(join(root, "workspace"))).toEqual([]);
  });
});

describe.skipIf(skipsIsolation("setup"))("a workspace", () => {
  let scratch: string;
  let clones = 0;

  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "jig-setup-"));
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  /** A clone, and how to commit files to it. */
  function repository() {
    clones += 1;
    const clone = join(scratch, `clone-${clones}`);
    mkdirSync(clone);
    git(clone, ["init", "-q"]);
    git(clone, ["config", "user.name", "Jig"]);
    git(clone, ["config", "user.email", "jig@example"]);
    const commit = (files: Readonly<Record<string, string>>) => {
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(clone, name)), { recursive: true });
        writeFileSync(join(clone, name), text);
      }
      git(clone, ["add", "."]);
      git(clone, ["commit", "-q", "--allow-empty", "-m", "files"]);
      return git(clone, ["rev-parse", "HEAD"]).trim();
    };
    return { clone, commit };
  }

  function attempt(
    clone: string,
    registries: readonly string[] = [],
    preparing?: PreparationTurns,
  ) {
    const root = mkdtempSync(join(scratch, "attempt-"));
    const at = join(root, WORKSPACE);
    const workspace = attemptWorkspace(
      unshimmedGit() ?? "",
      clone,
      root,
      registries,
      preparing,
    );
    return {
      ...workspace,
      root,
      at,
      read: (name: string) => readFileSync(join(at, name), "utf8"),
    };
  }

  /** Prepare a workspace of one commit, and give why it failed, if it did. */
  async function prepared(
    files: Readonly<Record<string, string>>,
    signal = never,
  ) {
    const { clone, commit } = repository();
    const sha = commit(files);
    const made = attempt(clone);
    const failure = await made.create({ sha, base: sha }, signal).then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error.message : "unknown"),
    );
    expect(readdirSync(made.root)).not.toContain("setup-home");
    return { ...made, failure };
  }

  test(
    "is prepared by the listed commands in order, and not by the install",
    async () => {
      const { failure, read, at } = await prepared({
        ...configured([
          "echo one > order; echo kept > ~/state",
          'cat ~/state >> order && echo "two $(pwd)" >> order',
        ]),
        // The derived install would refuse this one.
        "bun.lock": "not a lockfile",
        "package.json": '{"dependencies":{"left":"1.0.0"}}',
      });
      expect(failure).toBeUndefined();
      expect(read("order")).toBe(`one\nkept\ntwo ${at}\n`);
    },
    SLOW,
  );

  /** A mise installation of `tool` at `version` under `data`, for the host. */
  function miseInstall(data: string, tool: string, version: string): string {
    const bin = join(data, "installs", tool, version, "bin");
    mkdirSync(bin, { recursive: true });
    const program = join(bin, tool);
    writeFileSync(program, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, {
      mode: 0o755,
    });
    return program;
  }

  test(
    "provides the tools the base commit pins in mise configuration, read-only",
    async () => {
      const data = join(scratch, "mise-tools");
      miseInstall(data, "biome", "2.1.3");
      const previous = process.env.MISE_DATA_DIR;
      process.env.MISE_DATA_DIR = data;
      try {
        const { failure, read } = await prepared({
          ".mise.toml": '[tools]\nbiome = "2.1.3"\n',
          ...configured([
            "biome --version > version",
            `touch ${JSON.stringify(join(data, "installs", "biome", "2.1.3", "bin", "probe"))} 2> err || true`,
          ]),
        });
        expect(failure).toBeUndefined();
        expect(read("version")).toBe("2.1.3\n");
        expect(read("err")).toContain("Read-only file system");
      } finally {
        if (previous === undefined) delete process.env.MISE_DATA_DIR;
        else process.env.MISE_DATA_DIR = previous;
      }
    },
    SLOW,
  );

  test(
    "refuses a pinned tool the host does not have, naming it before any command runs",
    async () => {
      const data = join(scratch, "mise-missing");
      mkdirSync(join(data, "installs"), { recursive: true });
      const previous = process.env.MISE_DATA_DIR;
      process.env.MISE_DATA_DIR = data;
      try {
        const { failure, at } = await prepared({
          ".mise.toml": '[tools]\nbiome = "9.9.9"\n',
          ...configured(["biome --version > ran"]),
        });
        expect(failure).toContain("biome 9.9.9");
        expect(failure).toContain(".mise.toml");
        expect(failure).toContain("not installed on this host under mise");
        expect(existsSync(join(at, "ran"))).toBe(false);
      } finally {
        if (previous === undefined) delete process.env.MISE_DATA_DIR;
        else process.env.MISE_DATA_DIR = previous;
      }
    },
    SLOW,
  );

  test(
    "with an empty list is left as it was checked out",
    async () => {
      const { failure, at } = await prepared({
        ...configured([]),
        "bun.lock": "not a lockfile",
      });
      expect(failure).toBeUndefined();
      expect(readdirSync(at).sort()).toEqual([".config", ".git", "bun.lock"]);
    },
    SLOW,
  );

  test(
    "is prepared as the base commit says, whatever the checked-out one says",
    async () => {
      const { clone, commit } = repository();
      const base = commit(configured(["echo base > who"]));
      const sha = commit(configured(["echo head > who"]));
      const made = attempt(clone);
      await made.create({ sha, base }, never);
      expect(git(made.at, ["rev-parse", "HEAD"]).trim()).toBe(sha);
      expect(made.read("who")).toBe("base\n");
      // Nor does a list count that only the checked-out commit has.
      const plain = repository();
      const without = plain.commit({ "README.md": "The app.\n" });
      const withList = plain.commit(configured(["echo head > who"]));
      const other = attempt(plain.clone);
      await other.create({ sha: withList, base: without }, never);
      expect(existsSync(join(other.at, "who"))).toBe(false);
      // A lockfile that only the checked-out commit has starts no install.
      const unlocked = repository();
      const bare = unlocked.commit({ "package.json": "{}" });
      const locked = unlocked.commit({ "bun.lock": "not a lockfile" });
      const third = attempt(unlocked.clone);
      await third.create({ sha: locked, base: bare }, never);
      await expect(
        attempt(unlocked.clone).create({ sha: locked, base: locked }, never),
      ).rejects.toThrow("The dependencies were not installed");
    },
    SLOW,
  );

  test(
    "gets a base commit that the clone lacks from its origin",
    async () => {
      const origin = repository();
      const first = origin.commit({ "README.md": "The app.\n" });
      const clone = join(scratch, "behind");
      git(scratch, ["clone", "-q", `file://${origin.clone}`, clone]);
      git(origin.clone, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
      const base = origin.commit(configured(["echo later > who"]));
      const made = attempt(clone);
      await made.create({ sha: first, base }, never);
      expect(made.read("who")).toBe("later\n");
    },
    SLOW,
  );

  test(
    "is checked out while another one waits for a fetch in the same clone",
    async () => {
      const origin = repository();
      const here = origin.commit(configured(["touch done"]));
      const clone = join(scratch, "slow-origin");
      git(scratch, ["clone", "-q", `file://${origin.clone}`, clone]);
      const [asked, answer] = [join(scratch, "asked"), join(scratch, "answer")];
      git(origin.clone, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
      git(clone, [
        ...["config", "remote.origin.uploadpack"],
        `touch '${asked}'; while [ ! -e '${answer}' ]; do sleep 0.05; done; git-upload-pack`,
      ]);
      const missing = origin.commit(configured(["touch late"]));
      const turns = atMost(1);
      const waiting = attempt(clone, [], turns);
      const fetched = waiting.create({ sha: missing, base: missing }, never);
      try {
        while (!existsSync(asked)) await Bun.sleep(20);
        const other = attempt(clone, [], turns);
        await other.create(
          { sha: here, base: here },
          AbortSignal.timeout(20_000),
        );
        expect(other.read("done")).toBe("");
      } finally {
        writeFileSync(answer, "");
        await fetched;
      }
      expect(waiting.read("late")).toBe("");
    },
    SLOW,
  );

  /** Wait for `name` to appear in `dir` via filesystem events, bounded by `timeoutMs`. */
  function waitForFile(dir: string, name: string, timeoutMs: number) {
    const target = join(dir, name);
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    let settled = false;
    let watcher: ReturnType<typeof watch> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      watcher?.close();
      outcome();
    };
    if (existsSync(target)) {
      settled = true;
      resolve();
    } else {
      watcher = watch(dir, (_event, filename) => {
        if (filename === name || existsSync(target)) finish(resolve);
      });
      watcher.on("error", (error) => finish(() => reject(error)));
      timer = setTimeout(
        () => finish(() => reject(new Error(`Timed out waiting for ${name}`))),
        timeoutMs,
      );
      if (existsSync(target)) finish(resolve);
    }
    return { promise, close: () => finish(resolve) };
  }

  test(
    "fetches in one clone while a fetch in another clone hangs",
    async () => {
      const firstOrigin = repository();
      firstOrigin.commit(configured(["touch base"]));
      const firstClone = join(scratch, "hanging-clone");
      git(scratch, ["clone", "-q", `file://${firstOrigin.clone}`, firstClone]);
      const handshake = mkdtempSync(join(scratch, "clone-fetch-"));
      const askedName = "asked";
      const asked = join(handshake, askedName);
      const answer = join(handshake, "answer");
      expectSpawnExit(
        Bun.spawnSync(["mkfifo", answer], { stdout: "pipe", stderr: "pipe" }),
        0,
        "mkfifo",
      );
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      const uploadPack = join(handshake, "upload-pack");
      writeFileSync(
        uploadPack,
        [
          "#!/bin/sh",
          'for repo in "$@"; do :; done',
          'if [ -e "$repo/.git" ] || [ -f "$repo/HEAD" ]; then',
          `  : > ${quote(asked)}`,
          `  IFS= read -r _ < ${quote(answer)}`,
          "fi",
          'exec git-upload-pack "$@"',
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      git(firstOrigin.clone, [
        "config",
        "uploadpack.allowAnySHA1InWant",
        "true",
      ]);
      git(firstClone, [
        "config",
        "remote.origin.uploadpack",
        quote(uploadPack),
      ]);
      const firstMissing = firstOrigin.commit(configured(["touch first"]));

      const secondOrigin = repository();
      secondOrigin.commit(configured(["touch base"]));
      const secondClone = join(scratch, "free-clone");
      git(scratch, [
        "clone",
        "-q",
        `file://${secondOrigin.clone}`,
        secondClone,
      ]);
      git(secondOrigin.clone, [
        "config",
        "uploadpack.allowAnySHA1InWant",
        "true",
      ]);
      const secondMissing = secondOrigin.commit(configured(["touch second"]));

      // Keep the FIFO open read-write so releasing it in finally never blocks
      // even if the first fetch fails before upload-pack opens it for reading.
      const release = openSync(answer, constants.O_RDWR | constants.O_NONBLOCK);
      const firstStop = new AbortController();
      let firstDone = false;
      let sawAsked = false;
      let hanging:
        | Promise<
            | { readonly ok: true }
            | { readonly ok: false; readonly error: unknown }
          >
        | undefined;
      let hangingOutcome:
        | { readonly ok: true }
        | { readonly ok: false; readonly error: unknown }
        | undefined;
      try {
        const askedWait = waitForFile(handshake, askedName, 20_000);
        try {
          hanging = attempt(firstClone)
            .create({ sha: firstMissing, base: firstMissing }, firstStop.signal)
            .then(
              () => {
                firstDone = true;
                return { ok: true as const };
              },
              (error: unknown) => ({ ok: false as const, error }),
            );
          const arrived = await Promise.race([
            askedWait.promise.then(() => ({ kind: "asked" as const })),
            hanging.then((outcome) => ({ kind: "ended" as const, outcome })),
          ]);
          if (arrived.kind === "ended") {
            if (!arrived.outcome.ok) throw arrived.outcome.error;
            throw new Error(
              "The first fetch ended before upload-pack marked its request",
            );
          }
          sawAsked = true;
        } finally {
          askedWait.close();
        }
        const other = attempt(secondClone);
        await other.create(
          { sha: secondMissing, base: secondMissing },
          AbortSignal.timeout(10_000),
        );
        expect(other.read("second")).toBe("");
        expect(firstDone).toBe(false);
      } finally {
        try {
          writeSync(release, "\n");
          if (!sawAsked) firstStop.abort();
          if (hanging) hangingOutcome = await hanging;
        } finally {
          closeSync(release);
        }
      }
      if (hangingOutcome && !hangingOutcome.ok) throw hangingOutcome.error;
      expect(firstDone).toBe(true);
    },
    SLOW,
  );

  test(
    "finds nothing of the host's user and cannot move its repository",
    async () => {
      const secret = join(scratch, "token");
      writeFileSync(secret, "secret-of-the-person");
      const socket = join(scratch, "agent.sock");
      const server = createServer((client) => client.end("reached"));
      await new Promise<void>((resolve) => server.listen(socket, resolve));
      process.env.JIG_TEST_SECRET = "secret-of-the-person";
      try {
        const { failure, read, at } = await prepared(
          configured([
            "env > variables; cat /proc/[0-9]*/environ > environs 2>/dev/null; true",
            `ls -A ~ / /run /run/jig > places; ls '${secret}' '${socket}' '${process.env.HOME}' >> places 2>&1; true`,
            "echo 'gitdir: /tmp/other' > .git; rm -f .git; mv .git moved; true",
          ]),
        );
        expect(failure).toBeUndefined();
        expect(read("variables")).not.toContain("secret-of-the-person");
        expect(read("environs")).toContain("HOME=/home/setup");
        expect(read("environs")).not.toContain("secret-of-the-person");
        expect(
          read("variables")
            .split("\n")
            .map((line) => line.split("=")[0])
            .filter(Boolean)
            .sort(),
        ).toEqual(["HOME", "HTTPS_PROXY", "HTTP_PROXY", "PATH", "PWD"]);
        const places = read("places");
        for (const path of [secret, socket, process.env.HOME])
          expect(places).toContain(`'${path}': No such file or directory`);
        expect(places).not.toContain("systemd");
        expect(readFileSync(join(at, ".git"), "utf8")).toContain("/worktrees/");
      } finally {
        delete process.env.JIG_TEST_SECRET;
        server.close();
      }
    },
    SLOW,
  );

  test(
    "reaches a registry that the host allows, and no address it does not",
    async () => {
      const registry = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => new Response("never over plain HTTP"),
      });
      try {
        // Asks the way out itself, so that any client's manners don't matter.
        const ask = `exec 3<>/dev/tcp/127.0.0.1/\${HTTPS_PROXY##*:}; printf 'CONNECT 127.0.0.1:${registry.port} HTTP/1.1\\r\\n\\r\\n' >&3; head -n 1 <&3 > answer`;
        const { clone, commit } = repository();
        const sha = commit(
          configured([`bash -c "${ask.replace(/[$"\\]/g, "\\$&")}"`]),
        );
        const target = { sha, base: sha };
        const refused = attempt(clone);
        await refused.create(target, never);
        expect(refused.read("answer")).toContain("403");
        const allowed = attempt(clone, [`127.0.0.1:${registry.port}`]);
        await allowed.create(target, never);
        expect(allowed.read("answer")).toContain("200");
      } finally {
        await registry.stop(true);
      }
    },
    SLOW,
  );

  test("may reach the registries of its base commit's lockfiles alone", async () => {
    const { clone, commit } = repository();
    symlinkSync("elsewhere", join(clone, "Cargo.lock"));
    const sha = commit({ "web/pnpm-lock.yaml": "", "tools/uv.lock": "" });
    const { lockfiles } = await readSetup(
      async (args) => git(clone, [...args]),
      sha,
      never,
    );
    expect(lockfiles.toSorted()).toEqual([
      "tools/uv.lock",
      "web/pnpm-lock.yaml",
    ]);
    expect(registriesOf(lockfiles).toSorted()).toEqual([
      "files.pythonhosted.org:443",
      "pypi.org:443",
      "registry.npmjs.org:443",
    ]);
  });

  test(
    "is refused by a command that fails, with the last lines it printed",
    async () => {
      const { failure, at } = await prepared(
        configured([
          "true",
          "seq 1 5000; printf '\\033[31mred\\033[0m\\n'; exit 3",
          "touch never",
        ]),
      );
      const last = Array.from({ length: 11 }, (_, index) => 4_990 + index);
      expect(failure).toStartWith('Setup command 2 of 3, "seq 1 5000;');
      expect(failure).toEndWith(
        `exit 3", failed with exit code 3\n${last.join("\n")}\nred`,
      );
      expect(existsSync(join(at, "never"))).toBe(false);
    },
    SLOW,
  );

  test(
    "is refused with what went to the error output, and no more than fits",
    async () => {
      const { failure } = await prepared(
        configured(["head -c 5000 /dev/zero | tr '\\0' x >&2; exit 3"]),
      );
      expect(failure).toEndWith(`exit code 3\n${"x".repeat(1_000)}`);
      expect(failure).not.toContain("x".repeat(1_001));
    },
    SLOW,
  );

  test(
    "names a program that the host does not have",
    async () => {
      const missing = "not found on this host, in /usr/local/bin or /usr/bin";
      const { failure } = await prepared(configured(["jig-no-such-program i"]));
      expect(failure).toContain(`jig-no-such-program: ${missing}`);
      // A script that does not start for it says so in the same way.
      const nested = await prepared({
        ...configured(["./build"]),
        build: "#!/bin/sh\njig-no-such-tool\n",
      });
      expect(nested.failure).toContain("Permission denied");
      const run = await prepared({
        ...configured(["sh build"]),
        build: "jig-no-such-tool\n",
      });
      expect(run.failure).toContain(`jig-no-such-tool: ${missing}`);
      // The repository's own file is not this host's to provide.
      const own = await prepared(configured(["./no-such-script"]));
      expect(own.failure).toContain("failed with exit code 127\n");
      expect(own.failure).not.toContain("on this host");
    },
    SLOW,
  );

  test(
    "is refused, and everything in it ended, when it is stopped",
    async () => {
      const stop = new AbortController();
      const { clone, commit } = repository();
      const sha = commit(
        configured(["(while :; do echo . >> beat; sleep 0.05; done) & wait"]),
      );
      const made = attempt(clone);
      const created = made.create({ sha, base: sha }, stop.signal).then(
        () => "prepared",
        (error: unknown) => String(error),
      );
      const beat = join(made.at, "beat");
      const until = performance.now() + 20_000;
      while (!existsSync(beat) && performance.now() < until)
        await Bun.sleep(20);
      stop.abort();
      expect(await created).toContain("was stopped");
      const beats = readFileSync(beat, "utf8");
      await Bun.sleep(300);
      expect(readFileSync(beat, "utf8")).toBe(beats);
    },
    SLOW,
  );

  test(
    "is refused when its commands take longer than they may, all together",
    async () => {
      const root = mkdtempSync(join(scratch, "late-"));
      const setup = {
        // Each command alone fits the time and only both together exceed it. A
        // loaded host has seconds to start the second one.
        commands: ["sleep 3", "echo begun; sleep 3; touch late"],
        minutes: 5 / 60,
        lockfiles: [],
      };
      await expect(prepareWorkspace(root, root, setup, never)).rejects.toThrow(
        /^Setup command 2 of 2, .* still ran when .* were over\nbegun$/,
      );
      expect(readdirSync(root)).toEqual([]);
    },
    SLOW,
  );

  test(
    "names the host's rate when a setup held to it takes longer than it may",
    async () => {
      const root = mkdtempSync(join(scratch, "held-"));
      const setup = { commands: ["sleep 30"], minutes: 1 / 60, lockfiles: [] };
      const pace = {
        within: (program: string, args: readonly string[]) => [
          program,
          ...args,
        ],
        mibPerSecond: 60,
        [Symbol.dispose]: () => undefined,
      };
      await expect(
        prepareWorkspace(root, root, setup, never, { pace }),
      ).rejects.toThrow(/ were over; .* about 60 MiB each second .* count$/);
    },
    SLOW,
  );

  test(
    "leaves nothing, even of directories that nobody may write to",
    async () => {
      const locked = (at: string) =>
        `mkdir -p ${at}/a/b && touch ${at}/a/b/c && chmod -R a-w ${at}`;
      const made = await prepared(
        configured([`${locked("~/mod")}; ${locked("mod")}`]),
      );
      expect(made.failure).toBeUndefined();
      expect(existsSync(join(made.at, "mod/a/b/c"))).toBe(true);
      await made.remove();
      expect(existsSync(made.root)).toBe(false);
    },
    SLOW,
  );

  test(
    "waits for its turn while another one is prepared",
    async () => {
      const { clone, commit } = repository();
      const sha = commit(
        configured(["date +%s%N > begun; sleep 0.5; date +%s%N > done"]),
      );
      const turns = atMost(1);
      const both = [attempt(clone, [], turns), attempt(clone, [], turns)];
      await Promise.all(
        both.map((made) => made.create({ sha, base: sha }, never)),
      );
      const [earlier, later] = both
        .map((made) => ({
          begun: BigInt(made.read("begun").trim()),
          done: BigInt(made.read("done").trim()),
        }))
        .sort((a, b) => (a.begun < b.begun ? -1 : 1));
      expect(later?.begun ?? 0n).toBeGreaterThanOrEqual(earlier?.done ?? 1n);
      // Stopped while it waits, it leaves the line and prepares nothing.
      const held = await turns(never);
      const stop = new AbortController();
      const inLine = Promise.withResolvers<void>();
      const waiting = attempt(clone, [], (signal) => {
        inLine.resolve();
        return turns(signal);
      });
      const stopped = waiting.create({ sha, base: sha }, stop.signal);
      await inLine.promise;
      stop.abort();
      await expect(stopped).rejects.toThrow("stopped before its turn");
      expect(existsSync(waiting.at)).toBe(false);
      held[Symbol.dispose]();
    },
    SLOW,
  );

  test(
    "gives its turn back when its preparation fails or is stopped",
    async () => {
      const { clone, commit } = repository();
      const turns = atMost(1);
      const failing = commit(configured(["exit 3"]));
      await expect(
        attempt(clone, [], turns).create(
          { sha: failing, base: failing },
          never,
        ),
      ).rejects.toThrow("exit code 3");
      const hanging = commit(configured(["touch begun; sleep 30"]));
      const stop = new AbortController();
      const busy = attempt(clone, [], turns);
      const stopped = busy.create({ sha: hanging, base: hanging }, stop.signal);
      while (!existsSync(join(busy.at, "begun"))) await Bun.sleep(20);
      stop.abort();
      await expect(stopped).rejects.toThrow("was stopped");
      // Neither keeps the host's turn: the next one is prepared at once.
      const fine = commit(configured(["touch done"]));
      const next = attempt(clone, [], turns);
      await next.create({ sha: fine, base: fine }, AbortSignal.timeout(20_000));
      expect(next.read("done")).toBe("");
    },
    SLOW,
  );
});
