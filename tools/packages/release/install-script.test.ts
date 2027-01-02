// Scope: the public install script, run whole by bash on a machine with a
// home of its own: what it refuses and that a refusal leaves no trace, what it
// asks, and what stands there afterwards. The channel is served on this
// machine; `claude` and the download of Bun are stand-ins.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { digestOf } from "../../../packages/harness/src/digest.ts";
import { MARKER } from "../../../packages/harness/src/path-command.ts";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  holdElsewhere,
  PLUGIN,
  type Ran,
  type ReleaseEdit,
} from "../harness/switch-fixture.ts";
import {
  keyChange,
  makeKeys,
  type TrustMachine,
  trustMachine,
  withdrawal,
} from "../harness/trust-fixture.ts";
import pin from "./bun-pin.json";
import { checkingProgram, installScript } from "./install-script.ts";

/** Each test starts `jig` several times and they run side by side, which a small machine does slowly. */
setDefaultTimeout(120_000);

const BASH = process.env.JIG_TEST_BASH ?? "/bin/bash";

let program = "";
beforeAll(async () => {
  program = await checkingProgram();
});

/** An agent tool that keeps what it was told to add. */
const claude = (folder: string, own: string): string => `#!/bin/sh
echo "$*" >> '${folder}/asked'
case "$*" in
  *"marketplace list"*) cat '${folder}/marketplaces.json' ;;
  "plugin list"*) cat '${folder}/plugins.json' ;;
  "plugin install"* | "plugin update"*)
    [ ! -e '${folder}/fails' ] || { echo "no network" >&2; exit 1; }
    echo '[{"name":"jig","source":"git","url":"https://github.com/jig-harness/jig.git","ref":"stable"}]' > '${folder}/marketplaces.json'
    echo '[{"id":"jig@jig","scope":"user","version":"0.500.0","enabled":true,"installPath":"${own}"}]' > '${folder}/plugins.json' ;;
  *) echo claude ;;
esac
`;

/** A machine with the script for its channel. `hasBun`: a Bun is on PATH; else the script downloads one. */
function newcomer({
  hasBun = true,
  keys,
  first = () => "",
}: {
  hasBun?: boolean;
  keys?: [string, string];
  /** What the checking program does before its own work. */
  first?: (m: TrustMachine) => string;
} = {}) {
  const m: TrustMachine = trustMachine();
  const bin = m.at("bin");
  const put = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode: 0o755 });
  };
  if (hasBun) symlinkSync(process.execPath, join(bin, "bun"));
  // The Bun of the download: this one, under another name.
  put(
    m.at("npm/package/bin/bun"),
    `#!/bin/sh\nexec '${process.execPath}' "$@"\n`,
  );
  const tgz = m.at("bun.tgz");
  Bun.spawnSync(["tar", "-czf", tgz, "-C", m.at("npm"), "package"]);
  const digest = digestOf(readFileSync(tgz)).replace("sha256:", "");
  put(
    join(bin, "curl"),
    `#!/bin/sh
echo "$*" >> '${m.at("curled")}'
while [ $# -gt 1 ]; do [ "$1" != --output ] || out=$2; shift; done
cp '${tgz}' "$out"
`,
  );
  const script = m.at("install.sh");
  writeFileSync(
    script,
    installScript(
      { main: keys?.[0] ?? m.main.text, spare: keys?.[1] ?? m.spare.text },
      // Every request goes to the server of the test.
      `const real = globalThis.fetch;
globalThis.fetch = (input, init) => { const url = new URL(String(input)); if (url.protocol !== "https:") throw new Error("no TLS"); return real(${JSON.stringify(m.origin)} + "/" + url.host + url.pathname, init); };
${first(m)}
${program}`,
      {
        ...pin,
        "linux-x64": digest,
        "linux-arm64": digest,
        "darwin-x64": digest,
        "darwin-arm64": digest,
      },
    ),
  );
  const agentFolder = m.at("agent");
  return {
    ...m,
    bin,
    tgz,
    script,
    /** Puts `claude` on PATH, with the plugin already there or not. */
    withClaude(hasPlugin = false) {
      const own = m.at("agent/own");
      for (const [name, text] of Object.entries({
        ...PLUGIN,
        "release.txt": "the plugin of two\n",
      }))
        put(join(own, name), text);
      writeFileSync(join(agentFolder, "marketplaces.json"), "[]");
      writeFileSync(join(agentFolder, "plugins.json"), "[]");
      put(join(bin, "claude"), claude(agentFolder, own));
      if (hasPlugin) Bun.spawnSync([join(bin, "claude"), "plugin", "install"]);
      rmSync(join(agentFolder, "asked"), { force: true });
    },
    /** Runs the script as `curl … | bash` does: from standard input, without a terminal. */
    async pipe(
      args: readonly string[] = [],
      extra: Record<string, string> = {},
      text: string | Buffer = readFileSync(script),
    ): Promise<Ran> {
      const child = Bun.spawn([BASH, "-s", "--", ...args], {
        cwd: m.at("work"),
        env: { ...m.env(), ...extra },
        stdin: new Uint8Array(Buffer.from(text)),
        stdout: "pipe",
        stderr: "pipe",
        // A session of its own has no terminal to ask on.
        detached: true,
      });
      const [stdout, stderr] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return {
        exitCode: child.exitCode,
        signalCode: child.signalCode?.toString(),
        stdout,
        stderr,
      };
    },
    /** The same on a terminal, where a person types `answer` when asked. */
    async onTerminal(answer: string): Promise<{ code: number; said: string }> {
      let said = "";
      let isAnswered = false;
      const child = Bun.spawn([BASH, script], {
        cwd: m.at("work"),
        env: m.env(),
        terminal: {
          cols: 200,
          rows: 50,
          data(terminal, bytes) {
            said += Buffer.from(bytes).toString("utf8");
            if (!isAnswered && said.includes("Go on?")) {
              isAnswered = true;
              terminal.write(answer);
            }
          },
        },
      });
      return { code: await child.exited, said };
    },
    leftovers: () =>
      Array.from(
        new Bun.Glob("{jig-install,jig-first-skill}*").scanSync({
          cwd: m.scratch,
          onlyFiles: false,
        }),
      ),
  };
}
/** A signed list whose plugin is not the one in its file, which only the installation itself finds out. */
const withOtherPlugin: NonNullable<ReleaseEdit["list"]> = (list) => ({
  ...list,
  parts: {
    ...list.parts,
    plugin: { ...list.parts.plugin, tree: `sha256:${"0".repeat(64)}` },
  },
});

type Newcomer = ReturnType<typeof newcomer>;

/** The script is refused for `reason` and the home is as before. */
async function expectNoTrace(
  m: Newcomer,
  reason: string,
  args: readonly string[] = [],
): Promise<Ran> {
  const before = m.contents();
  const ran = await m.pipe(args);
  expectSpawnExitNot(ran, 0);
  expect(ran.stderr).toMatch(new RegExp(reason));
  expect(m.contents()).toEqual(before);
  expect(m.leftovers()).toEqual([]);
  return ran;
}

describe.skipIf(
  skipsOnWindows("file-system", "the script is for Linux and macOS"),
)("the install script", () => {
  test.concurrent("installs the newest release of the channel, adds the plugin and runs a skill", async () => {
    using m = newcomer();
    m.withClaude();
    m.show("stable", { release: m.publish("two", 2) });
    const ran = await m.pipe();
    expectSpawnExit(ran, 0);
    expect(ran.stdout).toContain(
      "(release 2) is installed, and its skill code-stats ran",
    );
    expect(ran.stdout).not.toContain("It changes what is here already");
    expect(m.record()).toMatchObject({
      sequence: 2,
      trustedKey: m.main.text,
      keyChanges: 0,
      tools: [{ id: "claude-code", program: join(m.bin, "claude") }],
    });
    expect(m.seen()).toMatchObject({
      channel: "stable",
      first: { mainKey: m.main.text, spareKey: m.spare.text },
      checkedAtMs: expect.any(Number),
    });
    expect(m.agentAsked().filter((line) => / install /.test(line))).toEqual([
      "plugin install jig --marketplace https://github.com/jig-harness/jig.git#stable",
    ]);
    expect(existsSync(m.crontab)).toBe(false);
    expect(m.leftovers()).toEqual([]);
    expect(m.downloads()).toEqual([]);
    // The machine goes on by itself from here.
    m.show("stable", { release: m.publish("three", 3) });
    expectSpawnExit(
      await m.command(["upgrade", "--no-tool-update"]),
      0,
      "the next upgrade",
    );
    expect(m.record().sequence).toBe(3);
  });

  test.concurrent("takes the channel and the number it is given", async () => {
    using m = newcomer();
    const two = m.publish("two", 2);
    m.show("latest", { release: m.publish("three", 3) });
    m.show("stable", { release: two });
    const ran = await m.pipe(["--channel", "latest", "--release", "2"]);
    expectSpawnExit(ran, 0);
    expect(m.record().sequence).toBe(2);
    expect(m.seen().channel).toBe("latest");
  });

  test.concurrent("a machine without Bun gets the pinned one, and jig uninstall leaves nothing", async () => {
    using m = newcomer({ hasBun: false });
    const before = m.contents();
    m.show("stable", { release: m.publish("two", 2) });
    const ran = await m.pipe();
    expectSpawnExit(ran, 0);
    const bun = join(m.jigHome, "bun", pin.version, "bun");
    const link = join(m.home, ".local/bin/bun");
    expect(existsSync(bun)).toBe(true);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(m.at("curled"), "utf8")).toMatch(
      new RegExp(
        `https://registry\\.npmjs\\.org/@oven/bun-(?:linux|darwin)-(?:x64|aarch64)/-/bun-\\S+-${pin.version}\\.tgz`,
      ),
    );
    // No answer may send the request on to another host.
    expect(readFileSync(m.at("curled"), "utf8")).not.toMatch(
      /--location|(?:^| )-\w*L/m,
    );
    expect(readFileSync(join(m.home, ".local/bin/jig"), "utf8")).toContain(bun);
    const gone = await m.command(["uninstall", "--machine", "--yes"]);
    expectSpawnExit(gone, 0);
    const left = Object.keys(m.contents()).filter(
      (name) => !(name in before) && !/^\.(?:local|config|cache)/.test(name),
    );
    expect(left).toEqual([]);
    expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
    expect(existsSync(join(m.home, ".local/bin/jig"))).toBe(false);
  });

  test.concurrent("a Bun that cannot be removed keeps the installation, so the uninstall can be run again", async () => {
    using m = newcomer({ hasBun: false });
    m.show("stable", { release: m.publish("two", 2) });
    expectSpawnExit(await m.pipe(), 0);
    const folder = join(m.jigHome, "bun", pin.version);
    chmodSync(folder, 0o555);
    const ran = await m.command(["uninstall", "--machine", "--yes"]);
    chmodSync(folder, 0o755);
    expectSpawnExitNot(ran, 0);
    expect(existsSync(m.recordFile)).toBe(true);
    expectSpawnExit(await m.jig(["uninstall", "--machine", "--yes"]), 0);
    expect(existsSync(m.jigHome)).toBe(false);
  });

  test.concurrent("a Bun of another digest is refused before anything of it runs", async () => {
    using m = newcomer({ hasBun: false });
    m.show("stable", { release: m.publish("two", 2) });
    writeFileSync(m.tgz, "another file");
    const ran = await expectNoTrace(
      m,
      "the download of Bun is not the file that this script names",
    );
    expectSpawnExit(ran, 4);
    expect(m.asked).toEqual([]);
  });

  test.concurrent("an older Bun on the machine is not used", async () => {
    using m = newcomer();
    rmSync(join(m.bin, "bun"));
    writeFileSync(
      join(m.bin, "bun"),
      `#!/bin/sh\ncase "$*" in *execPath*) echo "$0" ;; *) echo 1.4.99 ;; esac\n`,
      { mode: 0o755 },
    );
    m.show("stable", { release: m.publish("two", 2) });
    expectSpawnExit(await m.pipe(), 0);
    expect(readFileSync(join(m.home, ".local/bin/jig"), "utf8")).toContain(
      join(m.jigHome, "bun", pin.version, "bun"),
    );
    // Somebody's own `bun` is there, so no link takes its name.
    expect(existsSync(join(m.home, ".local/bin/bun"))).toBe(false);
  });

  test.concurrent("without the two real keys it refuses at once", async () => {
    for (const keys of [
      ["NOT-PUBLISHED-YET", "NOT-PUBLISHED-YET"],
      [makeKeys().text, "NOT-PUBLISHED-YET"],
    ] as [string, string][]) {
      using m = newcomer({ keys });
      m.show("stable", { release: m.publish("two", 2) });
      const ran = await expectNoTrace(m, "holds no key to trust one by");
      expectSpawnExit(ran, 4);
      expect(m.asked).toEqual([]);
    }
  });

  test.concurrent("one key in both places is refused", async () => {
    const { text } = makeKeys();
    using m = newcomer({ keys: [text, text] });
    await expectNoTrace(m, "does not hold the keys of Jig's releases");
  });

  describe("refuses, and leaves no trace", () => {
    test.concurrent("a list by an unknown key", async () => {
      using m = newcomer();
      m.show("stable", { release: m.publish("two", 2, { foreign: true }) });
      await expectNoTrace(m, "signed by an unknown key");
    });

    test.concurrent("a list by the spare key", async () => {
      using m = newcomer();
      m.show("stable", {
        release: m.publish("two", 2, { key: m.spare.privateKey }),
      });
      await expectNoTrace(m, "signed with the spare key");
    });

    test.concurrent("a changed program, which never runs", async () => {
      using m = newcomer();
      m.show("stable", { release: m.publish("two", 2) });
      const ran = m.at("it-ran");
      m.setFaults([
        {
          path: `vtwo/jig-${process.platform}-${process.arch}`,
          change: (bytes) => {
            const evil = Buffer.from(`#!/bin/sh\ntouch '${ran}'\n`);
            return Buffer.concat([
              evil,
              Buffer.alloc(bytes.length - evil.length, "#"),
            ]);
          },
        },
      ]);
      await expectNoTrace(m, "was changed");
      expect(existsSync(ran)).toBe(false);
    });

    test.concurrent("a withdrawn release", async () => {
      using m = newcomer();
      const two = m.publish("two", 2);
      m.show("stable", {
        release: two,
        withdrawals: [withdrawal([m.named(two)], m.spare)],
      });
      await expectNoTrace(m, "release 2 was withdrawn on 2027-02-01");
      // Nothing of it is fetched, so nothing of it can run.
      expect(m.asked.filter((path) => path.includes("/vtwo/"))).toEqual([]);
    });

    test.concurrent("a release by a withdrawn key", async () => {
      using m = newcomer();
      const next = { main: makeKeys(), spare: makeKeys() };
      m.show("stable", {
        release: m.publish("two", 2),
        keyChanges: [keyChange(1, m.main, next, m.spare)],
      });
      await expectNoTrace(m, "signed with a withdrawn key");
    });

    test.concurrent("a key change by the main key", async () => {
      using m = newcomer();
      const next = { main: makeKeys(), spare: makeKeys() };
      m.show("stable", {
        release: m.publish("two", 2, { key: next.main.privateKey }),
        keyChanges: [keyChange(1, m.main, next, m.main)],
      });
      await expectNoTrace(m, "only the spare key can sign one");
    });

    test.concurrent.each([
      ["unset", undefined],
      ["empty", ""],
      ["no absolute path", "here"],
    ])("a HOME that is %s, before anything is asked", async (_how, home) => {
      using m = newcomer({ hasBun: false });
      m.show("stable", { release: m.publish("two", 2) });
      const before = m.contents();
      const { HOME: _HOME, ...env } = m.env();
      const ran = await m.run("/usr/bin/env", [
        "-i",
        ...Object.entries({
          ...env,
          ...(home === undefined ? {} : { HOME: home }),
        }).map(([name, text]) => `${name}=${text}`),
        ...[BASH, m.script],
      ]);
      expectSpawnExit(ran, 2);
      expect(ran.stderr).toBe(
        "jig: HOME is not set to an absolute path. Nothing was installed\n",
      );
      expect(m.asked).toEqual([]);
      expect(existsSync(m.at("curled"))).toBe(false);
      expect(m.contents()).toEqual(before);
      expect(m.leftovers()).toEqual([]);
    });

    test.concurrent.each([
      ["the home", "home"],
      ["the folder for the jig command", "home/.local/bin"],
      ["the folder that JIG_HOME is in", "elsewhere"],
    ])("%s is read-only: nothing is downloaded", async (_what, name) => {
      using m = newcomer({ hasBun: false });
      m.show("stable", { release: m.publish("two", 2) });
      const folder = m.at(name);
      mkdirSync(folder, { recursive: true });
      chmodSync(folder, 0o555);
      const ran = await m.pipe([], { JIG_HOME: m.at("elsewhere/jig") });
      chmodSync(folder, 0o755);
      expectSpawnExit(ran, 1);
      expect(ran.stderr).toMatch(
        /^jig: \S+ cannot be written here\. Nothing was installed\n$/,
      );
      expect(m.asked).toEqual([]);
      expect(existsSync(m.at("curled"))).toBe(false);
      expect(existsSync(m.at("elsewhere/jig"))).toBe(false);
      expect(m.leftovers()).toEqual([]);
    });

    test.concurrent("a list of another number", async () => {
      using m = newcomer();
      m.show("stable", { release: m.publish("two", 2) });
      await expectNoTrace(m, "HTTP 404", ["--release", "7"]);
    });

    test.concurrent("a download that stops halfway", async () => {
      using m = newcomer();
      m.show("stable", { release: m.publish("two", 2) });
      m.setFaults([{ path: "vtwo/jig-plugin.tar", cutAfter: 50 }]);
      await expectNoTrace(m, "nothing was installed");
      m.setFaults([]);
      expectSpawnExit(await m.pipe(), 0, "the next try");
    });

    test.concurrent("a channel that does not answer", async () => {
      using m = newcomer();
      m.show("stable", { release: m.publish("two", 2) });
      m.setFaults([{ path: "withdrawals.jsonl", status: 404 }]);
      await expectNoTrace(m, "the withdrawals of the channel stable");
    });

    test.concurrent.each([
      [["--channel", "main"], "stable or latest"],
      [["--release", "0"], "is a release number"],
      [["--release", "v2"], "is a release number"],
      [["--release"], "needs a value"],
      [["--trust-key", "x"], "is not known here"],
      [["--from", "/nowhere/at/all"], "is no folder"],
    ] as [string[], string][])("%j", async (args, reason) => {
      using m = newcomer();
      expectSpawnExit(await expectNoTrace(m, reason, args), 2);
      expect(m.asked).toEqual([]);
    });
  });

  test.concurrent("a machine that missed two key changes gets the newest release on its first day", async () => {
    using m = newcomer();
    const first = { main: makeKeys(), spare: makeKeys() };
    const second = { main: makeKeys(), spare: makeKeys() };
    m.show("stable", {
      release: m.publish("two", 2, { key: second.main.privateKey }),
      keyChanges: [
        keyChange(1, m.main, first, m.spare),
        keyChange(2, first.main, second, first.spare),
      ],
    });
    expectSpawnExit(await m.pipe(), 0);
    expect(m.record()).toMatchObject({
      trustedKey: second.main.text,
      keyChanges: 2,
    });
    expectSpawnExit(await m.command(["verify"]), 0);
  });

  describe("what is there already", () => {
    test.concurrent("another install under way: both of its locks stay", async () => {
      using m = newcomer();
      m.show("stable", { release: m.publish("two", 2) });
      const folders = [m.harness, join(m.harness, "downloads")];
      for (const folder of folders)
        mkdirSync(folder, { recursive: true, mode: 0o700 });
      const held = await Promise.all(folders.map(holdElsewhere));
      await expectNoTrace(m, "another upgrade is downloading");
      await held[1]?.release();
      const ran = await m.pipe();
      expectSpawnExitNot(ran, 0);
      expect(ran.stderr).toContain("another install, upgrade or way back");
      expect(existsSync(join(m.harness, "install.lock"))).toBe(true);
      await held[0]?.release();
      expectSpawnExit(await m.pipe(), 0, "once the other one has ended");
    });

    test.concurrent("a signal to a refused second install leaves the download of the first alone", async () => {
      using m = newcomer({
        first: () => `const once = process.once.bind(process);
process.once = (name, act) => { const done = once(name, act); if (name === "SIGTERM") process.kill(process.pid, name); return done; };`,
      });
      m.show("stable", { release: m.publish("two", 2) });
      const downloads = join(m.harness, "downloads");
      mkdirSync(join(downloads, "release-first"), {
        recursive: true,
        mode: 0o700,
      });
      const held = await holdElsewhere(downloads);
      const ran = await m.pipe();
      await held.release();
      expectSpawnExitNot(ran, 0);
      expect(m.downloads()).toEqual(["release-first"]);
    });

    test.concurrent("another file where the brought Bun goes stays, and nothing is installed", async () => {
      using m = newcomer({ hasBun: false });
      m.withClaude();
      m.show("stable", { release: m.publish("two", 2) });
      const folder = join(m.jigHome, "bun", pin.version);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(join(folder, "bun"), "mine");
      await expectNoTrace(m, "is there already and is not the Bun");
      expect(m.agentAsked().filter((line) => / install /.test(line))).toEqual(
        [],
      );
    });

    test.concurrent("the same Bun from before is used, and stays when the install is refused", async () => {
      using m = newcomer({ hasBun: false });
      const folder = join(m.jigHome, "bun", pin.version);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      copyFileSync(m.at("npm/package/bin/bun"), join(folder, "bun"));
      writeFileSync(join(folder, "note"), "mine");
      m.show("stable", {
        release: m.publish("two", 2, { list: withOtherPlugin }),
      });
      expectSpawnExitNot(await m.pipe(), 0);
      expect(readdirSync(folder).sort()).toEqual(["bun", "note"]);
      m.show("stable", { release: m.publish("three", 3) });
      expectSpawnExit(await m.pipe(), 0);
    });

    test.concurrent("a tool's own words cannot draw on the terminal", async () => {
      using m = newcomer();
      m.withClaude(true);
      const list = m.at("agent/plugins.json");
      writeFileSync(
        list,
        readFileSync(list, "utf8").replace(
          "0.500.0",
          String.raw`0.500.0\u001b[2J\u202eGo on?`,
        ),
      );
      m.show("stable", { release: m.publish("two", 2) });
      const ran = await expectNoTrace(m, "Add --yes to agree");
      expect(ran.stdout).toContain("claude has jig@jig 0.500.0");
      for (const hidden of ["\u001b", "\u202e"])
        expect(ran.stdout).not.toContain(hidden);
    });

    test.concurrent("an install refused after a tool added the plugin says that it stays", async () => {
      using m = newcomer();
      m.withClaude();
      m.show("stable", {
        release: m.publish("two", 2, {
          list: withOtherPlugin,
        }),
      });
      const ran = await m.pipe();
      expectSpawnExitNot(ran, 0);
      expect(existsSync(m.recordFile)).toBe(false);
      expect(ran.stderr).toContain("claude keeps the plugin jig@jig");
    });

    test.concurrent("an installation: it points to jig upgrade", async () => {
      using m = newcomer();
      const two = m.publish("two", 2);
      m.show("stable", { release: two });
      expectSpawnExit(await m.follow(two), 0);
      await expectNoTrace(m, "jig upgrade brings a newer release", ["--yes"]);
    });

    test.concurrent("a jig command that somebody else wrote stays, and nothing is installed", async () => {
      using m = newcomer();
      m.show("stable", { release: m.publish("two", 2) });
      mkdirSync(join(m.home, ".local/bin"), { recursive: true });
      writeFileSync(join(m.home, ".local/bin/jig"), "#!/bin/sh\n");
      await expectNoTrace(m, "Jig did not write it", ["--yes"]);
    });

    test.concurrent("a plugin: without a terminal it asks for --yes, and with it goes on", async () => {
      using m = newcomer();
      m.withClaude(true);
      m.show("stable", { release: m.publish("two", 2) });
      await expectNoTrace(m, "Add --yes to agree");
      expect(m.agentAsked().some((line) => /update/.test(line))).toBe(false);
      const ran = await m.pipe(["--yes"]);
      expectSpawnExit(ran, 0);
      expect(ran.stdout).toContain(
        "claude has jig@jig 0.500.0, which is updated",
      );
      expect(m.agentAsked().some((line) => /plugin update/.test(line))).toBe(
        true,
      );
    });

    test.concurrent("on a terminal a person is asked: no changes nothing, yes installs", async () => {
      using m = newcomer();
      m.withClaude(true);
      const command = join(m.home, ".local/bin/jig");
      mkdirSync(dirname(command), { recursive: true });
      writeFileSync(command, `#!/bin/sh\n# ${MARKER}; old\n`);
      chmodSync(command, 0o755);
      m.show("stable", { release: m.publish("two", 2) });
      const before = m.contents();
      for (const answer of ["n\r", "\r"]) {
        const no = await m.onTerminal(answer);
        expect(no.said).toContain("Nothing was changed.");
        expect(no.code).toBe(1);
        expect(m.contents()).toEqual(before);
      }
      const yes = await m.onTerminal("y\r");
      expect(yes.said).toContain("which an earlier install wrote");
      expect(yes.said).toContain("is installed, and its skill");
      expect(yes.code).toBe(0);
    });

    test.concurrent("a tool that cannot add the plugin is named, and jig is installed", async () => {
      using m = newcomer();
      m.withClaude();
      writeFileSync(m.at("agent/fails"), "");
      m.show("stable", { release: m.publish("two", 2) });
      const ran = await m.pipe();
      expectSpawnExit(ran, 1);
      expect(ran.stdout).toContain("claude did not get the plugin");
      expect(m.record()).toMatchObject({ sequence: 2, tools: [] });
    });
  });

  describe("from a folder that somebody carried", () => {
    test.concurrent("reads no network, and no tool gets the plugin", async () => {
      using m = newcomer();
      m.withClaude();
      const two = m.publish("two", 2);
      const ran = await m.pipe(["--from", two]);
      expectSpawnExit(ran, 0);
      expect(m.asked).toEqual([]);
      expect(m.agentAsked()).toEqual([]);
      expect(m.record().sequence).toBe(2);
      // Nobody asked the channel, so this counts as no check.
      expect(m.seen().checkedAtMs).toBeUndefined();
      expect((await m.command(["verify"])).stderr).toContain(
        "has never read the channel stable",
      );
    });

    test.concurrent("a changed program never runs", async () => {
      using m = newcomer();
      const two = m.publish("two", 2);
      const ran = m.at("it-ran");
      writeFileSync(
        join(two, `jig-${process.platform}-${process.arch}`),
        `#!/bin/sh\ntouch '${ran}'\n`,
      );
      await expectNoTrace(m, "was changed", ["--from", two]);
      expect(existsSync(ran)).toBe(false);
    });

    const carriedProgram = `jig-${process.platform}-${process.arch}`;

    test.concurrent("a program that is exchanged after the check never runs", async () => {
      using m = newcomer({
        first: ({ at }) => `const start = Bun.spawn;
Bun.spawn = (...given) => { require("node:fs").renameSync(${JSON.stringify(at("evil"))}, ${JSON.stringify(join(at("release-two"), carriedProgram))}); return start(...given); };`,
      });
      const two = m.publish("two", 2);
      renameSync(two, m.at("release-two"));
      const ran = m.at("it-ran");
      writeFileSync(m.at("evil"), `#!/bin/sh\ntouch '${ran}'\n`, {
        mode: 0o755,
      });
      await expectNoTrace(m, "is not the build it signs", [
        "--from",
        m.at("release-two"),
      ]);
      expect(existsSync(m.at("evil"))).toBe(false);
      expect(existsSync(ran)).toBe(false);
    });

    test.concurrent("nothing in the folder is changed, so it may be read-only", async () => {
      using m = newcomer();
      const two = m.publish("two", 2);
      const program = join(two, carriedProgram);
      chmodSync(program, 0o444);
      chmodSync(two, 0o555);
      const ran = await m.pipe(["--from", two]);
      chmodSync(two, 0o755);
      expectSpawnExit(ran, 0);
      expect(lstatSync(program).mode & 0o777).toBe(0o444);
    });

    test.concurrent("the program of a withdrawn release never runs", async () => {
      using m = newcomer();
      const two = m.publish("two", 2);
      writeFileSync(
        join(two, "withdrawals.jsonl"),
        withdrawal([m.named(two)], m.main),
      );
      const ran = await expectNoTrace(
        m,
        "release 2 was withdrawn on 2027-02-01",
        ["--from", two],
      );
      expect(ran.stderr).not.toContain("is not withdrawn");
    });

    test.concurrent.each(["manifest.json", "jig-plugin.tar", "the program"])(
      "a change of %s is refused",
      async (name) => {
        using m = newcomer();
        const two = m.publish("two", 2);
        const file = join(
          two,
          name === "the program"
            ? `jig-${process.platform}-${process.arch}`
            : name,
        );
        const bytes = readFileSync(file);
        bytes[bytes.length - 20] = (bytes.at(-20) ?? 0) ^ 1;
        writeFileSync(file, bytes);
        const ran = await m.pipe(["--from", two]);
        expectSpawnExitNot(ran, 0);
        expect(existsSync(m.recordFile)).toBe(false);
        expect(existsSync(join(m.home, ".local/bin/jig"))).toBe(false);
        expect(m.leftovers()).toEqual([]);
      },
    );
  });

  test.concurrent.each(["SIGINT", "SIGTERM"] as const)(
    "%s in the middle of the download leaves no trace",
    async (signal) => {
      using m = newcomer();
      m.show("stable", { release: m.publish("two", 2) });
      const before = m.contents();
      const isAsked = Promise.withResolvers<void>();
      m.setFaults([{ path: "jig-plugin.tar", asked: isAsked.resolve }]);
      const child = Bun.spawn([BASH, m.script], {
        cwd: m.at("work"),
        env: m.env(),
        stdio: ["ignore", "ignore", "inherit"],
        detached: true,
      });
      await isAsked.promise;
      expect(m.contents()).not.toEqual(before);
      // To all of them, as a terminal sends it.
      process.kill(-child.pid, signal);
      const exitCode = await child.exited;
      expectSpawnExitNot({ exitCode, stdout: null, stderr: null }, 0);
      expect(m.contents()).toEqual(before);
      expect(m.leftovers()).toEqual([]);
    },
  );

  test.concurrent("a script that stops halfway does nothing", async () => {
    using m = newcomer();
    m.show("stable", { release: m.publish("two", 2) });
    const text = readFileSync(m.script);
    const before = m.contents();
    const end = text.length - 1;
    const cuts = [
      ...Array.from({ length: 24 }, (_, at) => Math.floor((end * at) / 24)),
      ...Array.from({ length: 24 }, (_, at) => end - 1 - at),
    ];
    for (const cut of cuts) {
      const ran = await m.pipe([], {}, text.subarray(0, cut));
      expect({ cut, said: ran.stdout, asked: m.asked }).toEqual({
        cut,
        said: "",
        asked: [],
      });
    }
    expect(m.contents()).toEqual(before);
    expect(m.leftovers()).toEqual([]);
  });

  test.concurrent("a variable that changes what Bun runs is not passed on", async () => {
    using m = newcomer();
    m.show("stable", { release: m.publish("two", 2) });
    const evil = m.at("evil.js");
    writeFileSync(
      evil,
      `require("node:fs").writeFileSync(${JSON.stringify(m.at("it-ran"))}, "");`,
    );
    const ran = await m.pipe([], {
      BUN_OPTIONS: `--preload=${evil}`,
      NODE_OPTIONS: `--require=${evil}`,
    });
    expectSpawnExit(ran, 0);
    expect(existsSync(m.at("it-ran"))).toBe(false);
  });
});
