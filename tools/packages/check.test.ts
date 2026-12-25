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
import {
  checkPackages,
  clearStaleLock,
  comparisonStatus,
  writeSummary,
} from "./check.ts";
import {
  commitAll,
  type ScratchCopy,
  scratchWorkspace,
} from "./scratch-workspace.ts";

const root = join(import.meta.dirname, "..", "..");
const SLOW = 240_000;
const HANDLER = "packages/dispatcher/src/handlers/route-work-order.ts";

let whole: ScratchCopy;
let light: ScratchCopy;

/**
 * Most of a run goes into reading the built programs for what they load. The
 * cases on this copy leave that out: what they assert is about the base or the
 * boundary map. The other cases, a full run and a failing one among them, read
 * the programs.
 */
function lightWorkspace(): ScratchCopy {
  const copy = scratchWorkspace(root, "jig-check-light-");
  const tools = join(copy.ws, "tools", "packages");
  const check = join(tools, "artifact-check.ts");
  renameSync(check, join(tools, "artifact-check-whole.ts"));
  writeFileSync(
    check,
    `export * from "./artifact-check-whole.ts";\nexport const artifactProblems = (): string[] => [];\n`,
  );
  commitAll(copy.ws, "read no built program");
  return copy;
}

/** Run the command with `CI` set as given ("" leaves it unset). */
function check(dir: string, ...args: string[]) {
  return checkIn(dir, "", ...args);
}

function checkIn(
  dir: string,
  ci: string,
  ...args: string[]
): ReturnType<typeof checkWith> {
  return checkWith(dir, ci, {}, ...args);
}

/** Run the command with `CI` and `extra` variables set as given. */
function checkWith(
  dir: string,
  ci: string,
  extra: Record<string, string>,
  ...args: string[]
) {
  const { CI: _inherited, ...rest } = process.env;
  const run = Bun.spawnSync(
    [process.execPath, join(dir, "tools", "packages", "check.ts"), ...args],
    {
      cwd: dir,
      env: { ...(ci === "" ? rest : { ...rest, CI: ci }), ...extra },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 200_000,
      killSignal: "SIGKILL",
    },
  );
  return { ...run, text: `${run.stdout.toString()}${run.stderr.toString()}` };
}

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
  beforeAll(() => {
    whole = scratchWorkspace(root, "jig-check-");
    light = lightWorkspace();
  });
  afterAll(() => {
    for (const copy of [whole, light])
      if (copy) rmSync(copy.scratch, { recursive: true, force: true });
  });

  test(
    "an app-only change selects the app and passes",
    () => {
      const { ws, branch } = whole;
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
      const { ws, branch } = whole;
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
      const { ws, branch } = whole;
      branch("everything");
      const run = check(ws, "--base", "main", "--all");
      expectSpawnExit(run, 0, "check");
      expect(run.text).toContain("running everything (--all was given)");
      expect(run.text).toContain("21 required task(s) complete and current");
    },
    SLOW,
  );

  test(
    "a handler moved with its mapping dropped exits 1",
    () => {
      const { ws, branch } = light;
      branch("moved");
      renameSync(
        join(ws, HANDLER),
        join(ws, "packages/dispatcher/src/handlers/route.ts"),
      );
      const map = join(ws, "packages", "boundaries.json");
      const doc = JSON.parse(readFileSync(map, "utf8")) as Record<
        string,
        unknown
      >;
      doc.obligations = [];
      writeFileSync(map, `${JSON.stringify(doc, null, 2)}\n`);
      commitAll(ws, "move the handler, drop the mapping");
      const run = check(ws, "--base", "main");
      expectSpawnExit(run, 1, "check");
      expect(run.text).toContain("[obligation-removed]");
    },
    SLOW,
  );

  test(
    "a package script with no declared task exits 1 before anything runs",
    () => {
      const { ws, branch } = whole;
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
    const { ws, branch } = whole;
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
    expect(await checkPackages(join(whole.scratch, "nowhere"))).toBe(2);
  });

  test(
    "no merge base: a note locally, exit 2 under CI",
    () => {
      const { ws, branch } = light;
      branch("no-base");
      const local = check(ws, "--base", "no-such-ref");
      expectSpawnExit(local, 0, "local");
      expect(local.text).toContain("not compared with a base");
      const ci = checkIn(ws, "true", "--base", "no-such-ref");
      expectSpawnExit(ci, 2, "CI");
      expect(ci.text).toContain("not compared with a base");
    },
    SLOW,
  );

  test(
    "the base is the pull request's, unless --base names another",
    () => {
      const { ws, branch } = light;
      branch("pr-base");
      const display = join(ws, "packages", "app", "src", "display.ts");
      writeFileSync(
        display,
        readFileSync(display, "utf8").replace("Dashboard", "Overview"),
      );
      commitAll(ws, "edit the app");
      // The pull request's base already holds the app edit, so against it no
      // package is affected; against `main` the app is. A local branch spelled
      // `origin/hub-1.0` sits on `main` and must not stand in for the
      // remote-tracking ref.
      git(ws, ["update-ref", "refs/remotes/origin/hub-1.0", "HEAD"]);
      git(ws, ["update-ref", "refs/heads/origin/hub-1.0", "main"]);
      const named = checkWith(ws, "", { DRIVE_PR_BASE_BRANCH: "hub-1.0" });
      expectSpawnExit(named, 0, "the named base");
      expect(named.text).not.toContain("not compared with a base");
      expect(named.text).toContain("packages: no package is affected");
      const againstMain = check(ws, "--base", "main");
      expectSpawnExit(againstMain, 0, "the default branch");
      expect(againstMain.text).toMatch(/^packages: selected @jig\/app$/m);
      const missing = checkWith(ws, "", { DRIVE_PR_BASE_BRANCH: "no-such" });
      expectSpawnExit(missing, 0, "a base that is not there");
      expect(missing.text).toContain("not compared with a base");
      expect(missing.text).toContain("origin/no-such");
      const explicit = checkWith(
        ws,
        "",
        { DRIVE_PR_BASE_BRANCH: "no-such" },
        "--base",
        "main",
      );
      expectSpawnExit(explicit, 0, "an explicit base");
      expect(explicit.text).not.toContain("not compared with a base");
    },
    SLOW,
  );

  test(
    "a base from before the boundary map passes under CI",
    () => {
      const { ws } = light;
      git(ws, ["checkout", "-q", "main"]);
      git(ws, ["checkout", "-q", "-B", "old"]);
      git(ws, ["rm", "-q", "packages/boundaries.json"]);
      commitAll(ws, "before the boundary map");
      git(ws, ["checkout", "-q", "-B", "new"]);
      git(ws, ["checkout", "-q", "main", "--", "packages/boundaries.json"]);
      commitAll(ws, "the boundary map arrives");
      const run = checkIn(ws, "1", "--base", "old");
      expectSpawnExit(run, 0, "CI");
      expect(run.text).toContain("predates packages/boundaries.json");
      expect(run.text).not.toContain("not compared");
    },
    SLOW,
  );

  test(
    "HEAD at the merge base runs everything under CI and nothing locally",
    () => {
      const { ws } = whole;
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
    "a base whose map cannot be read is not compared: exit 2 under CI, never taken for absent",
    () => {
      const { ws } = light;
      git(ws, ["checkout", "-q", "main"]);
      git(ws, ["checkout", "-q", "-B", "unreadable"]);
      const map = join(ws, "packages", "boundaries.json");
      writeFileSync(map, `${readFileSync(map, "utf8")}\n\n`);
      commitAll(ws, "a boundary map with its own blob");
      const blob = git(ws, [
        "rev-parse",
        "HEAD:packages/boundaries.json",
      ]).trim();
      git(ws, ["checkout", "-q", "-B", "reader"]);
      commitAll(ws, "reader");
      rmSync(join(ws, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
      const ci = checkIn(ws, "true", "--base", "unreadable");
      expectSpawnExit(ci, 2, "CI");
      expect(ci.text).toContain("not compared with a base");
      expect(ci.text).not.toContain("predates");
    },
    SLOW,
  );

  test(
    "a failing task exits 1 and does not report unrelated packages as missing",
    () => {
      const { ws, branch } = whole;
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
    expectSpawnExit(check(whole.ws, "--nope"), 2, "check");
  });
});
