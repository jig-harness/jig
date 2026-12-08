import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";

const script = resolve(import.meta.dir, "vendored-sources.ts");
const temp = mkdtempSync(join(tmpdir(), "jig-vendored-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const FILES = { "lib/main.js": "export const x = 1;\n", LICENSE: "MIT\n" };
const COPY_COMMAND = "cp node_modules/tiny/lib/main.js vendor/main.js";
let tarball = "";
let integrity = "";

beforeAll(() => {
  const source = join(temp, "src");
  for (const [name, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(source, name)), { recursive: true });
    writeFileSync(join(source, name), text);
  }
  writeFileSync(
    join(source, "package.json"),
    JSON.stringify({ name: "tiny", version: "1.2.3" }),
  );
  const packed = Bun.spawnSync(["bun", "pm", "pack", "--destination", temp], {
    cwd: source,
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(packed, 0, "bun pm pack");
  tarball = join(temp, "tiny-1.2.3.tgz");
  integrity = `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`;
});

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

let counter = 0;
/** A project with a lockfile, an installed copy of the package and a record. */
function project(options: { lockIntegrity?: string; version?: string } = {}) {
  const dir = join(temp, `project-${counter++}`);
  mkdirSync(join(dir, ".config"), { recursive: true });
  mkdirSync(join(dir, "node_modules/tiny/lib"), { recursive: true });
  for (const [name, text] of Object.entries(FILES))
    writeFileSync(join(dir, "node_modules/tiny", name), text);
  writeFileSync(
    join(dir, "node_modules/tiny/package.json"),
    JSON.stringify({ name: "tiny", version: options.version ?? "1.2.3" }),
  );
  // bun.lock is JSONC: trailing commas are part of the format.
  writeFileSync(
    join(dir, "bun.lock"),
    `{\n  "lockfileVersion": 1,\n  "packages": {\n    "tiny": ["tiny@1.2.3", "", {}, "${options.lockIntegrity ?? integrity}"],\n  }\n}\n`,
  );
  writeFileSync(
    join(dir, ".config/vendored-sources.yaml"),
    `# header\n\npackages:\n  tiny:\n    integrity: ${integrity}\n    files:\n      LICENSE: ${sha(FILES.LICENSE)}\n      lib/main.js: ${sha(FILES["lib/main.js"])}\n`,
  );
  return dir;
}

function run(args: string[]) {
  const result = Bun.spawnSync(["bun", script, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    output: `${result.stdout}${result.stderr}`,
  };
}

test("verify passes on a pristine install", () => {
  const result = run(["verify", "tiny", "--root", project()]);
  expect(result.exitCode).toBe(0);
  expectSpawnExit(result, 0);
});

test("verify names the package and the reinstall step for a modified file, and never offers the copy", () => {
  const dir = project();
  const file = join(dir, "node_modules/tiny/lib/main.js");
  rmSync(file);
  writeFileSync(file, "export const x = 2;\n");
  const result = run(["verify", "tiny", "--root", dir]);
  expectSpawnExit(result, 2);
  expect(result.output).toContain(
    "installed dependency tiny 1.2.3 is modified",
  );
  expect(result.output).toContain("lib/main.js");
  expect(result.output).toContain("Remove this worktree's node_modules");
  expect(result.output).not.toContain(COPY_COMMAND);
  expect(result.output).not.toContain("cp node_modules");
});

test("verify names the record command when the lockfile was bumped", () => {
  const dir = project({ lockIntegrity: `sha512-${"A".repeat(86)}==` });
  const result = run(["verify", "tiny", "--root", dir]);
  expectSpawnExit(result, 2);
  expect(result.output).toContain(
    "bun scripts/vendored-sources.ts record tiny",
  );
});

test("verify asks for an install when node_modules holds another version", () => {
  const result = run([
    "verify",
    "tiny",
    "--root",
    project({ version: "1.0.0" }),
  ]);
  expectSpawnExit(result, 2);
  expect(result.output).toContain("holds tiny 1.0.0");
  expect(result.output).toContain("bun install");
});

test("verify cannot decide for a package the record lacks", () => {
  const result = run(["verify", "other", "--root", project()]);
  expectSpawnExit(result, 2);
  expect(result.output).toContain("no entry for other");
});

test("record writes the published hashes of the files it lists and keeps the header", () => {
  const dir = project();
  const path = join(dir, ".config/vendored-sources.yaml");
  writeFileSync(
    path,
    `# header\n\npackages:\n  tiny:\n    integrity: sha512-${"A".repeat(86)}==\n    files:\n      lib/main.js: ${"a".repeat(64)}\n`,
  );
  expectSpawnExit(
    run(["record", "tiny", "--tarball", tarball, "--root", dir]),
    0,
  );
  const text = readFileSync(path, "utf8");
  expect(text.startsWith("# header\n")).toBe(true);
  expect(text).toContain(`integrity: ${integrity}`);
  expect(text).toContain(`lib/main.js: ${sha(FILES["lib/main.js"])}`);
  expect(text).not.toContain("a".repeat(64));
  expectSpawnExit(run(["verify", "tiny", "--root", dir]), 0);
});

test("record takes the files to pin for a new package", () => {
  const dir = project();
  rmSync(join(dir, ".config/vendored-sources.yaml"));
  expectSpawnExit(
    run([
      "record",
      "tiny",
      "--tarball",
      tarball,
      "--file",
      "LICENSE",
      "--root",
      dir,
    ]),
    0,
  );
  const text = readFileSync(join(dir, ".config/vendored-sources.yaml"), "utf8");
  expect(text).toContain(`LICENSE: ${sha(FILES.LICENSE)}`);
  expect(text).not.toContain("lib/main.js");
});

test("verify requires every declared generated input to be pinned", () => {
  const dir = project();
  const result = run(["verify", "tiny", "--file", "missing.js", "--root", dir]);
  expectSpawnExit(result, 2);
  expect(result.output).toContain("does not pin tiny/missing.js");
});

test("record refuses a tarball that is not the one the lockfile pins", () => {
  const dir = project({ lockIntegrity: "sha512-other" });
  const before = readFileSync(
    join(dir, ".config/vendored-sources.yaml"),
    "utf8",
  );
  const result = run(["record", "tiny", "--tarball", tarball, "--root", dir]);
  expectSpawnExit(result, 2);
  expect(result.output).toContain("Nothing was recorded");
  expect(readFileSync(join(dir, ".config/vendored-sources.yaml"), "utf8")).toBe(
    before,
  );
});

test("a usage mistake exits 2", () => {
  const missingCommand = run(["verify"]);
  const unknownCommand = run(["bogus"]);
  expect(missingCommand.exitCode).toBe(2);
  expect(unknownCommand.exitCode).toBe(2);
  expectSpawnExit(missingCommand, 2);
  expectSpawnExit(unknownCommand, 2);
});

const MALFORMED_RECORDS: Record<string, string> = {
  "packages is not a map": "packages: [1, 2]\n",
  "the top level is not a map": "- a\n- b\n",
  "an entry without an integrity string": "packages:\n  tiny:\n    files: {}\n",
  "an entry whose files are not strings":
    "packages:\n  tiny:\n    integrity: x\n    files:\n      LICENSE: 5\n",
  "an entry that lists no files":
    "packages:\n  tiny:\n    integrity: x\n    files: {}\n",
};

for (const [problem, text] of Object.entries(MALFORMED_RECORDS)) {
  test(`a malformed record (${problem}) fails verify naming the record, without offering to record`, () => {
    const dir = project();
    writeFileSync(join(dir, ".config/vendored-sources.yaml"), text);
    const result = run(["verify", "tiny", "--root", dir]);
    expectSpawnExit(result, 2);
    expect(result.output).toContain(".config/vendored-sources.yaml");
    expect(result.output).toContain("malformed");
    expect(result.output).not.toContain("Record it");
  });

  test(`a malformed record (${problem}) is not rewritten by record`, () => {
    const dir = project();
    const path = join(dir, ".config/vendored-sources.yaml");
    writeFileSync(path, text);
    const result = run(["record", "tiny", "--tarball", tarball, "--root", dir]);
    expectSpawnExit(result, 2);
    expect(result.output).toContain("malformed");
    expect(readFileSync(path, "utf8")).toBe(text);
  });
}

test("a scoped package is recorded as a quoted key and verifies", () => {
  const source = join(temp, "scoped-src");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "index.js"), "export {};\n");
  writeFileSync(
    join(source, "package.json"),
    JSON.stringify({ name: "@scope/tiny", version: "2.0.0" }),
  );
  const packed = Bun.spawnSync(["bun", "pm", "pack", "--destination", temp], {
    cwd: source,
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(packed, 0, "bun pm pack");
  const scopedTarball = join(temp, "scope-tiny-2.0.0.tgz");
  const scopedIntegrity = `sha512-${createHash("sha512").update(readFileSync(scopedTarball)).digest("base64")}`;
  const dir = join(temp, `project-${counter++}`);
  mkdirSync(join(dir, ".config"), { recursive: true });
  mkdirSync(join(dir, "node_modules/@scope/tiny"), { recursive: true });
  writeFileSync(join(dir, "node_modules/@scope/tiny/index.js"), "export {};\n");
  writeFileSync(
    join(dir, "node_modules/@scope/tiny/package.json"),
    JSON.stringify({ name: "@scope/tiny", version: "2.0.0" }),
  );
  writeFileSync(
    join(dir, "bun.lock"),
    `{\n  "lockfileVersion": 1,\n  "packages": {\n    "@scope/tiny": ["@scope/tiny@2.0.0", "", {}, "${scopedIntegrity}"],\n  }\n}\n`,
  );
  expectSpawnExit(
    run([
      "record",
      "@scope/tiny",
      "--tarball",
      scopedTarball,
      "--file",
      "index.js",
      "--root",
      dir,
    ]),
    0,
  );
  const text = readFileSync(join(dir, ".config/vendored-sources.yaml"), "utf8");
  expect(text).toContain('"@scope/tiny":');
  expectSpawnExit(run(["verify", "@scope/tiny", "--root", dir]), 0);
  const file = join(dir, "node_modules/@scope/tiny/index.js");
  rmSync(file);
  writeFileSync(file, "export const x = 1;\n");
  const result = run(["verify", "@scope/tiny", "--root", dir]);
  expectSpawnExit(result, 2);
  expect(result.output).toContain("@scope/tiny 2.0.0 is modified");
});

// Windows paths in the inventory's double-quoted YAML and in Bun's shell would
// read their backslashes as escapes; the runner's own suite skips Windows too.
test.skipIf(process.platform === "win32")(
  "the generated-file runner fails a modified installed dependency with the reinstall step and no regenerate remedy",
  () => {
    const dir = project();
    const file = join(dir, "node_modules/tiny/lib/main.js");
    rmSync(file);
    writeFileSync(file, "export const x = 2;\n");
    mkdirSync(join(dir, "vendor"), { recursive: true });
    writeFileSync(join(dir, "vendor/main.js"), FILES["lib/main.js"]);
    const verify = `bun ${script} verify tiny --root ${dir}`;
    writeFileSync(
      join(dir, "inventory.yaml"),
      [
        "generated:",
        "  - outputs: [vendor/main.js]",
        "    source: [bun.lock]",
        `    command: "${verify} && cp node_modules/tiny/lib/main.js vendor/main.js"`,
        `    check: "${verify} && diff node_modules/tiny/lib/main.js vendor/main.js"`,
        "",
      ].join("\n"),
    );
    Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
    Bun.spawnSync(["git", "add", "-A"], { cwd: dir });
    const runner = resolve(
      import.meta.dir,
      "../modules/M2-generated-artifact-freshness/reference/inventory/run-generated-checks.ts",
    );
    const result = Bun.spawnSync(["bun", runner, "inventory.yaml"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = `${result.stdout}${result.stderr}`;
    expectSpawnExit(result, 2);
    expect(output).toContain("installed dependency tiny 1.2.3 is modified");
    expect(output).toContain("Remove this worktree's node_modules");
    expect(output).not.toContain("run `cp");
    expect(output).not.toContain("cp node_modules");
  },
);
