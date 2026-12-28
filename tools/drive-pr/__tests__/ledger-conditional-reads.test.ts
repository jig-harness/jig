/**
 * The drive ledger's comment listings are guarding reads that revalidate
 * each page (`lib/state/ledger-forge.ts`, `lib/paged-read.ts`): a ledger
 * write on a pull request nobody commented on since the last reading costs
 * `304`s for its listings, and the readers that guard a write, a takeover, a
 * stop or a re-arm list the conversation only that way.
 *
 * The write runs in a child, against the fake forge with the conditional
 * cache switched on in that child's environment (`JIG_GH_CACHE_DIR`), in a
 * repository whose remote names it, so its cache scope can be resolved.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { ledgerFromState } from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import { freshState } from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import {
  SCRIPTS,
  driverEnv,
  fakeForge,
  forgeComment,
  runScript,
} from "../../../plugin/shared/__tests__/ledger-forge-fixtures.ts";
import { ledgerBody } from "./ledger-body.ts";

const ledger = ledgerFromState(
  { ...freshState(999), rounds: 2, phase: "pass" },
  {
    generation: 3,
    driver: {
      actor: "wt-aaaaaaaaaaaaaaaa",
      clone: "clone-a",
      heartbeat: "2026-10-01T11:00:00.000Z",
      state: "running",
    },
    narrative: [],
    claims: [],
  },
);

/** The fake forge's page answers and comment updates, in order. */
function answers(dir: string): string[] {
  return readFileSync(join(dir, "answers.log"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.replace(/ repos\/.*\?per_page=100/, " page"))
    .map((line) => line.replace(/^PATCH .*/, "PATCH"));
}

describe("the ledger's guarding listings", () => {
  it("a ledger write on an unchanged conversation sends its listings conditionally and pays only for the PATCH and the page it changed", async () => {
    const forge = fakeForge(
      [
        forgeComment(30, "a person's comment"),
        forgeComment(40, ledgerBody(ledger), "maintainer"),
        forgeComment(50, "a reviewer's comment", "reviewer-bot", "NONE"),
      ],
      { login: "drive-bot" },
    );
    expectSpawnExit(
      Bun.spawnSync(
        [
          "git",
          "remote",
          "add",
          "origin",
          "https://github.com/example-org/example-repo.git",
        ],
        { cwd: forge.repo, env: forge.env, stdout: "pipe", stderr: "pipe" },
      ),
      0,
    );
    const env = {
      DRIVE_PR_LEDGER_DRIVER: driverEnv("clone-b"),
      JIG_GH_CACHE_DIR: mkdtempSync(join(forge.dir, "..", "gh-cache-")),
    };
    // The first write reads every page whole and keeps its ETags.
    expectSpawnExit(
      await runScript(forge, "drive-state.ts", ["handoff", "999"], env),
      0,
    );
    expect(answers(forge.dir).filter((a) => a === "PATCH")).toHaveLength(1);
    const before = answers(forge.dir).length;

    const r = await runScript(forge, "drive-state.ts", ["handoff", "999"], env);
    expectSpawnExit(r, 0);
    expect(answers(forge.dir).slice(before)).toEqual([
      // The read the write builds from: the page, then the page after it.
      "304 page",
      "304 page&page=2",
      // The read just before the PATCH.
      "304 page",
      "304 page&page=2",
      "PATCH",
      // The read-back: the page the PATCH changed. Its tail is already
      // known, and a live last page needs no probe.
      "200 page",
    ]);
    const listings = forge
      .calls()
      .filter((c) => /issues\/999\/comments/.test(c) && !c.includes("POST"));
    expect(listings.some((c) => c.includes("--paginate"))).toBe(false);
  });
});

/** Every TypeScript source under `dir`, tests left out. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts"))
    .map((e) => join(e.parentPath, e.name))
    .filter((p) => !p.includes("__tests__"));
}

const text = (path: string) => readFileSync(join(SCRIPTS, path), "utf8");

describe("every drive reader of the conversation lists it conditionally", () => {
  it("no direct drive-script comment listing uses an unconditional whole read", () => {
    const comments =
      "`repos\\/[^`]*\\/issues\\/\\$\\{[^}]+\\}\\/comments[^`]*`";
    const whole = [
      new RegExp(`"--slurp",\\s*${comments}`),
      new RegExp(`slurpPages\\(\\s*${comments},\\s*"fresh"`),
      new RegExp(`readArrayPages\\(\\s*${comments},\\s*"fresh"`),
    ];
    const offenders = sources(SCRIPTS)
      .filter((p) => whole.some((re) => re.test(readFileSync(p, "utf8"))))
      .map((p) => relative(SCRIPTS, p));
    expect(offenders).toEqual([]);
  });

  it("the ledger listing, the re-arm read and the summary-findings marker check are guarding reads", () => {
    const guarding =
      /ghObservedSlurp\(\s*`repos\/\$\{repo\}\/issues\/\$\{pr\}\/comments\?per_page=100`,\s*\{[^}]*guarding: true/;
    expect(guarding.test(text("lib/state/ledger-forge.ts"))).toBe(true);
    expect(guarding.test(text("lib/driver/park-answers.ts"))).toBe(true);
    expect(
      text("summary-findings.ts").includes(
        'checkFingerprintsArg === undefined ? "observed" : "guarding"',
      ),
    ).toBe(true);
  });

  it.each([
    ["the round-boundary takeover check", "lib/driver/takeover-check.ts"],
    ["the stop path", "lib/ledger-stop.ts"],
    ["the stop ownership check", "lib/state/stop-ownership.ts"],
    ["the doctor's CI-hold reading", "lib/ci-hold-doctor.ts"],
    ["fleet health's ledger reads", "lib/fleet-health-rearms.ts"],
  ])("%s calls the ledger reader rather than only importing it", (_, path) => {
    const source = text(path);
    const imports =
      /import \{[^}]*\b(?:read(Complete)?LedgerSnapshot|heldLedgerSnapshot)\b[^}]*\} from "[./]*(state\/)?ledger-forge\.ts"/;
    expect(imports.test(source)).toBe(true);
    expect(
      /await (?:read(Complete)?LedgerSnapshot|heldLedgerSnapshot|readSnapshot)\(/.test(
        source,
      ),
    ).toBe(true);
    // Fleet health pages the listing itself so each page is charged against
    // the run's REST floor, then hands the pages to the held-snapshot reader.
    if (path !== "lib/fleet-health-rearms.ts")
      expect(/issues\/\$\{[^}]+\}\/comments/.test(source)).toBe(false);
  });

  it("the re-arm decision reads the conversation through prCommentsRead", () => {
    const rearm = text("lib/driver/rearm.ts");
    const answers = text("lib/driver/park-answers.ts");
    expect(
      /import \{ parkAnswers \} from "\.\/park-answers\.ts"/.test(rearm),
    ).toBe(true);
    expect(
      /await prCommentsRead\(String\(pr\), repo, trust\)/.test(answers),
    ).toBe(true);
    expect(/await parkAnswers\(/.test(rearm)).toBe(true);
  });
});
