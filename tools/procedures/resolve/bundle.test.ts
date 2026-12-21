import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { gitIn, scratch, scratchRepo } from "../test-repo.ts";
import {
  collectProgramAssets,
  openCatalogBundle,
  openInlineDirectory,
} from "./bundle.ts";
import { createCatalogFixture } from "./test-fixtures.ts";

describe("verified local catalog bundles and inline directories", () => {
  test("reads verified files from a pinned SHA-1 and SHA-256 Git bundle", async () => {
    for (const format of ["sha1", "sha256"] as const) {
      const fixture = createCatalogFixture({ format });
      const opened = await openCatalogBundle({
        gitDir: fixture.repo.gitDir,
        repository: fixture.repository,
        revision: fixture.revision,
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) continue;
      try {
        const lookup = opened.value.lookupProcedure("ci/efficiency");
        expect(lookup.ok).toBe(true);
        if (!lookup.ok) continue;
        expect(lookup.value.definitionPath).toBe(
          "ci/efficiency/procedure.yaml",
        );
        expect(lookup.value.packageDir).toBe("ci/efficiency");
        const reader = opened.value.packageReader(lookup.value.packageDir);
        const program = await collectProgramAssets(
          reader,
          "check.ts",
          "ci/efficiency/procedure.yaml",
        );
        expect(program.ok).toBe(true);
        if (!program.ok) continue;
        expect(program.value.entry.path).toBe("check.ts");
        expect(program.value.imports.map((file) => file.path)).toEqual([
          "helper.ts",
        ]);
      } finally {
        opened.value.close();
      }
    }
  });

  test("rejects floating references, short SHAs and missing pins", async () => {
    const fixture = createCatalogFixture();
    for (const badPin of [
      "",
      "main",
      "HEAD",
      "v1.0.0",
      fixture.revision.slice(0, 12),
    ]) {
      const opened = await openCatalogBundle({
        gitDir: fixture.repo.gitDir,
        repository: fixture.repository,
        revision: badPin,
      });
      expect(opened.ok).toBe(false);
      if (!opened.ok) {
        expect(opened.failure.code).toBe("missing-pin");
      }
    }
  });

  test("rejects tampered Git blob objects in the local object store", async () => {
    const fixture = createCatalogFixture();
    const blobOid = fixture.repo.git(
      "rev-parse",
      `${fixture.revision}:ci/efficiency/check.ts`,
    );
    const objectPath = join(
      fixture.repo.gitDir,
      "objects",
      blobOid.slice(0, 2),
      blobOid.slice(2),
    );
    const tamperedContent = Buffer.from("export const hacked = true;\n");
    const rawObject = Buffer.concat([
      Buffer.from(`blob ${tamperedContent.length}\0`),
      tamperedContent,
    ]);
    chmodSync(objectPath, 0o644);
    writeFileSync(objectPath, deflateSync(rawObject));

    const opened = await openCatalogBundle({
      gitDir: fixture.repo.gitDir,
      repository: fixture.repository,
      revision: fixture.revision,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    try {
      const reader = opened.value.packageReader("ci/efficiency");
      const file = await reader.readFile("check.ts", "check.program");
      expect(file.ok).toBe(false);
      if (!file.ok) {
        expect(file.failure.code).toBe("tampered");
      }
    } finally {
      opened.value.close();
    }
  });

  test("rejects tampered Git commit objects in the local object store", async () => {
    const fixture = createCatalogFixture();
    const objectPath = join(
      fixture.repo.gitDir,
      "objects",
      fixture.revision.slice(0, 2),
      fixture.revision.slice(2),
    );
    const rawCommit = fixture.repo.git("cat-file", "commit", fixture.revision);
    const mutated = Buffer.from(`${rawCommit}\ntampered\n`);
    const rawObject = Buffer.concat([
      Buffer.from(`commit ${mutated.length}\0`),
      mutated,
    ]);
    chmodSync(objectPath, 0o644);
    writeFileSync(objectPath, deflateSync(rawObject));

    const opened = await openCatalogBundle({
      gitDir: fixture.repo.gitDir,
      repository: fixture.repository,
      revision: fixture.revision,
    });
    expect(opened.ok).toBe(false);
    if (!opened.ok) {
      expect(opened.failure.code).toBe("tampered");
    }
  });

  test("rejects tampered Git tree objects in the local object store", async () => {
    const fixture = createCatalogFixture();
    const treeOid = fixture.repo.git("rev-parse", `${fixture.revision}^{tree}`);
    const objectPath = join(
      fixture.repo.gitDir,
      "objects",
      treeOid.slice(0, 2),
      treeOid.slice(2),
    );
    const fakeTree = Buffer.from(`100644 bogus\0${"a".repeat(20)}`, "latin1");
    const rawObject = Buffer.concat([
      Buffer.from(`tree ${fakeTree.length}\0`),
      fakeTree,
    ]);
    chmodSync(objectPath, 0o644);
    writeFileSync(objectPath, deflateSync(rawObject));

    const opened = await openCatalogBundle({
      gitDir: fixture.repo.gitDir,
      repository: fixture.repository,
      revision: fixture.revision,
    });
    expect(opened.ok).toBe(false);
    if (!opened.ok) {
      expect(opened.failure.code).toBe("tampered");
    }
  });

  test("rejects symlinks inside a pinned Git bundle", async () => {
    const repo = scratchRepo({ name: "symlink-catalog" });
    repo.write("secret.txt", "outside package\n");
    repo.write(
      "catalog.yaml",
      "version: 1\nprocedures:\n  ci/efficiency: ci/efficiency/procedure.yaml\n",
    );
    repo.write("ci/efficiency/procedure.yaml", "version: 1\n");
    repo.git(
      "add",
      "secret.txt",
      "catalog.yaml",
      "ci/efficiency/procedure.yaml",
    );
    const targetBlob = gitIn(
      repo.dir,
      ["hash-object", "-w", "--stdin"],
      "../secret.txt",
    );
    repo.git(
      "update-index",
      "--add",
      "--cacheinfo",
      `120000,${targetBlob},ci/efficiency/check.ts`,
    );
    repo.git("commit", "-q", "-m", "add symlinked check");
    const rev = repo.git("rev-parse", "HEAD");

    const opened = await openCatalogBundle({
      gitDir: repo.gitDir,
      repository: "example/maintenance",
      revision: rev,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    try {
      const reader = opened.value.packageReader("ci/efficiency");
      const file = await reader.readFile("check.ts", "check.program");
      expect(file.ok).toBe(false);
      if (!file.ok) {
        expect(file.failure.code).toBe("symlink-refused");
      }
    } finally {
      opened.value.close();
    }
  });

  test("rejects submodules inside a pinned Git bundle", async () => {
    const sub = scratchRepo({ name: "sub-mod" });
    sub.write("check.ts", "export const x = 1;\n");
    const subRev = sub.commit("sub commit");

    const repo = scratchRepo({ name: "submodule-catalog" });
    repo.write(
      "catalog.yaml",
      "version: 1\nprocedures:\n  ci/efficiency: ci/efficiency/procedure.yaml\n",
    );
    repo.write("ci/efficiency/procedure.yaml", "version: 1\n");
    repo.git("add", "catalog.yaml", "ci/efficiency/procedure.yaml");
    repo.git(
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${subRev},ci/efficiency/sub`,
    );
    repo.git("commit", "-q", "-m", "add submodule");
    const rev = repo.git("rev-parse", "HEAD");

    const opened = await openCatalogBundle({
      gitDir: repo.gitDir,
      repository: "example/maintenance",
      revision: rev,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    try {
      const reader = opened.value.packageReader("ci/efficiency");
      const file = await reader.readFile("sub/check.ts", "check.program");
      expect(file.ok).toBe(false);
      if (!file.ok) {
        expect(file.failure.code).toBe("symlink-refused");
      }
    } finally {
      opened.value.close();
    }
  });

  test("rejects path escapes in catalog paths and check imports", async () => {
    const fixture = createCatalogFixture({
      checkSource: 'import { x } from "../outside.ts";\nexport const y = x;\n',
    });
    const opened = await openCatalogBundle({
      gitDir: fixture.repo.gitDir,
      repository: fixture.repository,
      revision: fixture.revision,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    try {
      const reader = opened.value.packageReader("ci/efficiency");
      const escaped = await reader.readFile("../catalog.yaml", "check.program");
      expect(escaped.ok).toBe(false);
      if (!escaped.ok) expect(escaped.failure.code).toBe("path-escape");

      const abs = await reader.readFile("/etc/passwd", "check.program");
      expect(abs.ok).toBe(false);
      if (!abs.ok) expect(abs.failure.code).toBe("path-escape");

      const imported = await collectProgramAssets(
        reader,
        "check.ts",
        "ci/efficiency/procedure.yaml",
      );
      expect(imported.ok).toBe(false);
      if (!imported.ok) expect(imported.failure.code).toBe("path-escape");
    } finally {
      opened.value.close();
    }
  });

  test("rejects symlinks and path escapes in inline trusted study directories", async () => {
    const root = scratch("inline-root");
    const outside = scratch("inline-outside");
    writeFileSync(join(outside, "secret.ts"), "export const secret = 1;\n");
    mkdirSync(join(root, "sub"), { recursive: true });
    symlinkSync(join(outside, "secret.ts"), join(root, "link.ts"));
    symlinkSync(outside, join(root, "linked-dir"));

    const opened = openInlineDirectory({
      rootDir: root,
      sourceLabel: "study.yaml",
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const fileLink = await opened.value.readFile("link.ts", "check.program");
    expect(fileLink.ok).toBe(false);
    if (!fileLink.ok) expect(fileLink.failure.code).toBe("symlink-refused");

    const dirLink = await opened.value.readFile(
      "linked-dir/secret.ts",
      "check.program",
    );
    expect(dirLink.ok).toBe(false);
    if (!dirLink.ok) expect(dirLink.failure.code).toBe("symlink-refused");

    const escapedPath = await opened.value.readFile(
      "../outside.ts",
      "check.program",
    );
    expect(escapedPath.ok).toBe(false);
    if (!escapedPath.ok) expect(escapedPath.failure.code).toBe("path-escape");

    linkSync(join(outside, "secret.ts"), join(root, "hardlinked.ts"));
    const hardlink = await opened.value.readFile(
      "hardlinked.ts",
      "check.program",
    );
    expect(hardlink.ok).toBe(false);
    if (!hardlink.ok) expect(hardlink.failure.code).toBe("symlink-refused");
  });

  test("reads a file under a folder whose name begins or ends with two dots in an inline trusted study directory", async () => {
    const root = scratch("inline-dots");
    for (const dir of ["..lib", "lib.."]) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, dir, "check.ts"), "export const v = 1;\n");
    }
    const opened = openInlineDirectory({
      rootDir: root,
      sourceLabel: "study.yaml",
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    for (const path of ["..lib/check.ts", "lib../check.ts"]) {
      const read = await opened.value.readFile(path, "check.program");
      expect([path, read.ok]).toEqual([path, true]);
    }
  });

  test("scans .tsx check programs for transitive imports and handles linked .git files without throwing", async () => {
    const fixture = createCatalogFixture({
      checkSource: 'import { x } from "../escape.tsx";\nexport const v = x;\n',
    });
    fixture.repo.write(
      "ci/efficiency/check.tsx",
      'import { x } from "../escape.tsx";\nexport const v = x;\n',
    );
    const rev = fixture.repo.commit("add tsx check");
    // Pass a .git file (like a linked worktree) rather than a directory.
    const linkedDir = scratch("linked-gitfile");
    const gitFile = join(linkedDir, ".git");
    writeFileSync(gitFile, `gitdir: ${fixture.repo.gitDir}\n`);

    const opened = await openCatalogBundle({
      gitDir: gitFile,
      repository: fixture.repository,
      revision: rev,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    try {
      const reader = opened.value.packageReader("ci/efficiency");
      const scanned = await collectProgramAssets(
        reader,
        "check.tsx",
        "ci/efficiency/procedure.yaml",
      );
      expect(scanned.ok).toBe(false);
      if (!scanned.ok) expect(scanned.failure.code).toBe("path-escape");
    } finally {
      opened.value.close();
    }
  });
});
