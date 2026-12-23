// A drive that opted in to the targeted local checks (JIG_TARGETED_CHECKS=1)
// takes the targeted form of the gate command under `gates.dispatch_fast`,
// says so, and otherwise changes nothing: no setting, CI, an explicit mode, or
// a dispatcher's own launch leaves the run as it was.
import { afterAll, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { CARRIED_PASS_KEYS } from "../lib/test-helpers/pass-env-keys.ts";
import { withoutLeakyGitEnv } from "../plugin/shared/guarded-git-spawn.ts";
import { CATALOG } from "./change-areas.ts";
import {
  dispatchFastEnabled,
  dispatchTestEnv,
  targetedReason,
} from "./dispatch-gates.ts";
import { gateRun, targetedSummary } from "./gates.ts";

const HOME = process.env.JIG_HOME;
const OPT_IN = { JIG_TARGETED_CHECKS: "1", JIG_HOME: HOME };
const BARE = { JIG_HOME: HOME };
const LAUNCH = "20261219T000000Z-abcdef12";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function put(root: string, file: string, text = "export {};\n") {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
}

function git(root: string, ...args: string[]) {
  expectSpawnExit(
    Bun.spawnSync(
      ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      { cwd: root, env: withoutLeakyGitEnv(process.env) },
    ),
    0,
    args.join(" "),
  );
}

/**
 * A repository with the change-area catalog and `config`, whose one change
 * against origin/main is `lib/thing.ts`; `website/site.test.ts` reaches it
 * and, with no website dependencies installed, is a test left to CI.
 */
function repository(config: string, website = true): string {
  const root = mkdtempSync(join(tmpdir(), "targeted-gates-"));
  roots.push(root);
  put(root, ".config/jig.yaml", config);
  copyFileSync(join(import.meta.dir, "..", CATALOG), join(root, CATALOG));
  put(root, "lib/thing.ts", "export const thing = 1;\n");
  put(root, "lib/thing.test.ts", 'import { thing } from "./thing.ts";\n');
  if (website)
    put(
      root,
      "website/site.test.ts",
      'import { thing } from "../lib/thing.ts";\n',
    );
  git(root, "init", "-q");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  put(root, "lib/thing.ts", "export const thing = 2;\n");
  return root;
}

const names = (run: { stages: { name: string }[] }) =>
  run.stages.map((stage) => stage.name);

describe("the session condition", () => {
  test("is the setting, a CI value other than 1 or true, and a launch record or the drive's exact opt-in", () => {
    const on = (env: Record<string, string | undefined>, setting = true) =>
      dispatchFastEnabled(setting, env);
    expect(on({ JIG_TARGETED_CHECKS: "1" })).toBe(true);
    expect(on({ JIG_LAUNCH: LAUNCH })).toBe(true);
    expect(on({ JIG_DISPATCHED_FROM: LAUNCH })).toBe(true);
    for (const value of ["0", "", "true", " 1", "yes"])
      expect(on({ JIG_TARGETED_CHECKS: value })).toBe(false);
    expect(on({})).toBe(false);
    expect(on({ JIG_LAUNCH: "drive-pr 5 driver 1" })).toBe(false);
    for (const setting of [false, undefined, "true", 1])
      expect(
        dispatchFastEnabled(setting, {
          JIG_TARGETED_CHECKS: "1",
          JIG_LAUNCH: LAUNCH,
        }),
      ).toBe(false);
    for (const CI of ["1", "true"])
      expect(on({ JIG_TARGETED_CHECKS: "1", CI })).toBe(false);
    for (const CI of ["false", "0", ""])
      expect(on({ JIG_TARGETED_CHECKS: "1", CI })).toBe(true);
    expect(on({ JIG_TARGETED_CHECKS: "1", GITHUB_ACTIONS: "true" })).toBe(true);
    expect(on({ JIG_LAUNCH: LAUNCH, GITHUB_ACTIONS: "true" })).toBe(true);
  });

  test("names the dispatcher's launch as the reason when a session has both", () => {
    expect(targetedReason({ JIG_TARGETED_CHECKS: "1" })).toBe("opted-in");
    expect(targetedReason({ JIG_LAUNCH: LAUNCH })).toBe("dispatched");
    expect(
      targetedReason({ JIG_LAUNCH: LAUNCH, JIG_TARGETED_CHECKS: "1" }),
    ).toBe("dispatched");
    expect(targetedReason({ JIG_DISPATCHED_FROM: LAUNCH })).toBe("dispatched");
  });

  test("is not carried into the targeted tests' own environment, with the line's other variables", () => {
    const env = dispatchTestEnv({
      JIG_TARGETED_CHECKS: "1",
      JIG_LAUNCH: LAUNCH,
      JIG_DISPATCHED_FROM: LAUNCH,
      DRIVE_PR_TARGET: "5",
      PATH: "/bin",
    });
    expect(Object.keys(env).sort()).toEqual(["LOCK_RUN_COST", "PATH"]);
  });

  test("removes pass variables while preserving command routing", () => {
    const shims = join(tmpdir(), "jig-pass-guard-probe");
    const path = [shims, "/bin"].join(delimiter);
    const env = dispatchTestEnv({
      ...Object.fromEntries(CARRIED_PASS_KEYS.map((name) => [name, "1"])),
      JIG_DRIVE_PASS_SHIM_DIR: shims,
      PATH: path,
    });
    expect(env).toEqual({ LOCK_RUN_COST: "1", PATH: path });
  });
});

describe("an opted-in drive's gate run", () => {
  test("takes the targeted form under gates.dispatch_fast, names the opt-in and counts what it leaves to CI", () => {
    const root = repository("gates:\n  dispatch_fast: true\n");
    const run = gateRun(false, undefined, root, OPT_IN);
    expect(run.dispatch).toBe(true);
    expect(run.optedIn).toBe(true);
    expect(run.notes).toEqual([
      "targeted gates: this drive opted in to the targeted local checks (--targeted-checks); CI keeps its existing required checks and selection policy",
      "targeted gates: 1 test files left to CI",
    ]);
    expect(names(run)).toContain("bun run audit");
    expect(names(run)).toContain("bun run quality --changed-only");
    expect(targetedSummary(run)).toBe("targeted gates passed");
    // The same stages as a dispatched session's.
    const dispatched = gateRun(false, undefined, root, {
      JIG_LAUNCH: LAUNCH,
      JIG_HOME: HOME,
    });
    expect(names(run)).toEqual(names(dispatched));
  });

  test("prints the count even when it leaves nothing to CI", () => {
    const root = repository("gates:\n  dispatch_fast: true\n", false);
    const run = gateRun(false, undefined, root, OPT_IN);
    expect(run.notes).toContain("targeted gates: 0 test files left to CI");
  });

  test("leaves a dispatched session's output as it was, and names the dispatch when both are present", () => {
    const root = repository("gates:\n  dispatch_fast: true\n");
    const dispatched = gateRun(false, undefined, root, {
      JIG_LAUNCH: LAUNCH,
      JIG_HOME: HOME,
    });
    expect(dispatched.notes).toEqual([
      "dispatch gates: 1 test files left to CI",
    ]);
    expect(dispatched.optedIn).toBeUndefined();
    expect(targetedSummary(dispatched)).toBe("dispatch gates passed");
    const both = gateRun(false, undefined, root, {
      JIG_LAUNCH: LAUNCH,
      JIG_TARGETED_CHECKS: "1",
      JIG_HOME: HOME,
    });
    expect(both.notes).toEqual(dispatched.notes);
    expect(both.optedIn).toBeUndefined();
  });

  test("says what could not be selected under its own name", () => {
    const root = repository("gates:\n  dispatch_fast: true\n");
    git(root, "update-ref", "-d", "refs/remotes/origin/main");
    const run = gateRun(false, undefined, root, OPT_IN);
    expect(run.dispatch).toBe(true);
    expect(names(run).at(-1)).toBe("targeted test selection");
    expect(run.notes).toEqual([
      "targeted gates: this drive opted in to the targeted local checks (--targeted-checks); CI keeps its existing required checks and selection policy",
      "targeted gates: omitted-test count unavailable (test selection failed)",
    ]);
  });

  test("is the manual selection, exactly, when the setting is false or unset", () => {
    for (const config of [
      "gates:\n  dispatch_fast: false\n",
      "gates:\n  command: bun run gates\n",
    ]) {
      const root = repository(config);
      const plain = gateRun(false, undefined, root, BARE);
      const opted = gateRun(false, undefined, root, OPT_IN);
      expect(opted.dispatch).toBe(false);
      expect(opted.optedIn).toBeUndefined();
      expect(opted.scoped).toBe(plain.scoped);
      expect(opted.manualFull).toBe(plain.manualFull);
      expect(names(opted)).toEqual(names(plain));
      expect(opted.notes).toEqual(plain.notes);
      expect(opted.notes[0]).toBe(
        "manual gates: areas formal-proofs, shared-lib",
      );
      expect(opted.notes[1]).toContain("./lib/");
      expect(opted.notes.join("\n")).not.toContain("manual gates: full run");
    }
  });

  test("is the full run under CI, as without the opt-in", () => {
    const root = repository("gates:\n  dispatch_fast: true\n");
    const explicit = gateRun(false, undefined, root, BARE, true);
    for (const CI of ["true", "1"]) {
      const opted = gateRun(false, undefined, root, { ...OPT_IN, CI });
      expect(opted.dispatch).toBe(false);
      expect(names(opted)).toEqual(names(explicit));
      expect(opted.notes).toEqual(
        gateRun(false, undefined, root, { ...BARE, CI }).notes,
      );
    }
  });

  test("is the targeted form under GITHUB_ACTIONS when CI is unset, for an opt-in or a dispatch", () => {
    const root = repository("gates:\n  dispatch_fast: true\n");
    const opted = gateRun(false, undefined, root, {
      ...OPT_IN,
      GITHUB_ACTIONS: "true",
    });
    expect(opted.dispatch).toBe(true);
    expect(opted.optedIn).toBe(true);
    expect(opted.notes).toEqual(gateRun(false, undefined, root, OPT_IN).notes);
    const dispatched = gateRun(false, undefined, root, {
      JIG_LAUNCH: LAUNCH,
      JIG_HOME: HOME,
      GITHUB_ACTIONS: "true",
    });
    expect(dispatched.dispatch).toBe(true);
    expect(dispatched.optedIn).toBeUndefined();
    expect(dispatched.notes).toEqual(
      gateRun(false, undefined, root, {
        JIG_LAUNCH: LAUNCH,
        JIG_HOME: HOME,
      }).notes,
    );
  });

  test("is the full run under GITHUB_ACTIONS alone, without an opt-in or a dispatch", () => {
    const root = repository("gates:\n  dispatch_fast: true\n");
    const explicit = gateRun(false, undefined, root, BARE, true);
    // The change has a narrower manual selection the run could have taken.
    expect(gateRun(false, undefined, root, BARE).scoped).toBe(true);
    const actions = gateRun(false, undefined, root, {
      ...BARE,
      GITHUB_ACTIONS: "true",
    });
    expect(actions.dispatch).toBe(false);
    expect(actions.scoped).toBeUndefined();
    expect(names(actions)).toEqual(names(explicit));
    expect(actions.notes).toEqual(explicit.notes);
  });

  test("yields to an explicit full run, a part and the fast checks", () => {
    const root = repository("gates:\n  dispatch_fast: true\n");
    expect(gateRun(false, undefined, root, OPT_IN, true).dispatch).toBe(false);
    expect(gateRun(false, "checks", root, OPT_IN).dispatch).toBe(false);
    expect(gateRun(true, undefined, root, OPT_IN).dispatch).toBe(false);
  });
});
