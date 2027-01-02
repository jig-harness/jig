/**
 * What the `compare` and `sign` jobs of .github/workflows/release-build.yml
 * do, by running their own scripts, read from the workflow, on builds made
 * here: an altered file ends the run before the signature, and the signature
 * is over the list that was compared and nothing else.
 */
import { expect, test } from "bun:test";
import { createHash, createPublicKey, verify } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { resolveImport } from "../../../scripts/import-graph.ts";
import {
  pullRequestPaths,
  root,
  runJob,
  testScript,
} from "./workflow-fixture.ts";

const SCHEMA = "jig-release-manifest/v2";

const sha256 = (bytes: Buffer | string): string =>
  createHash("sha256").update(bytes).digest("hex");

/** One copy of a build at `dir`: three files and the list that names them, in its one written form. */
function build(dir: string): string {
  mkdirSync(join(dir, "files"), { recursive: true });
  const files = {
    "jig-linux-x64": "a program",
    "jig-plugin.tar": "a folder",
    "jig-dispatcher.tar": "another",
  };
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(dir, "files", name), text);
  const named = Object.entries(files).map(([name, text]) => ({
    digest: `sha256:${sha256(text)}`,
    name,
    size: text.length,
  }));
  const part = (at: number) => ({
    commit: "a".repeat(40),
    files: [named[at]],
    version: "0.0.0-dev",
  });
  const list = JSON.stringify({
    date: "2027-01-02",
    operations: ["one"],
    parts: { dispatcher: part(2), jig: part(0), plugin: part(1) },
    products: {
      harness: { version: "0.0.0-dev" },
      plugin: { version: "0.0.0-dev" },
    },
    protocolVersion: 1,
    sequence: 1,
  });
  writeFileSync(join(dir, "list"), list);
  return list;
}

const folder = () => mkdtempSync(join(tmpdir(), "jig-release-workflow-"));

/** Two equal copies, where `compare` looks for them. */
function copies() {
  const temp = folder();
  const list = build(join(temp, "first"));
  cpSync(join(temp, "first"), join(temp, "second"), { recursive: true });
  return { temp, list };
}

testScript("two equal copies hand on the digest of their list", () => {
  const { temp, list } = copies();
  const { run, output } = runJob("compare", temp);
  expectSpawnExit(run, 0);
  expect(output).toBe(`list=${sha256(list)}\n`);
});

testScript.each<[string, (second: string) => void, string]>([
  [
    "a changed file",
    (second) => appendFileSync(join(second, "files/jig-linux-x64"), "x"),
    "./files/jig-linux-x64 differs",
  ],
  [
    "a missing file",
    (second) => rmSync(join(second, "files/jig-plugin.tar")),
    "./files/jig-plugin.tar differs",
  ],
  [
    "another file",
    (second) => writeFileSync(join(second, "files/more"), ""),
    "./files/more differs: - in the first copy",
  ],
  [
    "another list",
    (second) => appendFileSync(join(second, "list"), " "),
    "./list differs",
  ],
])("a copy with %s ends the run and is named", (_, edit, message) => {
  const { temp } = copies();
  edit(join(temp, "second"));
  const { run, said, output } = runJob("compare", temp);
  expectSpawnExit(run, 1);
  expect(said).toContain(`::error::${message}`);
  expect(said.match(/::error::/g)).toHaveLength(1);
  expect(output).toBe("");
});

testScript("two copies without a list are no match", () => {
  const { temp } = copies();
  for (const copy of ["first", "second"]) rmSync(join(temp, copy, "list"));
  const { run, output } = runJob("compare", temp);
  expectSpawnExit(run, 1);
  expect(output).toBe("");
});

/** A build where `sign` looks for it. */
function received() {
  const temp = folder();
  const list = build(join(temp, "build"));
  return { temp, list, env: { LIST: sha256(list) } };
}

testScript(
  "the signature covers the compared list, by a key that only its public half outlives",
  () => {
    const { temp, list, env } = received();
    const { run, said, output } = runJob("sign", temp, env);
    expectSpawnExit(run, 0);

    const files = join(temp, "build/files");
    const text = readFileSync(join(files, "manifest.json"), "utf8");
    const der = Buffer.from(
      readFileSync(join(files, "release.pub"), "utf8").trim(),
      "base64",
    );
    const signature = (
      JSON.parse(text) as { signature: { keyId: string; value: string } }
    ).signature;
    // Canonical: the keys in order, no space, one line.
    expect(text).toBe(
      `{"manifest":${list},"schema":"${SCHEMA}","signature":{"algorithm":"ed25519","keyId":"sha256:${sha256(der)}","value":"${signature.value}"}}\n`,
    );
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    const isSigned = (bytes: string) =>
      verify(
        null,
        Buffer.from(bytes),
        key,
        Buffer.from(signature.value, "base64"),
      );
    expect(isSigned(`${SCHEMA}\n${list}`)).toBe(true);
    expect(isSigned(`${SCHEMA}\n${list} `)).toBe(false);

    // An Ed25519 private key in PEM begins with these letters after its first line.
    const left = readdirSync(temp, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        readFileSync(join(entry.parentPath, entry.name), "latin1"),
      );
    for (const each of [said, output, ...left])
      expect(each).not.toMatch(/PRIVATE KEY|MC4CAQAwBQYDK2Vw/);
  },
);

testScript("each run makes its own key", () => {
  const keys = [1, 2].map(() => {
    const { temp, env } = received();
    expectSpawnExit(runJob("sign", temp, env).run, 0);
    return readFileSync(join(temp, "build/files/release.pub"), "utf8");
  });
  expect(new Set(keys).size).toBe(2);
});

testScript.each<[string, (dir: string) => void]>([
  [
    "a list that was not compared",
    (dir) => appendFileSync(join(dir, "list"), " "),
  ],
  [
    "a file the list does not describe",
    (dir) => appendFileSync(join(dir, "files/jig-linux-x64"), "x"),
  ],
  ["a file too many", (dir) => writeFileSync(join(dir, "files/more"), "")],
  ["a file too few", (dir) => rmSync(join(dir, "files/jig-plugin.tar"))],
])("nothing is signed for %s", (_, edit) => {
  const { temp, env } = received();
  edit(join(temp, "build"));
  const { run } = runJob("sign", temp, env);
  expectSpawnExit(run, 1);
  expect(readdirSync(join(temp, "build/files"))).not.toContain("manifest.json");
  expect(readdirSync(temp)).not.toContain("public");
});

testScript.each(["manifest.json", "release.pub"])(
  "nothing is signed when a file of the release is called %s",
  (name) => {
    const { temp, list } = received();
    const dir = join(temp, "build");
    writeFileSync(join(dir, "files", name), "a program");
    rmSync(join(dir, "files/jig-linux-x64"));
    const renamed = list.replace("jig-linux-x64", name);
    writeFileSync(join(dir, "list"), renamed);
    const { run, said } = runJob("sign", temp, { LIST: sha256(renamed) });
    expectSpawnExit(run, 1);
    expect(said).toContain("the name of the list or of its key");
    expect(readdirSync(temp)).not.toContain("public");
  },
);

testScript.each<[string, (list: string) => string, string]>([
  ["two documents", (list) => list + list, "one written form"],
  ["a space too many", (list) => `${list} `, "one written form"],
  [
    "a key written twice",
    (list) => list.replace('"sequence":1', '"sequence":2,"sequence":1'),
    "one written form",
  ],
  [
    "keys in another order",
    (list) =>
      list
        .replace(',"sequence":1', "")
        .replace('{"date"', '{"sequence":1,"date"'),
    "one written form",
  ],
  [
    "no number",
    (list) => list.replace(',"sequence":1', ""),
    "lacks what every release says",
  ],
  [
    "a date with a line break behind it",
    (list) => list.replace("2027-01-02", "2027-01-02\\n"),
    "lacks what every release says",
  ],
  [
    "no version of a product",
    (list) => list.replace('"harness":{"version":"0.0.0-dev"}', '"harness":{}'),
    "lacks what every release says",
  ],
  [
    "no plugin among its products",
    (list) => list.replace(',"plugin":{"version":"0.0.0-dev"}', ""),
    "lacks what every release says",
  ],
  [
    "a part without its commit",
    (list) => list.replace(`"commit":"${"a".repeat(40)}",`, ""),
    "lacks what every release says",
  ],
  [
    "another size than its file has",
    (list) => list.replace('"size":9', '"size":10'),
    "another size",
  ],
])("nothing is signed for a compared list with %s", (_, edit, message) => {
  const { temp, list } = received();
  const edited = edit(list);
  expect(edited).not.toBe(list);
  writeFileSync(join(temp, "build/list"), edited);
  const { run, said } = runJob("sign", temp, { LIST: sha256(edited) });
  expectSpawnExit(run, 1);
  expect(said).toContain(message);
  expect(readdirSync(temp)).not.toContain("public");
});

/** What a release's build runs, found by its imports; not the helpers it shares with everything, nor what it only names. */
function machinery(): string[] {
  const scan = new Bun.Transpiler({ loader: "ts" });
  const paths = new Set(
    Bun.spawnSync(["git", "ls-files"], { cwd: root })
      .stdout.toString()
      .split("\n"),
  );
  const found = new Set<string>();
  const queue = ["tools/packages/release/build.ts"];
  for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
    if (found.has(at)) continue;
    found.add(at);
    if (!/^(?:tools|scripts)\//.test(at)) continue;
    const text = readFileSync(join(root, at), "utf8").replace(/^#!.*/, "");
    for (const { path } of scan.scanImports(text)) {
      const to = path.startsWith(".") ? resolveImport(at, path, paths) : null;
      if (to !== null) queue.push(to);
    }
  }
  /** What a release says of the programs, not how it is made. */
  const content = [
    "packages/harness/src/operations.ts",
    "packages/harness/src/tools.ts",
    "packages/hub/src/storage/version.ts",
  ];
  return [...found].filter(
    (path) => !/^(?:lib|plugin)\//.test(path) && !content.includes(path),
  );
}

test("a pull request that changes how a release is built starts the workflow", () => {
  const globs = pullRequestPaths().map((each) => new Bun.Glob(each));
  const needed = [
    ...machinery(),
    "packages/harness/src/shape.ts",
    "packages/protocol/scripts/generate.ts",
    "packages/tsconfig.base.json",
    "bun.lock",
    "bunfig.toml",
    "mise.toml",
    "package.json",
  ];
  expect(needed).toContain("tools/packages/inputs.ts");
  expect(
    needed.filter((path) => !globs.some((glob) => glob.match(path))),
  ).toEqual([]);
});

/** What GitHub says of a run, and how the workflow is asked to use it. */
const RUN = {
  path: ".github/workflows/release-build.yml",
  head_repository: { full_name: "o/r" },
  head_branch: "main",
  conclusion: "success",
};

/** Runs `inputs` for the earlier run `previous`, about which GitHub answers `answer`. */
function askFor(previous: string, answer: object, branch = "work") {
  const temp = folder();
  const bin = join(temp, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh\ncat << 'E'\n${JSON.stringify(answer)}\nE\n`,
    { mode: 0o755 },
  );
  return runJob("inputs", temp, {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    GITHUB_REPOSITORY: "o/r",
    PREVIOUS: previous,
    BRANCH: branch,
  });
}

testScript.each<[string, string, object]>([
  ["none", "", {}],
  ["one of main", "12", RUN],
  ["one of the same branch", "12", { ...RUN, head_branch: "work" }],
])("an earlier run may be %s", (_, previous, answer) => {
  const { run, output } = askFor(previous, answer);
  expectSpawnExit(run, 0);
  expect(output).toMatch(/^date=\d{4}-\d\d-\d\d\n$/);
});

testScript.each<[string, string, object, string]>([
  ["no number", "1/../2", RUN, "not the number of a run"],
  [
    "a run of another workflow",
    "12",
    { ...RUN, path: ".github/workflows/gates.yml" },
    "not a run of this workflow",
  ],
  [
    "a run of a fork",
    "12",
    { ...RUN, head_repository: { full_name: "x/r" } },
    "another repository's code",
  ],
  [
    "a run of another branch",
    "12",
    { ...RUN, head_branch: "other" },
    "of another branch",
  ],
  [
    "a run that failed",
    "12",
    { ...RUN, conclusion: "failure" },
    "did not succeed",
  ],
])("an earlier run may not be %s", (_, previous, answer, message) => {
  const { run, said } = askFor(previous, answer);
  expectSpawnExit(run, 1);
  expect(said).toContain(message);
});
