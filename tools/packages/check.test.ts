// The command, run as a subprocess in scratch copies of the workspace with a
// real `main` branch to compare against: a pass, a violation and a run that
// could not check, with the exit convention the gates use (0, 1, 2).
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { git } from "../plugin/artifact.ts";
import { check, checkIn } from "./test-helpers/check-command.ts";
import {
  checkPackages,
  clearStaleLock,
  comparisonStatus,
  writeSummary,
} from "./check.ts";
import {
  checkoutCopies,
  commitAll,
  type ScratchCopy,
} from "./scratch-workspace.ts";

const SLOW = 240_000;

test("a step summary that cannot be written only warns", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-summary-"));
  try {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      // A directory cannot be appended to: the summary warns instead of throwing.
      writeSummary(dir, "text");
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    const file = join(dir, "summary.md");
    writeSummary(file, "text");
    expect(readFileSync(file, "utf8")).toBe("text");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock that cannot be cleared is waited on, never retried at once", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-lock-"));
  try {
    const lock = join(dir, "lock");
    expect(clearStaleLock(lock)).toBe(true);
    // A directory past its age cannot be removed as a file.
    mkdirSync(lock);
    utimesSync(lock, new Date(0), new Date(0));
    expect(clearStaleLock(lock)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(
  skipsOnWindows(
    "file-system",
    "the scratch workspace links its packages as symlinks",
  ),
)("the package check command", () => {
  const copies = checkoutCopies();
  let copy: ScratchCopy;
  beforeAll(() => {
    copy = copies.copyOf("check");
  });
  afterAll(copies.remove);

  test(
    "an app-only change selects the app and passes",
    () => {
      const { ws, branch } = copy;
      branch("app-edit");
      const display = join(ws, "packages", "app", "src", "display.ts");
      writeFileSync(
        display,
        readFileSync(display, "utf8").replace("Dashboard", "Overview"),
      );
      commitAll(ws, "edit the app");
      const run = check(ws, "--base", "main");
      expectSpawnExit(run, 0, "check");
      expect(run.text).toContain("packages: selected @jig/app");
      expect(run.text).toContain("3 required task(s) complete and current");
    },
    SLOW,
  );

  test(
    "no change selects nothing and passes",
    () => {
      const { ws, branch } = copy;
      branch("nothing");
      const run = check(ws, "--base", "main");
      expectSpawnExit(run, 0, "check");
      expect(run.text).toContain("no package is affected");
    },
    SLOW,
  );

  test(
    "--all runs everything and passes",
    () => {
      const { ws, branch } = copy;
      branch("everything");
      const run = check(ws, "--base", "main", "--all");
      expectSpawnExit(run, 0, "check");
      expect(run.text).toContain("running everything (--all was given)");
      expect(run.text).toContain("21 required task(s) complete and current");
    },
    SLOW,
  );

  test(
    "a package script with no declared task exits 1 before anything runs",
    () => {
      const { ws, branch } = copy;
      branch("undeclared");
      const file = join(ws, "packages", "app", "package.json");
      const doc = JSON.parse(readFileSync(file, "utf8")) as {
        scripts: Record<string, string>;
      };
      doc.scripts.deploy = "echo deploy";
      writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
      commitAll(ws, "add an undeclared script");
      const run = check(ws, "--base", "main");
      expectSpawnExit(run, 1, "check");
      expect(run.text).toContain("[cache-script-undeclared]");
    },
    SLOW,
  );

  test("a missing pinned Turborepo could not be checked: exit 2", () => {
    const { ws, branch } = copy;
    branch("no-turbo");
    renameSync(
      join(ws, "node_modules", "turbo"),
      join(ws, "node_modules", "turbo-away"),
    );
    const run = check(ws, "--base", "main");
    renameSync(
      join(ws, "node_modules", "turbo-away"),
      join(ws, "node_modules", "turbo"),
    );
    expectSpawnExit(run, 2, "check");
    expect(run.text).toContain("could not check");
  });

  test("a directory with no Turborepo configuration could not be checked: exit 2, in process", async () => {
    expect(await checkPackages(join(copy.scratch, "nowhere"))).toBe(2);
  });

  test(
    "HEAD at the merge base runs everything under CI and nothing locally",
    () => {
      const { ws } = copy;
      git(ws, ["checkout", "-q", "main"]);
      const ci = checkIn(ws, "true", "--base", "main");
      expectSpawnExit(ci, 0, "CI");
      expect(ci.text).toContain("HEAD is the merge base");
      expect(ci.text).toContain("running everything");
      expect(ci.text).toContain("21 required task(s) complete and current");
      const local = checkIn(ws, "", "--base", "main");
      expectSpawnExit(local, 0, "local");
      expect(local.text).not.toContain("HEAD is the merge base");
      expect(local.text).toContain("no package is affected");
    },
    SLOW,
  );

  test(
    "a failing task exits 1 and does not report unrelated packages as missing",
    () => {
      const { ws, branch } = copy;
      branch("failing");
      const display = join(ws, "packages", "app", "src", "display.ts");
      writeFileSync(
        display,
        `${readFileSync(display, "utf8")}\nexport const bad: number = "text";\n`,
      );
      commitAll(ws, "a type error in the app");
      const run = check(ws, "--base", "main", "--all");
      expectSpawnExit(run, 1, "check");
      expect(run.text).toContain("[task-failed]");
      expect(run.text).toContain("@jig/app#typecheck");
      expect(run.text).not.toContain("@jig/hub#build left no evidence");
      expect(run.text).not.toContain("@jig/harness#build left no evidence");
    },
    SLOW,
  );

  test("the comparison status: 0 when compared, 2 under CI when not", () => {
    expect(comparisonStatus(undefined, { CI: "1" })).toBe(0);
    expect(comparisonStatus("why", {})).toBe(0);
    expect(comparisonStatus("why", { CI: "1" })).toBe(2);
    expect(comparisonStatus("why", { CI: "true" })).toBe(2);
    expect(comparisonStatus("why", { CI: "false" })).toBe(0);
  });

  test("a bad option is a usage error: exit 2", () => {
    expectSpawnExit(check(copy.ws, "--nope"), 2, "check");
  });
});
