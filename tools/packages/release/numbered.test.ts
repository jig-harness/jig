// Releases with versions, made from commits of a clone: what two builds of one
// commit share, and what a release that changes one part does with the others.
// The builds are the real ones, so each case says only what the plan's own
// tests (inputs.test.ts) cannot.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { filesOf } from "../../../packages/harness/src/archive.ts";
import { digestOf } from "../../../packages/harness/src/digest.ts";
import {
  HUB_PARTS,
  type ReleaseManifest,
} from "../../../packages/harness/src/manifest.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { git } from "../../plugin/artifact.ts";
import { buildName, makeRelease, type Numbered } from "../harness/release.ts";
import { Defect } from "../../../plugin/shared/outcome.ts";
import { buildPlugin } from "./plugin.ts";
import { copiedRepository } from "./repo-fixture.ts";

const { privateKey: key } = generateKeyPairSync("ed25519");
const FIRST = { plugin: "0.500.0", harness: "0.500.0", hub: "0.500.0" };

let repo: ReturnType<typeof copiedRepository>;
let firstCommit: string;
let first: ReleaseManifest;

const folder = (name: string): string => join(repo.scratch, name);
const release = (name: string, sequence: number, numbered?: Numbered) =>
  makeRelease({
    root: repo.root,
    out: folder(name),
    key,
    sequence,
    date: `2027-01-${10 + sequence}`,
    tools: ["claude-code"],
    ...(numbered === undefined ? {} : { numbered }),
  });
/** What a program of the release answers when it is asked for its version. */
function said(command: readonly string[]): string {
  const ran = Bun.spawnSync([...command], {
    env: { PATH: process.env.PATH ?? "", HOME: repo.scratch },
  });
  expectSpawnExit(ran, 0, "asking for a version");
  expect(ran.stderr.toString()).toBe("");
  return ran.stdout.toString();
}
const versionLine = (name: string): string =>
  said([join(folder(name), buildName()), "version"]);
/** Every file of a release, by its digest. */
const digests = (name: string) =>
  Object.fromEntries(
    readdirSync(folder(name))
      .sort()
      .map((file) => [file, digestOf(readFileSync(join(folder(name), file)))]),
  );
const text = (files: ReadonlyMap<string, Buffer>, path: string): string =>
  files.get(path)?.toString() ?? `no ${path}`;
/** The files in a part's archive. */
function unpacked(name: string, part: string): ReadonlyMap<string, Buffer> {
  const files = filesOf(readFileSync(join(folder(name), `jig-${part}.tar`)));
  if (!files.ok) throw new Error(files.reason);
  return files.value;
}

beforeAll(async () => {
  repo = copiedRepository();
  firstCommit = git(repo.root, ["rev-parse", "HEAD"]).trim();
  first = await release("first", 1, { versions: FIRST });
}, 120_000);
afterAll(() => repo.remove());

test("two builds of one commit give the same files", async () => {
  await release("again", 1, { versions: FIRST });
  expect(digests("again")).toEqual(digests("first"));
  expect(Object.keys(digests("first")).sort()).toEqual(
    [
      buildName(),
      "manifest.json",
      "release.pub",
      ...["plugin", "dispatcher", ...HUB_PARTS].map(
        (part) => `jig-${part}.tar`,
      ),
    ].sort(),
  );
}, 120_000);

test("the first release names every part with its version, commit and day, and the hub's database", () => {
  expect(first.products).toEqual({
    plugin: { version: "0.500.0" },
    harness: { version: "0.500.0" },
    hub: { version: "0.500.0" },
  });
  for (const part of Object.values(first.parts))
    expect(part).toMatchObject({
      version: "0.500.0",
      commit: firstCommit,
      firstReleased: "2027-01-11",
      bun: { version: Bun.version, revision: Bun.revision },
    });
  expect(first.hub?.oldestRelease).toBe(1);
});

test("the built parts say what the list says of them", () => {
  const plugin = unpacked("first", "plugin");
  for (const file of [
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    "runtime/build.json",
  ])
    expect(JSON.parse(text(plugin, file))).toMatchObject({
      version: "0.500.0",
    });
  expect(JSON.parse(text(plugin, "runtime/build.json"))).toEqual({
    version: "0.500.0",
    commit: firstCommit,
    changed: false,
  });
  expect(versionLine("first")).toBe(
    `jig 0.500.0 (commit ${firstCommit}, protocol ${first.protocolVersion})\n`,
  );
  for (const part of ["dispatcher", ...HUB_PARTS]) {
    const dir = folder(`unpacked-${part}`);
    for (const [path, content] of unpacked("first", part)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    expect(
      said([
        process.execPath,
        "--no-env-file",
        join(dir, "main.js"),
        "--version",
      ]),
    ).toBe(
      `jig-${part} 0.500.0 (commit ${firstCommit}, protocol ${first.protocolVersion})\n`,
    );
    expect(
      JSON.parse(readFileSync(join(dir, "package.json"), "utf8")),
    ).toMatchObject({ version: "0.500.0" });
  }
});

test("what the hub serves to a browser says no version", () => {
  const files = unpacked("first", "dashboard");
  // packages/hub/src/program/artifacts.ts serves all but these two.
  const served = [...files.keys()].filter(
    (path) => !["main.js", "package.json"].includes(path),
  );
  expect(served.length).toBeGreaterThan(5);
  for (const path of served) {
    expect(text(files, path)).not.toContain("0.500.0");
    expect(text(files, path)).not.toContain(firstCommit);
  }
});

test("a change to the dispatcher alone gives jig's line a version and names jig's own files again", async () => {
  git(repo.root, ["checkout", "-q", "-f", "--detach", firstCommit]);
  const path = "packages/dispatcher/src/main.ts";
  const commit = repo.commit({
    [path]: `${readFileSync(join(repo.root, path), "utf8")}\nexport const addedLater = true;\n`,
  });
  const previous = { manifest: first, folder: folder("first") };
  await expect(
    release("unasked", 2, { versions: {}, previous }),
  ).rejects.toThrow("the harness needs a version above 0.500.0");
  const second = await release("second", 2, {
    versions: { harness: "0.500.1" },
    previous,
    asksToAct: ["harness"],
  });
  expect(second.products).toEqual({
    plugin: { version: "0.500.0" },
    harness: { version: "0.500.1", actionRelease: 2 },
    hub: { version: "0.500.0" },
  });
  const { dispatcher, ...others } = second.parts;
  const { dispatcher: before, ...same } = first.parts;
  expect(others).toEqual(same);
  expect(dispatcher).toMatchObject({
    version: "0.500.1",
    commit,
    firstReleased: "2027-01-12",
  });
  expect(dispatcher.tree).not.toBe(before.tree);
  expect(second.hub).toEqual(first.hub);
  expect(digests("second")[buildName()]).toBe(digests("first")[buildName()]);
  // It still says the version it was built under.
  expect(versionLine("second")).toBe(versionLine("first"));

  // The next release keeps what the one before asked of its users.
  git(repo.root, ["checkout", "-q", "-f", "--detach", commit]);
  const readme = repo.commit({ "README.md": "Another text.\n" });
  const third = await release("third", 3, {
    versions: {},
    previous: { manifest: second, folder: folder("second") },
    // A hub that is not built again still reads what it read before.
    hasNoWayBack: true,
  });
  expect(readme).not.toBe(commit);
  expect(third.parts).toEqual(second.parts);
  expect(third.products).toEqual(second.products);
  expect(third.hub).toEqual(first.hub);
}, 120_000);

test("a file that the release before names and its folder does not hold as named makes no release", async () => {
  git(repo.root, ["checkout", "-q", "-f", "--detach", firstCommit]);
  const earlier = folder("altered");
  Bun.spawnSync(["cp", "-r", folder("first"), earlier]);
  writeFileSync(join(earlier, "jig-plugin.tar"), "something else");
  await expect(
    release("from-altered", 2, {
      versions: {},
      previous: { manifest: first, folder: earlier },
    }),
  ).rejects.toThrow("is not the file its release names");
  expect(readdirSync(repo.scratch)).not.toContain("from-altered");
});

test("a checkout with changes makes no numbered release, and its build says so without a number", async () => {
  git(repo.root, ["checkout", "-q", "-f", "--detach", firstCommit]);
  writeFileSync(join(repo.root, "note.txt"), "not committed\n");
  await expect(
    release("numbered-changed", 2, { versions: FIRST }),
  ).rejects.toThrow("this checkout has changes");
  const list = await release("checkout", 2);
  const version = `0.0.0-dev.g${firstCommit}.changed`;
  expect(list.products).toEqual({
    plugin: { version },
    harness: { version },
  });
  expect(Object.keys(list.parts)).toEqual(["plugin", "jig", "dispatcher"]);
  expect(versionLine("checkout")).toBe(
    `jig built from a checkout (commit ${firstCommit} with uncommitted changes, protocol ${list.protocolVersion})\n`,
  );
  expect(versionLine("checkout")).not.toMatch(/\d+\.\d+\.\d+/);
}, 120_000);

test.each<[string, number, Numbered["versions"], string]>([
  ["a word", 2, { ...FIRST, harness: "latest" }, "latest is no version"],
  ["a release's own number again", 1, {}, "release 1 does not come after"],
])("%s makes no release", async (_name, sequence, versions, reason) => {
  git(repo.root, ["checkout", "-q", "-f", "--detach", firstCommit]);
  git(repo.root, ["clean", "-q", "-f", "note.txt"]);
  await expect(
    release("refused", sequence, {
      versions,
      previous: { manifest: first, folder: folder("first") },
    }),
  ).rejects.toThrow(reason);
});

test("a release with versions builds its own plugin and takes no folder for it", async () => {
  git(repo.root, ["checkout", "-q", "-f", "--detach", firstCommit]);
  await expect(
    makeRelease({
      root: repo.root,
      out: folder("handed"),
      key,
      sequence: 1,
      date: "2027-01-11",
      tools: ["claude-code"],
      plugin: join(repo.root, "plugin"),
      numbered: { versions: FIRST },
    }),
  ).rejects.toThrow("builds the plugin from its commit");
});

test("a release that would leave out a platform of the one before is refused", async () => {
  git(repo.root, ["checkout", "-q", "-f", "--detach", firstCommit]);
  const [program] = first.parts.jig.files;
  if (program === undefined) throw new Defect("the first release has no jig");
  const other = { ...program, name: "jig-other", platform: "plan9-mips" };
  const manifest: ReleaseManifest = {
    ...first,
    parts: {
      ...first.parts,
      jig: { ...first.parts.jig, files: [program, other] },
    },
  };
  await expect(
    release("fewer", 2, {
      versions: { harness: "0.500.1" },
      previous: { manifest, folder: folder("first") },
    }),
  ).rejects.toThrow("release 1 has jig for plan9-mips");
});

test("a new form of the hub's database makes no release until somebody says whether the old hub still reads it", async () => {
  git(repo.root, ["checkout", "-q", "-f", "--detach", firstCommit]);
  const { hub } = first;
  if (hub === undefined) throw new Defect("the first release has no hub");
  const manifest = { ...first, hub: { ...hub, databaseForm: 1 } };
  await expect(
    release("unsaid", 2, {
      versions: { hub: "0.500.1" },
      previous: { manifest, folder: folder("first") },
    }),
  ).rejects.toThrow("say with hasNoWayBack");
});

test("a bundle with a file that the inputs do not name makes no release", async () => {
  git(repo.root, ["checkout", "-q", "-f", "--detach", firstCommit]);
  const path = "packages/dispatcher/src/main.ts";
  repo.commit({
    // The bundler joins the two halves of the name; the scan of imports does not.
    "packages/dispatcher/src/unnamed.ts": "export const unnamed = 1;\n",
    [path]: `${readFileSync(join(repo.root, path), "utf8")}\nexport const unnamed = await import("./unna" + "med.ts");\n`,
  });
  await expect(
    release("unnamed", 2, {
      versions: { harness: "0.500.1" },
      previous: { manifest: first, folder: folder("first") },
    }),
  ).rejects.toThrow("which tools/packages/release/inputs.ts does not name");
});

test.each([
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
  "runtime/build.json",
])(
  "a plugin handed to a build from a checkout is refused when its %s is another build's",
  async (path) => {
    git(repo.root, ["checkout", "-q", "-f", "--detach", firstCommit]);
    const name = path.replaceAll("/", "-");
    const plugin = buildPlugin(repo.root, folder(`handed${name}`));
    const at = join(plugin, path);
    writeFileSync(
      at,
      readFileSync(at, "utf8").replaceAll(firstCommit, "b".repeat(40)),
    );
    await expect(
      makeRelease({
        root: repo.root,
        out: folder(`signed${name}`),
        key,
        sequence: 1,
        date: "2027-01-11",
        tools: ["claude-code"],
        plugin,
      }),
    ).rejects.toThrow("is no build of this checkout");
  },
);
