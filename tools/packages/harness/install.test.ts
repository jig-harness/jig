// Installing without the real program: a few bytes stand in for it, since
// installing only compares digests. Whatever is refused or interrupted leaves
// the record and the verified set exactly as they were.
import { upgradeRequest } from "../../../packages/harness/src/upgrade-args.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { openEnrollmentState } from "../../../packages/dispatcher/src/enrollment/state.ts";
import { archiveOf } from "../../../packages/harness/src/archive.ts";
import { digestOf } from "../../../packages/harness/src/digest.ts";
import { install } from "../../../packages/harness/src/install.ts";
import {
  type InstallRequest,
  installRequest,
} from "../../../packages/harness/src/install-args.ts";
import {
  driftedTools,
  managedProblem,
  toolDrift,
  toolSetDrift,
  readInstalled,
} from "../../../packages/harness/src/installed.ts";
import type { ReleaseManifest } from "../../../packages/harness/src/manifest.ts";
import { pluginTreeDigest } from "../../../packages/harness/src/plugin-tree.ts";
import { recordPath } from "../../../packages/harness/src/record.ts";
import type { Outcome } from "../../../packages/harness/src/refusal.ts";
import type { Enrollment } from "../../../packages/protocol/src/enrollment-file.ts";
import { programNamed, sampleList } from "../release/list-fixture.ts";
import { signedManifest } from "./release.ts";
import { holdElsewhere } from "./switch-fixture.ts";

const PLATFORM = "test-x64";
/** What a machine keeps of its enrollment with a hub, with no real key in it. */
const ENROLLMENT: Enrollment = {
  version: 1,
  hubUrl: "https://hub.example",
  instanceId: "hub-a",
  hubKeyFingerprint: "sha256:hub",
  recoveryEpoch: 1,
  hostId: "host-a",
  role: "dispatcher",
  credentialId: "credential-a",
  credentialSecret: "not a secret",
  privateKey: "not a key",
  incarnation: "first",
  authorityGeneration: 1,
  grantRevision: 1,
  grantExpiresAtMs: 1_900_000_000_000,
  scope: { repositories: ["sample/widgets"], queues: ["default"] },
};
const reasonOf = (outcome: Outcome<unknown>): string =>
  outcome.ok ? "accepted" : `${outcome.code}: ${outcome.reason}`;

describe.skipIf(
  skipsOnWindows("file-system", "the installed files carry POSIX modes"),
)("installing a release", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  let scratch: string;
  let plugin: string;
  let program: string;
  let uses = 0;

  beforeAll(() => {
    scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-install-")));
    plugin = join(scratch, "plugin");
    mkdirSync(plugin);
    writeFileSync(join(plugin, "skill.md"), "a skill");
    mkdirSync(join(plugin, "runtime"));
    writeFileSync(join(plugin, "runtime", "standalone-harness.ts"), "");
    program = join(scratch, "program");
    writeFileSync(program, "#!/bin/sh\n");
    chmodSync(program, 0o755);
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  const pluginDigest = (): string => {
    const digest = pluginTreeDigest(plugin);
    return digest.ok ? digest.value : "";
  };

  /** A release directory whose harness is the bytes of `harness`. */
  function release(
    sequence: number,
    harness = `harness ${sequence}`,
    edit: (m: ReleaseManifest) => ReleaseManifest = (m) => m,
    key: KeyObject = privateKey,
  ): string {
    const dir = join(scratch, `release-${uses++}`);
    mkdirSync(dir);
    writeFileSync(join(dir, `jig-${PLATFORM}`), harness);
    const list = sampleList({
      sequence,
      platform: PLATFORM,
      program: harness,
      tree: pluginDigest(),
    });
    /** One folder part with its archive in the release. */
    const part = (name: string, content: Record<string, string>) => {
      const archive = archiveOf(
        new Map(
          Object.entries(content).map(([at, text]) => [at, Buffer.from(text)]),
        ),
      );
      if (!archive.ok) throw new Error(archive.reason);
      const file = `jig-${name}.tar`;
      writeFileSync(join(dir, file), archive.value);
      const { length: size } = archive.value;
      return [{ name: file, digest: digestOf(archive.value), size }];
    };
    const text = `dispatcher ${sequence}`;
    const manifest = edit({
      ...list,
      parts: {
        ...list.parts,
        plugin: {
          ...list.parts.plugin,
          files: part("plugin", {
            "runtime/standalone-harness.ts": "",
            "skill.md": "a skill",
          }),
        },
        dispatcher: {
          ...list.parts.dispatcher,
          tree: digestOf(`main.js\0${digestOf(text).slice(7)}\n`),
          files: part("dispatcher", { "main.js": text }),
        },
      },
    });
    writeFileSync(join(dir, "manifest.json"), signedManifest(manifest, key));
    const der = publicKey.export({ format: "der", type: "spki" });
    writeFileSync(join(dir, "release.pub"), der.toString("base64"));
    return dir;
  }

  const request = (
    dir: string,
    edit: Partial<InstallRequest> = {},
  ): InstallRequest => ({
    release: dir,
    key: { file: join(dir, "release.pub") },
    tools: [{ id: "claude-code", pluginRoot: plugin, program }],
    programs: { git: program },
    forges: [{ host: "github.com", apiBase: "https://api.github.com" }],
    ...edit,
  });

  /** A clean home with the ways the tests act on it. */
  function newHome() {
    const home = join(scratch, `home-${uses++}`);
    const cwd = join(scratch, `work-${uses++}`);
    mkdirSync(cwd);
    const caller = { cwd, uid: process.getuid?.() };
    const path = recordPath(home);
    const running = (executable: string) => ({
      platform: PLATFORM,
      executable,
    });
    const put = (dir: string, edit: Partial<InstallRequest> = {}) =>
      install(request(dir, edit), {
        home,
        caller,
        running: running(program),
        // The harness here is a few bytes that no machine runs.
        ports: {
          check: () => Promise.resolve({ ok: true, value: undefined }),
          refresh: () => Promise.resolve([]),
        },
      });
    return {
      home,
      path,
      install: put,
      /** The installed set as the harness running from `executable` sees it. */
      read: (executable?: string) =>
        readInstalled({
          recordPath: path,
          caller,
          running: running(
            executable ?? JSON.parse(readFileSync(path, "utf8")).harness.path,
          ),
        }),
    };
  }
  type TestHome = ReturnType<typeof newHome>;

  /** Expects a refusal that leaves `home` with exactly the verified set it had. */
  async function expectKept(
    home: TestHome,
    act: () => Promise<Outcome<unknown>>,
    reason: string,
  ) {
    const before = readFileSync(home.path, "utf8");
    expect(reasonOf(await act())).toContain(reason);
    expect(readFileSync(home.path, "utf8")).toBe(before);
    expect(reasonOf(home.read())).toBe("accepted");
    expect(
      readdirSync(dirname(home.path)).filter((n) => n.startsWith(".staging-")),
    ).toEqual([]);
  }

  test("leaves a set that verifies, which nobody else can write", async () => {
    const home = newHome();
    const outcome = await home.install(release(3));
    expect(reasonOf(outcome)).toBe("accepted");
    const installed = home.read();
    expect(reasonOf(installed)).toBe("accepted");
    if (!installed.ok) return;
    expect(managedProblem(installed.value)).toBeUndefined();
    const { harness, manifest } = installed.value.record;
    expect(statSync(harness.path).mode & 0o777).toBe(0o555);
    expect(statSync(manifest.path).mode & 0o777).toBe(0o444);
    expect(statSync(home.path).mode & 0o777).toBe(0o600);
  });

  test("a newer release replaces it; the one before stays until the next", async () => {
    const home = newHome();
    for (const sequence of [3, 4, 5]) {
      expect(reasonOf(await home.install(release(sequence)))).toBe("accepted");
      const installed = home.read();
      expect(installed.ok && installed.value.record.sequence).toBe(sequence);
    }
    const releases = () =>
      readdirSync(dirname(home.path)).filter((name) => name.length === 64);
    expect(releases()).toHaveLength(2);
  });

  test("a stale upgrade cannot overwrite a same-release record update", async () => {
    const home = newHome();
    const current = release(3);
    const next = release(4);
    expect(reasonOf(await home.install(current))).toBe("accepted");
    const installed = home.read();
    expect(installed.ok).toBe(true);
    if (!installed.ok) return;
    const stale = upgradeRequest(installed.value.record, {
      release: next,
      tools: [],
    });
    expect(
      reasonOf(await home.install(next, { dependencyDirs: ["node_modules"] })),
    ).toBe("accepted");
    await expectKept(home, () => home.install(next, stale), "changed");
  });

  test("the release in force installed again keeps the one before it", async () => {
    const home = newHome();
    const newest = release(4);
    for (const dir of [release(3), newest, newest])
      expect(reasonOf(await home.install(dir))).toBe("accepted");
    const kept = readdirSync(dirname(home.path));
    expect(kept.filter((name) => name.length === 64)).toHaveLength(2);
  });

  test("a release that cannot be removed stands in no upgrade's way", async () => {
    const home = newHome();
    const dir = dirname(home.path);
    for (const sequence of [3, 4])
      expect(reasonOf(await home.install(release(sequence)))).toBe("accepted");
    const latest = home.read();
    // The release that should go cannot: a directory in it refuses deletion.
    const oldest = readdirSync(dir)
      .filter((name) => name.length === 64)
      .map((name) => join(dir, name))
      .find(
        (at) => !(latest.ok && latest.value.record.harness.path.startsWith(at)),
      ) as string;
    mkdirSync(join(oldest, "stuck"));
    writeFileSync(join(oldest, "stuck", "file"), "");
    chmodSync(join(oldest, "stuck"), 0o555);
    try {
      expect(reasonOf(await home.install(release(5)))).toBe("accepted");
      expect(JSON.parse(readFileSync(home.path, "utf8")).sequence).toBe(5);
      expect(existsSync(oldest)).toBe(true);
    } finally {
      chmodSync(join(oldest, "stuck"), 0o755);
    }
  });

  test("a clean-up that fails hides neither the first failure nor the lock's end", async () => {
    const home = newHome();
    expect(reasonOf(await home.install(release(3)))).toBe("accepted");
    const dir = dirname(home.path);
    const stuck = join(dir, ".staging-stuck");
    mkdirSync(stuck);
    writeFileSync(join(stuck, "file"), "");
    chmodSync(stuck, 0o555);
    const lost = release(4);
    rmSync(join(lost, `jig-${PLATFORM}`));
    try {
      expect(reasonOf(await home.install(lost))).toContain("(ENOENT)");
      expect(reasonOf(await home.install(release(5)))).toBe("accepted");
    } finally {
      chmodSync(stuck, 0o755);
    }
  });

  test("a record that is a link to nothing is no first install", async () => {
    const home = newHome();
    expect(reasonOf(await home.install(release(3)))).toBe("accepted");
    rmSync(home.path);
    symlinkSync(join(scratch, "nowhere"), home.path);
    expect(reasonOf(await home.install(release(4)))).toContain(
      "is a symbolic link",
    );
  });

  test("a directory others could enter is closed to them", async () => {
    const home = newHome();
    const dir = dirname(home.path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o777);
    expect(reasonOf(await home.install(release(3)))).toBe("accepted");
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  test.each<[string, (home: TestHome) => Promise<Outcome<unknown>>, string]>([
    [
      "an older release",
      (h) => h.install(release(2)),
      "release 2 is not newer",
    ],
    [
      "another release of the same sequence",
      (h) => h.install(release(3, "another harness")),
      "release 3 is not newer",
    ],
    [
      "a release signed by a key this machine does not trust",
      (h) => {
        const other = generateKeyPairSync("ed25519");
        const dir = release(4, "h", (m) => m, other.privateKey);
        const der = other.publicKey.export({ format: "der", type: "spki" });
        writeFileSync(join(dir, "release.pub"), der.toString("base64"));
        return h.install(dir);
      },
      "not signed by the key this machine trusts",
    ],
    [
      "a harness other than the signed build",
      (h) => {
        const dir = release(4);
        writeFileSync(join(dir, `jig-${PLATFORM}`), "swapped");
        return h.install(dir);
      },
      "is not the build it signs",
    ],
    [
      "a release that lost its harness",
      (h) => {
        const dir = release(4);
        rmSync(join(dir, `jig-${PLATFORM}`));
        return h.install(dir);
      },
      "the set installed before is still in force",
    ],
    [
      "a release without this platform",
      (h) =>
        h.install(
          release(4, "h", (m) => ({
            ...m,
            parts: {
              ...m.parts,
              jig: { ...m.parts.jig, files: [programNamed("other-x64", "h")] },
            },
          })),
        ),
      `no harness for ${PLATFORM}`,
    ],
    [
      "a plugin the release was not tested with",
      (h) => {
        const dir = release(4, "h", (m) => ({
          ...m,
          parts: {
            ...m.parts,
            plugin: { ...m.parts.plugin, tree: digestOf("old") },
          },
        }));
        return h.install(dir);
      },
      "is not the one tested with this harness",
    ],
    [
      "a tool the release does not lock",
      (h) =>
        h.install(release(4), {
          tools: [{ id: "codex", pluginRoot: plugin, program }],
        }),
      "did not test the codex plugin",
    ],
    [
      "a program that is not there",
      (h) =>
        h.install(release(4), { programs: { git: join(scratch, "no-git") } }),
      "git at",
    ],
    [
      "another install under way",
      async (h) => {
        const lock = await holdElsewhere(dirname(h.path));
        const outcome = await h.install(release(4));
        await lock.release();
        return outcome;
      },
      "another install, upgrade or way back is running",
    ],
  ])("%s is refused and changes nothing", async (_name, act, reason) => {
    const home = newHome();
    expect(reasonOf(await home.install(release(3)))).toBe("accepted");
    await expectKept(home, () => act(home), reason);
  });

  describe("over an installation from before the first release", () => {
    /** A machine whose list is in the format that no published release had. */
    async function oldHome() {
      const home = newHome();
      expect(reasonOf(await home.install(release(3)))).toBe("accepted");
      const record = JSON.parse(readFileSync(home.path, "utf8"));
      const list = JSON.stringify({
        schema: "jig-release-manifest/v1",
        manifest: { sequence: 3 },
      });
      chmodSync(record.manifest.path, 0o644);
      writeFileSync(record.manifest.path, list);
      record.manifest.digest = digestOf(list);
      writeFileSync(home.path, JSON.stringify(record));
      return home;
    }
    /** A release signed by a key this machine has never seen, as the first published one is. */
    function firstRelease(sequence: number): string {
      const published = generateKeyPairSync("ed25519");
      const dir = release(sequence, "h", (m) => m, published.privateKey);
      const der = published.publicKey.export({ format: "der", type: "spki" });
      writeFileSync(join(dir, "release.pub"), der.toString("base64"));
      return dir;
    }
    const anew = (home: TestHome) =>
      `remove ${home.path} and install jig anew. The machine stays enrolled with its hub`;

    test("says to install anew, and then the machine is still enrolled", async () => {
      const home = await oldHome();
      const enrollment = openEnrollmentState(
        join(home.home, "dispatcher"),
        "hub-a",
      );
      const enrolled = enrollment.write(ENROLLMENT);
      expect(reasonOf(home.read())).toContain(anew(home));
      const first = firstRelease(1);
      const before = readFileSync(home.path, "utf8");
      expect(reasonOf(await home.install(first))).toContain(anew(home));
      expect(readFileSync(home.path, "utf8")).toBe(before);

      rmSync(home.path);
      expect(reasonOf(await home.install(first))).toBe("accepted");
      expect(reasonOf(home.read())).toBe("accepted");
      expect(enrollment.current()).toEqual(enrolled);
    });

    test("takes a newer one of the same key, as the hub's installer makes them", async () => {
      const home = await oldHome();
      expect(reasonOf(await home.install(release(4)))).toBe("accepted");
      expect(reasonOf(home.read())).toBe("accepted");
    });
  });

  test("an install interrupted before the record changed is as if it never ran", async () => {
    const home = newHome();
    expect(reasonOf(await home.install(release(3)))).toBe("accepted");
    // What a kill between copying and the record's rename leaves behind.
    const dir = dirname(home.path);
    mkdirSync(join(dir, ".staging-killed"));
    writeFileSync(join(dir, ".staging-killed", "jig"), "half a har");
    writeFileSync(join(dir, ".staging-record-1"), "{");
    expect(reasonOf(home.read())).toBe("accepted");
    expect(reasonOf(await home.install(release(4)))).toBe("accepted");
    expect(readdirSync(dir).filter((n) => n.startsWith("."))).toEqual([]);
  });

  test("the same release again repairs a damaged copy", async () => {
    const home = newHome();
    const dir = release(3);
    expect(reasonOf(await home.install(dir))).toBe("accepted");
    const { harness } = JSON.parse(readFileSync(home.path, "utf8"));
    chmodSync(harness.path, 0o755);
    writeFileSync(harness.path, "swapped");
    expect(reasonOf(home.read())).toContain("the running harness is not");
    expect(reasonOf(await home.install(dir))).toBe("accepted");
    expect(reasonOf(home.read())).toBe("accepted");
  });

  test("a damaged record is never replaced, so the trusted key cannot be forgotten that way", async () => {
    const home = newHome();
    expect(reasonOf(await home.install(release(3)))).toBe("accepted");
    writeFileSync(home.path, "{}");
    const told = reasonOf(await home.install(release(4)));
    expect(told).toContain("is not valid at");
    expect(told).toContain("to start over, remove /");
    expect(readFileSync(home.path, "utf8")).toBe("{}");
  });

  test("nothing is installed inside a checkout", async () => {
    const home = newHome();
    mkdirSync(join(home.home, ".git"), { recursive: true });
    expect(reasonOf(await home.install(release(3)))).toContain(
      "is inside a repository checkout",
    );
    expect(existsSync(home.path)).toBe(false);
  });

  test("a copy that runs from elsewhere is checked as well as the installed one", async () => {
    const home = newHome();
    expect(reasonOf(await home.install(release(3)))).toBe("accepted");
    const { harness } = JSON.parse(readFileSync(home.path, "utf8"));
    const copy = join(scratch, "copy");
    writeFileSync(copy, readFileSync(harness.path));
    expect(reasonOf(home.read(copy))).toBe("accepted");
    chmodSync(harness.path, 0o755);
    writeFileSync(harness.path, "swapped");
    chmodSync(harness.path, 0o555);
    expect(reasonOf(home.read(copy))).toContain(
      "was changed after the install",
    );
  });

  test("the agent tool's own copy may move on; a change of jig's refuses managed work", async () => {
    const home = newHome();
    expect(reasonOf(await home.install(release(3)))).toBe("accepted");
    const installed = home.read();
    expect(reasonOf(installed)).toBe("accepted");
    if (!installed.ok) return;
    const [tool] = installed.value.record.tools;
    if (tool === undefined) throw new Error("a tool was installed");
    // What a marketplace's own update does.
    const extra = join(plugin, "extra.md");
    writeFileSync(extra, "");
    try {
      expect(driftedTools(installed.value)).toEqual([]);
      expect(managedProblem(installed.value)).toBeUndefined();
      expect(toolSetDrift(installed.value, tool)).toBeUndefined();
      expect(toolDrift(installed.value.manifest, tool)?.reason).toContain(
        "is not the one tested with this harness",
      );
    } finally {
      rmSync(extra);
    }
    const own = installed.value.record.plugin.path;
    chmodSync(own, 0o755);
    writeFileSync(join(own, "extra.md"), "");
    expect(driftedTools(installed.value)).toHaveLength(1);
    expect(managedProblem(installed.value)?.code).toBe("version-incompatible");
    expect(toolSetDrift(installed.value, tool)?.reason).toContain(
      "was changed after the install",
    );
    const bare = newHome();
    expect(reasonOf(await bare.install(release(3), { tools: [] }))).toBe(
      "accepted",
    );
    const none = bare.read();
    expect(none.ok && managedProblem(none.value)?.reason).toContain(
      "no agent tool",
    );
  });

  test("an agent program changed after the install refuses managed work", async () => {
    const home = newHome();
    expect(reasonOf(await home.install(release(3)))).toBe("accepted");
    const before = readFileSync(program);
    const installed = home.read();
    expect(reasonOf(installed)).toBe("accepted");
    if (!installed.ok) return;
    expect(driftedTools(installed.value)).toEqual([]);
    try {
      writeFileSync(program, `${before.toString("utf8")}\n# updated\n`);
      const drift = driftedTools(installed.value);
      expect(drift.map(({ reason }) => reason)).toEqual([
        `the claude-code program at ${program} changed after the install`,
      ]);
      expect(managedProblem(installed.value)?.code).toBe(
        "version-incompatible",
      );
      const selected = installed.value.record.tools[0];
      if (selected !== undefined)
        expect(toolSetDrift(installed.value, selected)?.reason).toContain(
          "changed after the install",
        );
    } finally {
      writeFileSync(program, before);
    }
  });

  test("a missing installed program identifies the tool that blocks managed work", async () => {
    const home = newHome();
    expect(reasonOf(await home.install(release(3)))).toBe("accepted");
    const installed = home.read();
    expect(reasonOf(installed)).toBe("accepted");
    if (!installed.ok) return;
    const { record } = installed.value;
    expect(
      managedProblem({
        ...installed.value,
        record: {
          ...record,
          tools: record.tools.map((tool) => ({
            ...tool,
            program: join(scratch, "missing-program"),
          })),
        },
      }),
    ).toMatchObject({
      code: "version-incompatible",
      toolUnavailable: true,
      installationTool: "claude-code",
    });
  });
});

describe("the arguments of an install", () => {
  const GOOD = [
    "--release",
    "/r",
    "--trust-key",
    "/k",
    "--git",
    "/usr/bin/git",
  ];

  test("name a release, a key, programs, tools and forges", async () => {
    expect(
      installRequest([
        ...GOOD,
        "--gh",
        "/usr/bin/gh",
        "--tool",
        "claude-code=/plugin,/bin/claude",
        "--forge",
        "forge.example=https://forge.example/api/v3",
      ]),
    ).toEqual({
      ok: true,
      value: {
        release: "/r",
        key: { file: "/k" },
        tools: [
          { id: "claude-code", pluginRoot: "/plugin", program: "/bin/claude" },
        ],
        programs: { git: "/usr/bin/git", gh: "/usr/bin/gh" },
        forges: [
          { host: "forge.example", apiBase: "https://forge.example/api/v3" },
        ],
      },
    });
    const plain = installRequest(GOOD);
    expect(plain.ok && plain.value.forges).toEqual([
      { host: "github.com", apiBase: "https://api.github.com" },
    ]);
  });

  test("name the dependency directories a worktree may hold, and none by default", async () => {
    const named = installRequest([
      ...GOOD,
      "--dependencies",
      "node_modules",
      "--dependencies",
      ".venv",
    ]);
    expect(named.ok && named.value.dependencyDirs).toEqual([
      "node_modules",
      ".venv",
    ]);
    const plain = installRequest(GOOD);
    expect(plain.ok && "dependencyDirs" in plain.value).toBe(false);
  });

  test("a dependency directory that is not a plain name is named with its option", async () => {
    expect(
      reasonOf(installRequest([...GOOD, "--dependencies", "a/b"])),
    ).toContain('--dependencies "a/b" is not a plain directory name');
  });

  test.each([
    [["--trust-key", "/k", "--git", "/g"]],
    [[...GOOD, "--dependencies", "a/b"]],
    [[...GOOD, "--dependencies", ".git"]],
    [[...GOOD, "--dependencies", ".."]],
    [[...GOOD, "--dependencies"]],
    [["--release", "/r", "--git", "/g"]],
    [["--release", "/r", "--trust-key", "/k"]],
    [["--release", "/r", "--trust-key", "/k", "--git", "git"]],
    [[...GOOD, "--tool", "claude-code=/plugin"]],
    [[...GOOD, "--tool", "other=/plugin,/bin/other"]],
    [[...GOOD, "--forge", "forge.example=http://forge.example"]],
    [[...GOOD, "--unknown"]],
    [[...GOOD, "stray"]],
  ])("%p are malformed", (args) => {
    expect(reasonOf(installRequest(args))).toContain("invalid-request: ");
  });
});
