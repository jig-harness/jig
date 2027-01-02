import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createPrivateKey, createPublicKey } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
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
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { requireUnshimmedGit } from "../../lib/test-helpers/unshimmed-git.ts";
import { digestOf } from "../../packages/harness/src/digest.ts";
import type { ReleaseManifest } from "../../packages/harness/src/manifest.ts";
import { TOOL_IDS } from "../../packages/harness/src/tools.ts";
import { buildAndInstall } from "../hub-install/build.ts";
import { installPrograms } from "../hub-install/install.ts";
import { git } from "../plugin/artifact.ts";
import { artifactDigest } from "./evidence.ts";
import { buildName, signedManifest } from "./harness/release.ts";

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

test.skipIf(process.platform !== "linux")(
  "build, sign and install the same checkout twice, recovering interrupted stages",
  async () => {
    const scratch = realpathSync(
      mkdtempSync(join(tmpdir(), "jig-hub-install-test-")),
    );
    try {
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
      expect(artifactDigest(installed)).toBe(original);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(process.platform !== "linux")(
  "builds from another commit get a higher release sequence and replace the installed harness",
  async () => {
    const scratch = realpathSync(
      mkdtempSync(join(tmpdir(), "jig-hub-install-sequence-")),
    );
    try {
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

      const keys = join(scratch, "state");
      mkdirSync(keys, { mode: 0o700 });
      const keyFile = join(keys, "release.key");
      const build = async (name: string): Promise<string> => {
        const root = join(scratch, name);
        mkdirSync(root);
        return await buildAndInstall(
          checkout,
          keyFile,
          root,
          (_fd, revision, built) => installPrograms(root, uid, revision, built),
        );
      };

      const home = join(scratch, "home");
      const recordFile = join(home, ".jig", "harness", "installation.json");
      const record = () =>
        JSON.parse(readFileSync(recordFile, "utf8")) as {
          readonly sequence: number;
          readonly manifest: { readonly digest: string };
        };
      const installRelease = (harness: string, pluginRoot: string) => {
        mkdirSync(home, { recursive: true });
        const cwd = join(scratch, "working");
        mkdirSync(cwd, { recursive: true });
        return Bun.spawnSync(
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
              `${id}=${pluginRoot},${process.execPath}`,
            ]),
          ],
          {
            cwd,
            env: {
              PATH: process.env.PATH ?? "",
              HOME: home,
              JIG_HOME: join(home, ".jig"),
            },
            timeout: 15_000,
          },
        );
      };

      const first = await build("first");
      const firstHarness = join(first, "harness");
      const firstPlugin = join(first, "plugin-package", "plugin");
      const firstManifest = digestOf(
        readFileSync(join(firstHarness, "manifest.json")),
      );

      // An installation the old installer left at sequence 1 can be replaced.
      const legacy = join(scratch, "legacy-harness");
      mkdirSync(legacy);
      copyFileSync(join(firstHarness, buildName()), join(legacy, buildName()));
      chmodSync(join(legacy, buildName()), 0o755);
      copyFileSync(
        join(firstHarness, "release.pub"),
        join(legacy, "release.pub"),
      );
      const signed = JSON.parse(
        readFileSync(join(firstHarness, "manifest.json"), "utf8"),
      ) as { manifest: ReleaseManifest };
      writeFileSync(
        join(legacy, "manifest.json"),
        signedManifest(
          { ...signed.manifest, sequence: 1 },
          createPrivateKey(readFileSync(keyFile)),
        ),
      );
      expectSpawnExit(
        installRelease(legacy, firstPlugin),
        0,
        "installing a release that carries sequence 1",
      );
      expect(record().sequence).toBe(1);
      expectSpawnExit(
        installRelease(firstHarness, firstPlugin),
        0,
        "installing the first build over sequence 1",
      );
      expect(record()).toMatchObject({
        sequence: 2,
        manifest: { digest: firstManifest },
      });

      commitIn(checkout, "Another revision");
      const second = await build("second");
      const secondHarness = join(second, "harness");
      const secondManifest = digestOf(
        readFileSync(join(secondHarness, "manifest.json")),
      );
      expect(secondManifest).not.toBe(firstManifest);
      expectSpawnExit(
        installRelease(secondHarness, join(second, "plugin-package", "plugin")),
        0,
        "installing the build from the next commit",
      );
      expect(record()).toMatchObject({
        sequence: 3,
        manifest: { digest: secondManifest },
      });

      const kept = readFileSync(recordFile, "utf8");
      const earlier = installRelease(firstHarness, firstPlugin);
      expectSpawnExit(earlier, 4, "installing the earlier build again");
      expect(earlier.stderr.toString()).toContain(
        "release 2 is not newer than the installed release 3",
      );
      expect(readFileSync(recordFile, "utf8")).toBe(kept);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  },
  180_000,
);
