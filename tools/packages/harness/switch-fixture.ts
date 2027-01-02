// Scope: a machine on which releases are switched, for the tests of an
// upgrade, a way back and a repair. Each release has the real form, signed
// with a key of the test's own: a program that is `switch-program.ts`, a small
// plugin with the real launcher, and a dispatcher that answers what waits from
// a file. So the whole command line runs, and nothing is compiled.
import assert from "node:assert/strict";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { archiveOf } from "../../../packages/harness/src/archive.ts";
import { digestOf } from "../../../packages/harness/src/digest.ts";
import { LAUNCHER_SOURCES } from "../../../packages/harness/src/launcher-sources.ts";
import type { ReleaseManifest } from "../../../packages/harness/src/manifest.ts";
import { pluginTreeDigest } from "../../../packages/harness/src/plugin-tree.ts";
import type { InstallationRecord } from "../../../packages/harness/src/record.ts";
import type { Pending } from "../../../packages/harness/src/switch/pending.ts";
import { PART, sampleList } from "../release/list-fixture.ts";
import { buildName, hostPlatform, signedManifest } from "./release.ts";
import { type Rig, standIn } from "./switch-program.ts";

/** A dispatcher that says what `<state>/waits.json` holds, or that nothing waits, and then keeps every other one from starting. */
const dispatcherText = (name: string): string => `// ${name}
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
const [command, ...args] = process.argv.slice(2);
if (command === "waiting") {
  const states = args.filter((_, at) => at % 2 === 1);
  const waiting = states.flatMap((state) => {
    appendFileSync(join(state, "asked"), ${JSON.stringify(`${name}\n`)});
    const file = join(state, "waits.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  });
  console.log(JSON.stringify({ schema: "jig-dispatcher-waiting/v1", waiting }));
  for await (const _ of process.stdin);
  for (const state of states)
    if (existsSync(join(state, "watch")))
      appendFileSync(join(state, "watch"), JSON.parse(readFileSync(join(state, "../harness/installation.json"), "utf8")).sequence + "\\n");
} else console.log(JSON.stringify({ package: "@jig/dispatcher", name: ${JSON.stringify(name)} }));
`;

export type Content = Readonly<Record<string, string>>;

/** What a test changes of a release. */
export interface ReleaseEdit {
  /** A release with the name of another has its dispatcher. */
  readonly dispatcher?: string;
  /** Files of the plugin beside the launcher, or other ones in their place. */
  readonly plugin?: Content;
  /** The whole text of the program. */
  readonly program?: string;
  /** The whole dispatcher. */
  readonly dispatcherFiles?: Content;
  readonly list?: (list: ReleaseManifest) => ReleaseManifest;
  /** Signed with a key this machine does not know. */
  readonly foreign?: boolean;
  /** Signed with this key, whatever the machine knows. */
  readonly key?: KeyObject;
}

interface Folder {
  readonly tree: string;
  readonly archive: Buffer;
}

/** One folder part as its archive, and the digest of its tree. */
function folderOf(scratch: string, content: Content): Folder {
  const root = mkdtempSync(join(scratch, "part-"));
  try {
    for (const [name, text] of Object.entries(content)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), text);
    }
    const tree = pluginTreeDigest(root);
    assert(tree.ok, "the part has a tree");
    const archive = archiveOf(
      new Map(
        Object.entries(content).map(([name, text]) => [
          name,
          Buffer.from(text),
        ]),
      ),
    );
    assert(archive.ok, "the part has an archive");
    return { tree: tree.value, archive: archive.value };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The launcher as a plugin holds it. */
export const PLUGIN: Content = {
  ".claude-plugin/plugin.json": '{"name":"jig","version":"0.500.0"}\n',
  "runtime/operations.json": '{"requires":["harness.handshake"]}\n',
  ...Object.fromEntries(
    Object.entries(LAUNCHER_SOURCES).map(([name, text]) => [
      name.replace(/^plugin\//, ""),
      text,
    ]),
  ),
};

export interface Ran {
  readonly exitCode: number | null;
  readonly signalCode: string | undefined;
  readonly stdout: string;
  readonly stderr: string;
}

/** A machine in a folder of its own, where nothing is installed yet. */
export function switchMachine() {
  const scratch = realpathSync.native(
    mkdtempSync(join(tmpdir(), "jig-switch-")),
  );
  const at = (...names: string[]) => join(scratch, ...names);
  const home = at("home");
  const jigHome = join(home, ".jig");
  const harness = join(jigHome, "harness");
  const state = join(jigHome, "dispatcher");
  const keys = generateKeyPairSync("ed25519");
  const other = generateKeyPairSync("ed25519");
  const rigFile = at("rig.json");
  const steps = at("steps");
  for (const dir of ["home", "work", "bin", "runtime", "agent", "releases"])
    mkdirSync(at(dir), { mode: 0o700 });
  const keyFile = at("release.pub");
  const otherKeyFile = at("other.pub");
  for (const [file, { publicKey }] of [
    [keyFile, keys],
    [otherKeyFile, other],
  ] as const)
    writeFileSync(
      file,
      publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    );
  // A scheduler kept in a file: this machine's own one is never asked.
  const crontab = at("crontab");
  const script = (path: string, text: string) =>
    writeFileSync(path, `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  script(
    at("bin", "crontab"),
    `if [ "$1" = -l ]; then cat '${crontab}' 2>/dev/null || { echo "no crontab for user" >&2; exit 1; }; else cat > '${crontab}'; fi`,
  );
  for (const name of ["systemctl", "launchctl"])
    script(at("bin", name), "exit 1");
  const agent = at("agent", "claude-code");
  const plugins = at("agent", "plugins.json");
  writeFileSync(plugins, "[]");
  script(
    agent,
    `echo "$*" >> '${at("agent", "asked")}'
case "$*" in
  *"marketplace list"*) echo '[{"name":"jig","source":"git","url":"https://example.test/jig.git","ref":"stable"}]' ;;
  "plugin list"*) cat '${plugins}' ;;
  *) echo claude ;;
esac`,
  );
  const ownCopy = at("agent", "plugin");

  const setRig = (rig: Partial<Rig> = {}) =>
    writeFileSync(rigFile, JSON.stringify({ steps, ...rig }));
  setRig();

  function makeRelease(
    name: string,
    sequence: number,
    edit: ReleaseEdit = {},
  ): string {
    const folder = at("releases", name);
    mkdirSync(folder);
    const program = edit.program ?? standIn(`release ${name}`, rigFile);
    const plugin = folderOf(scratch, {
      ...PLUGIN,
      "release.txt": `the plugin of ${name}\n`,
      ...edit.plugin,
    });
    const dispatcher = folderOf(
      scratch,
      edit.dispatcherFiles ?? {
        "main.js": dispatcherText(
          `the dispatcher of ${edit.dispatcher ?? name}`,
        ),
        "package.json": '{"type":"module"}\n',
      },
    );
    const file = (part: string, archive: Buffer) => {
      const fileName = `jig-${part}.tar`;
      writeFileSync(join(folder, fileName), archive);
      return {
        name: fileName,
        digest: digestOf(archive),
        size: archive.length,
      };
    };
    const list = sampleList({
      sequence,
      platform: hostPlatform(),
      program,
      tree: plugin.tree,
    });
    const whole: ReleaseManifest = {
      ...list,
      parts: {
        ...list.parts,
        plugin: {
          ...list.parts.plugin,
          files: [file("plugin", plugin.archive)],
        },
        dispatcher: {
          ...PART,
          tree: dispatcher.tree,
          files: [file("dispatcher", dispatcher.archive)],
        },
      },
    };
    writeFileSync(join(folder, buildName()), program, { mode: 0o755 });
    writeFileSync(
      join(folder, "manifest.json"),
      signedManifest(
        edit.list?.(whole) ?? whole,
        edit.key ?? (edit.foreign ? other.privateKey : keys.privateKey),
      ),
    );
    return folder;
  }

  const env = (): Record<string, string> => ({
    HOME: home,
    PATH: `${at("bin")}:/usr/bin:/bin`,
    TMPDIR: scratch,
    XDG_RUNTIME_DIR: at("runtime"),
  });

  /** Runs one program to its end; its standard input stays open, so a command that read it would not end. */
  async function run(
    program: string,
    args: readonly string[],
    extra: Record<string, string> = {},
  ): Promise<Ran> {
    const child = Bun.spawn([program, ...args], {
      cwd: at("work"),
      env: { ...env(), ...extra },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    child.stdin.end();
    const { exitCode } = child;
    const signalCode = child.signalCode?.toString();
    return { exitCode, signalCode, stdout, stderr };
  }

  const recordFile = join(harness, "installation.json");
  const pendingFile = join(harness, "upgrade.json");
  const read = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8"));
  const record = () => read<InstallationRecord>(recordFile);

  return {
    scratch,
    at,
    home,
    jigHome,
    harness,
    state,
    agent,
    ownCopy,
    crontab,
    plugins,
    /** What the agent tool was asked. */
    agentAsked: (): string[] =>
      existsSync(at("agent", "asked"))
        ? readFileSync(at("agent", "asked"), "utf8").split("\n").filter(Boolean)
        : [],
    keyFile,
    /** The key of a `foreign` release. */
    otherKeyFile,
    /** The key that signs this machine's releases. */
    signer: keys,
    recordFile,
    pendingFile,
    record,
    pending: () =>
      existsSync(pendingFile) ? read<Pending>(pendingFile) : undefined,
    setRig,
    makeRelease,
    env,
    run,
    /** Runs the `jig` that is in force. */
    jig: (args: readonly string[], extra?: Record<string, string>) =>
      run(record().harness.path, args, extra),
    /** Runs the `jig` command that an install with `--bun` wrote, as a person does. */
    command: (args: readonly string[], extra?: Record<string, string>) =>
      run(join(home, ".local", "bin", "jig"), args, extra),
    /** The first install, with the release's own program. */
    install(
      release: string,
      extra: readonly string[] = [],
      trusted = keyFile,
    ): Promise<Ran> {
      if (!existsSync(ownCopy)) {
        for (const [name, text] of Object.entries({
          ...PLUGIN,
          "release.txt": `the plugin of ${release.split("/").at(-1)}\n`,
        })) {
          mkdirSync(dirname(join(ownCopy, name)), { recursive: true });
          writeFileSync(join(ownCopy, name), text);
        }
      }
      return run(join(release, buildName()), [
        "install",
        "--release",
        release,
        "--trust-key",
        trusted,
        "--git",
        "/usr/bin/git",
        "--tool",
        `claude-code=${ownCopy},${agent}`,
        ...extra,
      ]);
    },
    /** What the changes of the counted command were. */
    steps: (): string[] =>
      existsSync(steps)
        ? readFileSync(steps, "utf8").split("\n").filter(Boolean)
        : [],
    forgetSteps: () => rmSync(steps, { force: true }),
    /** Puts the work that waits in the dispatcher's usual state folder. */
    waits(waiting: readonly object[]) {
      mkdirSync(state, { recursive: true });
      writeFileSync(join(state, "waits.json"), JSON.stringify(waiting));
    },
    /** Keeps the home as it is now under `name`. */
    save: (name: string) =>
      cpSync(home, at(name), { recursive: true, verbatimSymlinks: true }),
    restore(name: string) {
      rmSync(home, { recursive: true, force: true });
      cpSync(at(name), home, { recursive: true, verbatimSymlinks: true });
    },
    /** Every file of the home with its bytes, without what Bun keeps of the sources it ran. */
    contents: () =>
      Object.fromEntries(
        Object.entries(contentsOf(home)).filter(
          ([name]) => name !== ".bun" && !name.startsWith(".bun/"),
        ),
      ),
    [Symbol.dispose]: () => rmSync(scratch, { recursive: true, force: true }),
  };
}
export type SwitchMachine = ReturnType<typeof switchMachine>;

/** Every path below `root`, each file with the digest of its bytes. */
export function contentsOf(root: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .map((entry): [string, string] => {
        const path = join(entry.parentPath, entry.name);
        return [
          path.slice(root.length + 1),
          entry.isFile() ? digestOf(readFileSync(path)) : "folder",
        ];
      })
      .toSorted(([left], [right]) => (left < right ? -1 : 1)),
  );
}

/** Holds the install lock of `harness` from another process, until it is released. */
export async function holdElsewhere(harness: string) {
  const lock = join(
    import.meta.dir,
    "../../../packages/harness/src/switch/lock.ts",
  );
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `const { holdInstallLock } = await import(${JSON.stringify(lock)});
       const held = await holdInstallLock(${JSON.stringify(harness)});
       console.log(held.ok);
       for await (const _ of process.stdin);`,
    ],
    { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
  );
  const reader = child.stdout.getReader();
  const { value } = await reader.read();
  assert.equal(new TextDecoder().decode(value).trim(), "true", "the lock");
  return {
    async release() {
      child.stdin.end();
      await child.exited;
    },
    /** Ends the holder without a word, as a power cut would. */
    async kill() {
      child.kill("SIGKILL");
      await child.exited;
    },
  };
}
