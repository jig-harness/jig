import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createPublicKey } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../lib/test-helpers/expect-spawn-exit.ts";
import { Defect } from "../../plugin/shared/outcome.ts";
import { requireUnshimmedGit } from "../../lib/test-helpers/unshimmed-git.ts";
import { TOOL_IDS } from "../../packages/harness/src/tools.ts";
import { buildAndInstall } from "../hub-install/build.ts";
import { installPrograms } from "../hub-install/install.ts";
import { git } from "../plugin/artifact.ts";
import { artifactDigest } from "./evidence.ts";
import { buildName } from "./harness/release.ts";

const source = resolve(import.meta.dir, "../..");

function useInstalledPrograms(dir: string, scratch: string) {
  const harness = join(dir, "harness");
  const home = join(scratch, "operator");
  mkdirSync(home);
  const cwd = join(scratch, "working");
  mkdirSync(cwd);
  const options = {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      JIG_HOME: join(home, ".jig"),
    },
    timeout: 15_000,
  };
  const jig = Bun.spawnSync(
    [
      join(harness, buildName()),
      "install",
      "--release",
      harness,
      "--trust-key",
      join(harness, "release.pub"),
      "--git",
      requireUnshimmedGit(),
      "--bun",
      process.execPath,
      ...TOOL_IDS.flatMap((id) => [
        "--tool",
        `${id}=${join(dir, "plugin-package/plugin")},${process.execPath}`,
      ]),
    ],
    options,
  );
  expectSpawnExit(jig, 0, "install the signed harness and its plugin");

  // The release lists every agent tool, more than the plugin's launcher knows.
  const plugin = join(dir, "plugin-package/plugin");
  const command = join(home, ".local/bin/jig");
  const launcher = [
    process.execPath,
    "--no-env-file",
    `--config=${join(plugin, "runtime/bunfig.toml")}`,
    join(plugin, "runtime/standalone-harness.ts"),
  ];
  const again = ["--release", harness];
  again.push("--trust-key", join(harness, "release.pub"));
  for (const [what, line] of [
    ["the jig command", [command, "verify"]],
    ["the plugin's launcher", [...launcher, "--", "verify"]],
    [
      "the plugin's launcher on the release folder",
      [
        ...[...launcher, ...again, "--", "install", ...again],
        ...["--git", requireUnshimmedGit()],
        ...["--tool", `claude-code=${plugin},${process.execPath}`],
      ],
    ],
  ] as const)
    expectSpawnExit(Bun.spawnSync([...line], options), 0, what);

  const config = join(home, "hub.json");
  const database = join(home, "hub.sqlite");
  const log = join(home, "recovery.sqlite");
  const listener = { hostname: "127.0.0.1", port: 0 };
  writeFileSync(
    config,
    JSON.stringify({
      instanceId: "test-hub",
      generation: 1,
      databasePath: database,
      recoveryLogPath: log,
      signingKeyFile: join(home, "hub.key"),
      expectedManifestDigest: "a".repeat(64),
      expectedPackageDigest: artifactDigest(join(dir, "hub")),
      compatiblePackageDigests: [artifactDigest(join(dir, "dispatcher"))],
      expectedRelayDigest: artifactDigest(join(dir, "app")),
      relayPath: join(dir, "app"),
      authMode: "hub",
      dashboardOrigin: "http://127.0.0.1",
      listeners: {
        webhooks: listener,
        host: listener,
        feed: listener,
        auth: listener,
      },
      shutdownMs: 2000,
    }),
  );
  const hub = Bun.spawnSync(
    [
      process.execPath,
      "--no-install",
      "--no-env-file",
      join(dir, "hub/main.js"),
      "provision",
      config,
    ],
    options,
  );
  expectSpawnExit(hub, 0, "provision using the installed hub");
  using db = new Database(database, { readonly: true });
  expect(db.query("SELECT instance_id FROM instance_root").all()).toEqual([
    { instance_id: "test-hub" },
  ]);
  expect(existsSync(log)).toBe(true);
}

/** The number of the signed release in an installer's programs. */
function sequenceOf(dir: string): number {
  const list = JSON.parse(
    readFileSync(join(dir, "harness/manifest.json"), "utf8"),
  ) as { manifest: { sequence: number } };
  return list.manifest.sequence;
}

/** Installs the harness of `later` over that of `earlier`, which `useInstalledPrograms` installed, and tries to go back. */
function replaceInstalled(earlier: string, later: string, scratch: string) {
  const home = join(scratch, "operator");
  const record = join(home, ".jig/harness/installation.json");
  const install = (dir: string) => {
    const harness = join(dir, "harness");
    return Bun.spawnSync(
      [
        ...[join(harness, buildName()), "install", "--release", harness],
        ...["--trust-key", join(harness, "release.pub")],
        ...["--git", requireUnshimmedGit(), "--bun", process.execPath],
        "--tool",
        `claude-code=${join(dir, "plugin-package/plugin")},${process.execPath}`,
      ],
      {
        cwd: join(scratch, "working"),
        env: {
          PATH: process.env.PATH ?? "",
          HOME: home,
          JIG_HOME: join(home, ".jig"),
        },
        timeout: 15_000,
      },
    );
  };
  const installedSequence = () =>
    (JSON.parse(readFileSync(record, "utf8")) as { sequence: number }).sequence;
  expect(installedSequence()).toBe(2);
  expectSpawnExit(install(later), 0, "install the later build");
  expect(installedSequence()).toBe(3);
  const back = install(earlier);
  expectSpawnExitNot(back, 0, "install the earlier build again");
  expect(back.stderr.toString()).toContain("is not newer than");
  expect(installedSequence()).toBe(3);
}

function commitIn(checkout: string, message: string) {
  git(checkout, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "--allow-empty",
    "-qm",
    message,
  ]);
}

const scratch = realpathSync(
  mkdtempSync(join(tmpdir(), "jig-hub-install-test-")),
);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
/** What the first test installed, and how the next commit is built after it. */
let earlier:
  | { readonly installed: string; readonly build: () => Promise<string> }
  | undefined;

test.skipIf(process.platform !== "linux")(
  "build, sign and install the same checkout twice, recovering interrupted stages",
  async () => {
    const uid = lstatSync(scratch).uid;
    const checkout = join(scratch, "checkout");
    git(scratch, ["clone", "--shared", "--quiet", source, checkout]);
    const deps = Bun.spawnSync([
      "cp",
      "-a",
      "--reflink=auto",
      join(source, "node_modules"),
      checkout,
    ]);
    expectSpawnExit(deps, 0, "copy the installed build dependencies");
    // The committed builder, not the one beside the running installer, builds.
    const builder = join(checkout, "tools/hub-install/programs.ts");
    writeFileSync(
      builder,
      `import { mkdirSync as markDir, writeFileSync as mark } from "node:fs";\nmarkDir(process.argv[2] ?? "", { recursive: true });\nmark(\`\${process.argv[2]}/builder-mark\`, "committed builder\\n");\n${readFileSync(builder, "utf8")}`,
    );
    git(checkout, ["add", "tools/hub-install/programs.ts"]);
    commitIn(checkout, "Mark the committed builder");
    const commit = git(checkout, ["rev-parse", "HEAD"]).trim();

    const keys = join(scratch, "state");
    mkdirSync(keys, { mode: 0o700 });
    const keyFile = join(keys, "release.key");
    const buildLeft = join(keys, ".jig-build-ABC123");
    const first = join(scratch, "first");
    mkdirSync(first);
    const copyLeft = join(first, ".jig-copy-ABC123");
    for (const dir of [buildLeft, copyLeft]) {
      mkdirSync(dir);
      writeFileSync(join(dir, "partial"), "unfinished");
    }
    const run = (root: string) =>
      buildAndInstall(checkout, keyFile, root, (_fd, revision, built) =>
        installPrograms(root, uid, revision, built),
      );

    const installed = await run(first);
    expect(installed).toBe(join(first, commit));
    expect(existsSync(buildLeft)).toBe(false);
    expect(existsSync(copyLeft)).toBe(false);
    expect(lstatSync(keyFile).mode & 0o777).toBe(0o600);
    expect(existsSync(join(installed, "release.key"))).toBe(false);
    expect(lstatSync(join(installed, "hub/main.js")).uid).toBe(uid);
    expect(lstatSync(join(installed, "hub/main.js")).mode & 0o022).toBe(0);
    expect(readFileSync(join(installed, "builder-mark"), "utf8")).toBe(
      "committed builder\n",
    );
    useInstalledPrograms(installed, scratch);

    const signer = readFileSync(keyFile);
    expect(
      readFileSync(join(installed, "harness/release.pub"), "utf8").trim(),
    ).toBe(
      createPublicKey(signer)
        .export({ type: "spki", format: "der" })
        .toString("base64"),
    );
    writeFileSync(
      join(checkout, "packages/hub/src/main.ts"),
      "uncommitted source",
    );
    const second = await run(join(scratch, "second"));
    expect(readFileSync(keyFile)).toEqual(signer);
    for (const component of [
      "hub",
      "front",
      "dispatcher",
      "app",
      "harness",
      "plugin-package",
    ])
      expect(artifactDigest(join(second, component))).toBe(
        artifactDigest(join(installed, component)),
      );

    const original = artifactDigest(installed);
    expect(await run(first)).toBe(installed);
    commitIn(checkout, "Another revision");
    await expect(run(first)).rejects.toThrow(
      "A different commit is already installed",
    );
    const other = git(checkout, ["rev-parse", "HEAD"]).trim();
    await expect(installPrograms(first, uid, other)).rejects.toThrow(
      "A different commit is already installed",
    );
    expect([installed, second].map(sequenceOf)).toEqual([2, 2]);
    expect(artifactDigest(installed)).toBe(original);
    earlier = { installed, build: () => run(join(scratch, "third")) };
  },
  120_000,
);

test.skipIf(process.platform !== "linux")(
  "the build of the next commit replaces the one before it, and never the other way",
  async () => {
    if (earlier === undefined) throw new Defect("there is no earlier build");
    const { installed, build } = earlier;
    const original = artifactDigest(installed);
    const next = await build();
    expect(sequenceOf(next)).toBe(3);
    replaceInstalled(installed, next, scratch);
    expect(artifactDigest(installed)).toBe(original);
  },
  120_000,
);
