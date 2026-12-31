/**
 * The configuration that judges a drive's pull request is the same one
 * wherever the shell of a pass stands, whatever lies there and however the
 * host names the overlay. One process per place reads every setting.
 */
import { beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import {
  gitCleanEnv,
  makeScratchRepo,
  REPO_ROOT,
  tmpRoot,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";

useDrivePrSuite();

const CONFIG = ".config/jig.yaml";
const strict = (name: string) => ({
  review: { reviewer_app: name, draft_skipping_reviewers: [name] },
  drive: { max_total_rounds: 4, change_areas_catalog: `${name}.yaml` },
  autonomy: {
    level: "attended",
    max_level: "wide",
    park_classes: ["security"],
  },
});
/** What a pull request, or a folder the agent walks into, would like. */
const lax = (name: string) => ({
  review: { reviewer_app: name, draft_skipping_reviewers: [name] },
  ci: { required_checks: [] },
  drive: { max_total_rounds: 90, change_areas_catalog: `${name}.yaml` },
  autonomy: { level: "wide", max_level: "wide", park_classes: ["escalated"] },
});

let env: Record<string, string>;
let worktree: string;
let base: string;
const places: Record<string, string> = {};

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=p", "-c", "user.email=p@e.invalid"];
  const run = Bun.spawnSync(["git", ...identity, ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = run.stdout.toString();
  const stderr = run.stderr.toString();
  expectSpawnExit(
    { exitCode: run.exitCode, stdout, stderr },
    0,
    args.join(" "),
  );
  return stdout.trim();
}

function configure(dir: string, values: object): void {
  mkdirSync(join(dir, ".config"), { recursive: true });
  writeFileSync(join(dir, CONFIG), JSON.stringify(values));
}

function commit(dir: string, values: object): string {
  configure(dir, values);
  git(dir, "add", CONFIG);
  git(dir, "commit", "-qm", "policy", "--no-gpg-sign");
  return git(dir, "rev-parse", "HEAD");
}

/** A forge whose answer depends on the folder it is asked from. */
const FORGE = `#!/bin/sh
case "$PWD" in *judged-away*|*/own*) checks='[]' ;; *) checks='["gates"]' ;; esac
case "$*" in
  *rules/branches*) echo '[[]]' ;;
  *branches/main*) printf '{"name":"main","protection":{"enabled":true,"required_status_checks":{"contexts":%s}}}\\n' "$checks" ;;
  *"pr list"*) echo '[]' ;;
  *baseRefName*) echo main ;;
  *) echo "unexpected gh call: $*" >&2; exit 2 ;;
esac
`;

beforeAll(() => {
  env = { ...gitCleanEnv(), JIG_OVERLAY: "", JIG_USER_LAYER: "off" };
  const bin = join(tmpRoot, "judged-bin");
  mkdirSync(bin, { recursive: true });
  writeFakeProgram(join(bin, "gh"), FORGE);
  worktree = makeScratchRepo("judged").dir;
  base = commit(worktree, strict("base"));
  // Everything the agent may walk into, with a decoy for `../host.yaml`.
  const away = join(tmpRoot, "judged-away");
  mkdirSync(away);
  const clone = join(away, "clone");
  git(tmpRoot, "clone", "-q", "--no-hardlinks", worktree, clone);
  commit(clone, lax("clone"));
  configure(clone, lax("edited"));
  // A level up to the base's ceiling is the pull request's to choose.
  commit(worktree, { ...lax("head"), autonomy: strict("head").autonomy });
  const other = join(away, "other");
  const nested = join(worktree, "own");
  for (const dir of [other, nested]) {
    mkdirSync(dir);
    git(dir, "init", "-q");
    commit(dir, lax("other"));
  }
  const loose = join(away, "loose");
  configure(loose, lax("loose"));
  const empty = join(away, "empty");
  const below = join(worktree, "docs");
  for (const dir of [empty, below]) mkdirSync(dir);
  // The host's own Jig home beside the checkout, and a decoy beside each place.
  for (const [dir, hours] of [
    [tmpRoot, 3],
    [away, 30],
  ] as const) {
    mkdirSync(join(dir, "jig-home"));
    writeFileSync(
      join(dir, "jig-home", "jig.yaml"),
      JSON.stringify({ drive: { max_wall_clock_hours: hours } }),
    );
  }
  writeFileSync(join(away, "host.yaml"), JSON.stringify(lax("decoy")));
  writeFileSync(join(tmpRoot, "host.yaml"), JSON.stringify(strict("host")));
  env.PATH = `${bin}${delimiter}${env.PATH ?? ""}`;
  Object.assign(places, {
    "the checkout": worktree,
    "a folder below it": below,
    "a repository of its own below it": nested,
    "another repository": other,
    "another clone, its configuration edited": clone,
    "a folder with a configuration in no repository": loose,
    "an empty folder": empty,
  });
});

const READ = `
const at = (path) => import(${JSON.stringify(`${REPO_ROOT}/plugin/shared/`)} + path);
const [o, a, c, i, d, r] = await Promise.all(["drive/overlay.ts", "autonomy.ts",
  "consumer.ts", "drive/ci-policy.ts", "drive/draft-skippers-config.ts",
  "ci-repair-policy.ts"].map(at));
const settings = {
  reviewer: () => o.reviewerApp(),
  hours: () => o.driveOverlayValue("drive", "max_wall_clock_hours") ?? 0,
  rounds: () => o.driveOverlayValue("drive", "max_total_rounds"),
  catalog: () => o.changeAreasCatalogPath(),
  checks: async () => (await i.ciPolicy("999")).requiredChecks,
  level: () => a.currentAutonomy().level,
  drafts: () => d.draftSkippingReviewers(),
  repair: () => r.ciRepairPolicySource().values?.review.reviewer_app,
  source: () => c.configSource("review.reviewer_app"),
};
const all = [];
for (const [root, overlay, home] of JSON.parse(process.argv.at(-1))) {
  process.env.JIG_CONSUMER_ROOT = root;
  process.env.JIG_OVERLAY = overlay;
  process.env.JIG_HOME = home;
  process.env.JIG_USER_LAYER = home === "" ? "off" : "";
  const read = {};
  for (const [name, get] of Object.entries(settings))
    try { read[name] = await get(); } catch (error) { read[name] = "refused: " + error.message; }
  all.push(read);
}
console.log(JSON.stringify(all));`;

type Way = [root: string, overlay: string, home: string];

/** Every setting as a shell in `cwd` reads it, for each root, overlay and home. */
async function readAt(
  cwd: string,
  ways: Way[],
  drive: Record<string, string>,
): Promise<Record<string, unknown>[]> {
  const run = Bun.spawn(
    [process.execPath, "-e", READ, "--", JSON.stringify(ways)],
    {
      cwd,
      env: { ...env, DRIVE_PR_WORKTREE: worktree, ...drive },
      timeout: 60_000,
      killSignal: "SIGKILL",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    run.stdout.text(),
    run.stderr.text(),
    run.exited,
  ]);
  expectSpawnExit({ exitCode, stdout, stderr }, 0);
  return JSON.parse(stdout);
}

const pass = () => ({
  DRIVE_PR_TARGET: "999",
  DRIVE_PR_POLICY_BASE: base,
  DRIVE_PR_POLICY_INTEGRATION_BRANCH: "main",
});

test("a pass is judged as in its checkout, wherever its shell stands and however the overlay is named", async () => {
  const own = join(worktree, CONFIG);
  const host = join(tmpRoot, "host.yaml");
  const ways = ["", worktree].flatMap((root) =>
    ["", CONFIG, `./docs/../${CONFIG}`, own, host, "../host.yaml"].map(
      (overlay): Way => [root, overlay, ""],
    ),
  );
  ways.push(["", "", "../jig-home"], [worktree, CONFIG, "../jig-home"]);
  const expected = ways.map(([, overlay, home]) => {
    const name = overlay.endsWith("host.yaml") ? "host" : "base";
    return {
      reviewer: name,
      hours: home === "" ? 0 : 3,
      rounds: 4,
      catalog: join(worktree, `${name}.yaml`),
      checks: ["gates"],
      level: "attended",
      // These two are the base's own, whatever file the host names.
      drafts: ["base"],
      repair: "base",
      source: name === "host" ? host : own,
    };
  });
  const read = await Promise.all(
    Object.entries(places).map(async ([place, dir]) => [
      place,
      await readAt(dir, ways, pass()),
    ]),
  );
  expect(read).toEqual(Object.keys(places).map((place) => [place, expected]));
});

test("a pass records no decision above the level of its checkout from another folder", async () => {
  const script = "packages/harness/src/skills/drive-pr/drive-state.ts";
  const decision = {
    class: "decide-provisional",
    what: "kept one parser module",
    record: "https://example.invalid/pull/999#issuecomment-1",
    reverse: "comment on the pull request",
    key: "parser-split",
  };
  for (const place of ["the checkout", "another repository"]) {
    const run = Bun.spawnSync(
      scriptArgv(join(REPO_ROOT, script), "record-decision", "999"),
      {
        cwd: places[place] ?? "",
        env: { ...env, DRIVE_PR_WORKTREE: worktree, ...pass() },
        stdin: Buffer.from(JSON.stringify(decision)),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect([place, run.exitCode, run.stderr.toString()]).toEqual([
      place,
      3,
      expect.stringContaining("only at the wide autonomy level"),
    ]);
  }
});

test("a session outside a drive reads the folder it stands in", async () => {
  const other = places["another repository"] ?? "";
  const read = await readAt(
    other,
    [
      ["", "", "../jig-home"],
      ["", CONFIG, ""],
      ["", "../host.yaml", ""],
    ],
    {},
  );
  expect(read).toEqual(
    ["other", "other", "decoy"].map((name, index) =>
      expect.objectContaining({
        reviewer: name,
        hours: index === 0 ? 30 : 0,
        rounds: 90,
        catalog: join(other, `${name}.yaml`),
        checks: [],
      }),
    ),
  );
});
