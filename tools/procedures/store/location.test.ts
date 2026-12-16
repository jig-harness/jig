/**
 * Where the store lives and what makes a place unsafe: inside a working
 * tree (directly, through a link, or by a linked worktree's `.git` file),
 * a dangling link, a link where a store file belongs.
 */
import { describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  exceptOnWindows,
  skipsOnWindows,
} from "../../../lib/test-helpers/windows-skip.ts";
import {
  prepareStoreDirectory,
  resolveStoreDirectory,
  storeSlug,
  sweepTemporaries,
  writeAtomically,
} from "./location.ts";
import { scratch } from "./test-data.ts";

/** Windows refuses a symbolic link to an account without the privilege to make one. */
const posixLinks = it.skipIf(
  skipsOnWindows("file-system", "makes symbolic links"),
);

const env = (home: string) => ({ JIG_HOME: home });

describe("the store directory", () => {
  it("is named by repository and a digest, owner-only", () => {
    const home = scratch();
    const made = prepareStoreDirectory(env(home), "example/app");
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(made.value).toBe(join(home, "procedures", storeSlug("example/app")));
    expect(storeSlug("example/app")).toMatch(/^app-[0-9a-f]{16}$/);
    exceptOnWindows("Windows keeps access in lists, not in the mode", () => {
      expect(statSync(made.value).mode & 0o777).toBe(0o700);
      expect(statSync(join(home, "procedures")).mode & 0o777).toBe(0o700);
    });
  });

  it.skipIf(
    skipsOnWindows("file-system", "denies a directory search by its mode") ||
      process.getuid?.() === 0,
  )("refuses a place it cannot look into instead of calling it empty", () => {
    const closed = join(scratch(), "closed");
    mkdirSync(closed);
    chmodSync(closed, 0o000);
    const refused = resolveStoreDirectory(
      env(join(closed, "home")),
      "example/app",
    );
    chmodSync(closed, 0o700);
    expect(refused.ok ? null : refused.failure.code).toBe("unusable-location");
  });

  it("refuses a destination inside a working tree and creates nothing", () => {
    const tree = scratch();
    mkdirSync(join(tree, ".git"));
    const home = join(tree, "jig-home");
    const refused = prepareStoreDirectory(env(home), "example/app");
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.failure.code).toBe("inside-working-tree");
    expect(existsSync(home)).toBe(false);
  });

  posixLinks(
    "refuses a destination reached through a link into a working tree",
    () => {
      const tree = scratch();
      mkdirSync(join(tree, ".git"));
      mkdirSync(join(tree, "inside"));
      const outside = scratch();
      symlinkSync(join(tree, "inside"), join(outside, "home"));
      const refused = prepareStoreDirectory(
        env(join(outside, "home")),
        "example/app",
      );
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.failure.code).toBe("inside-working-tree");
      expect(readdirSync(join(tree, "inside"))).toEqual([]);
    },
  );

  it("refuses a linked worktree, whose .git is a file", () => {
    const tree = scratch();
    writeFileSync(join(tree, ".git"), "gitdir: /elsewhere\n");
    const refused = prepareStoreDirectory(env(join(tree, "h")), "example/app");
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.failure.code).toBe("inside-working-tree");
  });

  posixLinks("refuses a dangling link and a link that is a file", () => {
    const base = scratch();
    symlinkSync(join(base, "missing"), join(base, "dangling"));
    const dangling = prepareStoreDirectory(
      env(join(base, "dangling")),
      "example/app",
    );
    expect(dangling.ok).toBe(false);
    if (!dangling.ok) expect(dangling.failure.code).toBe("dangling-link");

    writeFileSync(join(base, "file"), "x");
    symlinkSync(join(base, "file"), join(base, "tofile"));
    const file = prepareStoreDirectory(
      env(join(base, "tofile")),
      "example/app",
    );
    expect(file.ok).toBe(false);
    if (!file.ok) expect(file.failure.code).toBe("unusable-location");
  });

  posixLinks("leaves the permissions of a directory it did not make", () => {
    const home = scratch();
    const shared = scratch();
    chmodSync(shared, 0o755);
    symlinkSync(shared, join(home, "procedures"));
    expect(prepareStoreDirectory(env(home), "example/app").ok).toBe(true);
    expect(statSync(shared).mode & 0o777).toBe(0o755);
  });

  posixLinks("refuses a symlinked store directory", () => {
    const home = scratch();
    const elsewhere = scratch();
    mkdirSync(join(home, "procedures"));
    symlinkSync(elsewhere, join(home, "procedures", storeSlug("example/app")));
    const refused = prepareStoreDirectory(env(home), "example/app");
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.failure.code).toBe("symlinked-store");
  });

  posixLinks(
    "refuses a link or non-regular file where the database or its siblings belong",
    () => {
      for (const name of [
        "state.sqlite",
        "state.sqlite-wal",
        "state.sqlite-shm",
        "state.sqlite-journal",
      ]) {
        const home = scratch();
        const dir = join(home, "procedures", storeSlug("example/app"));
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const target = join(scratch(), "target");
        writeFileSync(target, "x");
        symlinkSync(target, join(dir, name));
        const refused = prepareStoreDirectory(env(home), "example/app");
        expect(refused.ok).toBe(false);
        if (!refused.ok) expect(refused.failure.code).toBe("unsafe-file");
      }
      const home = scratch();
      const dir = join(home, "procedures", storeSlug("example/app"));
      mkdirSync(join(dir, "state.sqlite"), { recursive: true });
      const refused = prepareStoreDirectory(env(home), "example/app");
      expect(refused.ok).toBe(false);
    },
  );

  it("checks again on every open", () => {
    const home = scratch();
    expect(prepareStoreDirectory(env(home), "example/app").ok).toBe(true);
    mkdirSync(join(home, ".git"));
    const again = prepareStoreDirectory(env(home), "example/app");
    expect(again.ok).toBe(false);
    expect(resolveStoreDirectory(env(home), "example/app").ok).toBe(false);
  });
});

describe("writing a report", () => {
  posixLinks(
    "replaces a link at the report's name instead of following it",
    () => {
      const home = scratch();
      const made = prepareStoreDirectory(env(home), "example/app");
      if (!made.ok) throw new Error("no directory");
      const victim = join(scratch(), "victim");
      writeFileSync(victim, "keep");
      symlinkSync(victim, join(made.value, "report.json"));
      const written = writeAtomically(made.value, "report.json", "{}\n");
      expect(written.ok).toBe(true);
      expect(lstatSync(join(made.value, "report.json")).isSymbolicLink()).toBe(
        false,
      );
      expect(Bun.file(victim).size).toBe(4);
      expect(statSync(join(made.value, "report.json")).mode & 0o777).toBe(
        0o600,
      );
    },
  );

  it("sweeps only its own temporary files", () => {
    const home = scratch();
    const made = prepareStoreDirectory(env(home), "example/app");
    if (!made.ok) throw new Error("no directory");
    writeFileSync(join(made.value, ".report.json.abc123.tmp"), "partial");
    writeFileSync(join(made.value, "notes.tmp"), "someone else's");
    sweepTemporaries(made.value);
    expect(readdirSync(made.value)).toEqual(["notes.tmp"]);
  });
});
