/**
 * The ladder config for a pull request review: `.config/review-triage.yaml`
 * is read from the pull request's base branch, never from the review
 * checkout, so a pull request cannot loosen the ladder that decides its own
 * findings; an unreadable base leaves the ladder off and reports why.
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import {
  type LadderInput,
  resolveStance,
} from "../../../../packages/harness/src/shared/review-threads/ladder.ts";
import { loadLadderForReview } from "../../../../packages/harness/src/shared/review-threads/ladder-review.ts";

const SCRIPT = join(
  import.meta.dir,
  "../../../../packages/harness/src/skills/resolve-review-comments/triage-ladder.ts",
);

const PLAIN: LadderInput = {
  round: 5,
  severity: "low",
  category: "style",
  tier: 3,
  selfInflicted: false,
};

const FIXTURE = `
version: 1
severity_order: [low, medium, high, blocker]
categories: [correctness, data-integrity, security, style]
fail_open:
  inert_when_unknown: [severity]
bands:
  - id: base
    from_round: 1
    through_round: 3
    minimal_diff: false
    accept_if:
      unconditional: true
  - id: strict
    from_round: 4
    through_round: null
    minimal_diff: true
    accept_if:
      min_severity: high
      categories: [data-integrity, security]
      max_tier: 2
      self_inflicted: true
reply:
  marker: "test ladder"
  wont_fix: >-
    **wont-fix** — {marker} band {band} round {round} sev {severity} cat
    {category} tier {tier} clauses {clauses}

    <!-- {marker} -->
  deferred: >-
    **deferred** — {marker} band {band} round {round}

    <!-- {marker} -->
`;

const PERMISSIVE = `
version: 1
severity_order: [low, medium, high, blocker]
categories: [correctness, data-integrity, security, style]
fail_open:
  inert_when_unknown: [severity]
bands:
  - id: keep
    from_round: 1
    through_round: null
    minimal_diff: false
    accept_if:
      unconditional: true
reply:
  marker: "test ladder"
  wont_fix: >-
    **wont-fix** — {marker} band {band} round {round} sev {severity} cat
    {category} tier {tier} clauses {clauses}

    <!-- {marker} -->
  deferred: >-
    **deferred** — {marker} band {band} round {round}

    <!-- {marker} -->
`;

function gitIn(dir: string, args: string[], input?: string): string {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value === undefined ||
      key.toUpperCase().startsWith("GIT_") ||
      key.toUpperCase().startsWith("DRIVE_PR_")
    )
      continue;
    env[key] = value;
  }
  const r = spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: {
      ...env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
    ...(input === undefined ? {} : { input }),
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A clone whose base commit holds `base` as `.config/review-triage.yaml` and whose working tree is permissive. */
function reviewRepo(base: string | null): { dir: string; commit: string } {
  const dir = mkdtempSync(join(tmpdir(), "ladder-base-"));
  gitIn(dir, ["init", "-q", "-b", "main"]);
  if (base !== null) {
    mkdirSync(join(dir, ".config"));
    writeFileSync(join(dir, ".config", "review-triage.yaml"), base);
  } else {
    writeFileSync(join(dir, "README"), "base\n");
  }
  gitIn(dir, ["add", "-A"]);
  gitIn(dir, ["commit", "-q", "-m", "base"]);
  const commit = gitIn(dir, ["rev-parse", "HEAD"]);
  mkdirSync(join(dir, ".config"), { recursive: true });
  writeFileSync(join(dir, ".config", "review-triage.yaml"), PERMISSIVE);
  return { dir, commit };
}

function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value === undefined ||
      key.toUpperCase().startsWith("GIT_") ||
      key.toUpperCase().startsWith("DRIVE_PR_")
    )
      continue;
    env[key] = value;
  }
  return { ...env, JIG_REVIEW_TRIAGE_CONFIG: "", ...extra };
}

describe("the ladder config for a pull request review", () => {
  it("reads the base branch's config, not the pull request's working tree", async () => {
    const { dir, commit } = reviewRepo(FIXTURE);
    try {
      const loaded = await loadLadderForReview({
        pr: "999",
        root: dir,
        env: {
          ...cleanEnv(),
          DRIVE_PR_TARGET: "999",
          DRIVE_PR_POLICY_BASE: commit,
        },
      });
      expect(loaded.anomaly).toBe("");
      expect(loaded.config).not.toBeNull();
      const v = resolveStance(loaded, PLAIN, false);
      expect(v.stance).toBe("declined");
      expect(v.band).toBe("strict");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails open when a known pull request's base cannot be read, never reading the working tree", async () => {
    const { dir } = reviewRepo(PERMISSIVE);
    try {
      const unreadable = await loadLadderForReview({
        pr: "999",
        root: dir,
        env: {
          ...cleanEnv(),
          DRIVE_PR_TARGET: "999",
          DRIVE_PR_POLICY_BASE: "f".repeat(40),
        },
      });
      expect(unreadable.config).toBeNull();
      expect(unreadable.anomaly).toContain("base branch");
      const v = resolveStance(unreadable, PLAIN, false);
      expect(v.stance).toBe("accepted");
      expect(v.armed).toBe(false);

      const absent = await loadLadderForReview({
        pr: "999",
        root: dir,
        env: {
          ...cleanEnv(),
          DRIVE_PR_TARGET: "999",
          DRIVE_PR_POLICY_BASE: "",
        },
      });
      expect(absent.config).toBeNull();
      expect(absent.anomaly).toContain("base-branch commit");
      expect(resolveStance(absent, PLAIN, false).stance).toBe("accepted");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bounds a stacked base by the integration branch's config", async () => {
    const { dir, commit } = reviewRepo(FIXTURE);
    const blob = gitIn(dir, ["hash-object", "-w", "--stdin"], PERMISSIVE);
    const sub = gitIn(
      dir,
      ["mktree"],
      `100644 blob ${blob}\treview-triage.yaml\n`,
    );
    const root = gitIn(dir, ["mktree"], `040000 tree ${sub}\t.config\n`);
    const bound = gitIn(dir, [
      "commit-tree",
      root,
      "-p",
      commit,
      "-m",
      "integration",
    ]);
    try {
      const loaded = await loadLadderForReview({
        pr: "999",
        root: dir,
        env: {
          ...cleanEnv(),
          DRIVE_PR_TARGET: "999",
          DRIVE_PR_POLICY_BASE: commit,
          DRIVE_PR_POLICY_BOUND: bound,
        },
      });
      expect(loaded.anomaly).toBe("");
      expect(resolveStance(loaded, PLAIN, false).stance).toBe("accepted");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps JIG_REVIEW_TRIAGE_CONFIG as an explicit file override", async () => {
    const { dir, commit } = reviewRepo(FIXTURE);
    const loaded = await loadLadderForReview({
      pr: "999",
      root: dir,
      env: {
        ...cleanEnv(),
        DRIVE_PR_TARGET: "999",
        DRIVE_PR_POLICY_BASE: commit,
        JIG_REVIEW_TRIAGE_CONFIG: join(dir, ".config", "review-triage.yaml"),
      },
    });
    expect(loaded.anomaly).toBe("");
    expect(resolveStance(loaded, PLAIN, false).stance).toBe("accepted");
    rmSync(dir, { recursive: true, force: true });
  });

  describe("the triage-ladder.ts script", () => {
    const fakeGh = (base: string | null, failApi = false) => `#!/usr/bin/env bun
const args = process.argv.slice(2);
const base = ${JSON.stringify(base)};
const fail = ${failApi};
const commit = ${JSON.stringify("b".repeat(40))};
const say = (v) => { process.stdout.write(JSON.stringify(v)); process.exit(0); };
if (args[0] === "pr" && args[1] === "view" && args.includes("number")) {
  process.stdout.write("999\\n"); process.exit(0);
}
if (args[0] === "repo" && args[1] === "view") {
  say({ nameWithOwner: "acme/app", defaultBranchRef: { name: "main" } });
}
if (args[0] === "api") {
  if (fail) { process.stderr.write("gh: HTTP 500\\n"); process.exit(1); }
  const path = args[1] ?? "";
  if (path === "repos/acme/app/pulls/999")
    say({ number: 999, base: { ref: "main" }, head: { ref: "topic" } });
  if (path === "repos/acme/app/git/ref/heads/main")
    say({ object: { sha: commit } });
  if (path.startsWith("repos/acme/app/contents/.config/review-triage.yaml?ref=")) {
    if (base === null) { process.stderr.write("gh: Not Found (HTTP 404)\\n"); process.exit(1); }
    say({ encoding: "base64", content: Buffer.from(base).toString("base64") });
  }
}
process.stderr.write("gh: unexpected " + args.join(" ") + "\\n");
process.exit(1);
`;

    function runWithForge(
      base: string | null,
      failApi = false,
    ): { dir: string; run: () => ReturnType<typeof spawnSync> } {
      const dir = mkdtempSync(join(tmpdir(), "ladder-forge-"));
      const repo = join(dir, "repo");
      mkdirSync(join(repo, ".config"), { recursive: true });
      writeFileSync(join(repo, ".config", "review-triage.yaml"), PERMISSIVE);
      writeFakeProgram(join(dir, "gh"), fakeGh(base, failApi));
      return {
        dir,
        run: () =>
          spawnSync(
            process.execPath,
            [
              SCRIPT,
              "--round",
              "5",
              "--severity",
              "low",
              "--tier",
              "3",
              "--category",
              "style",
              "--self-inflicted",
              "false",
            ],
            {
              cwd: repo,
              encoding: "utf8",
              env: cleanEnv({
                PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
                JIG_CONSUMER_ROOT: repo,
                JIG_OVERLAY: "",
                JIG_USER_LAYER: "off",
                JIG_GH_CACHE: "off",
                JIG_FORGE_BUDGET: "off",
              }),
            },
          ),
      };
    }

    it("reads the pull request's base config from the forge, not the working tree", () => {
      const f = runWithForge(FIXTURE);
      try {
        const r = f.run();
        expect(r.status).toBe(0);
        const v = JSON.parse(String(r.stdout)) as {
          stance: string;
          band: string | null;
        };
        expect(v.stance).toBe("declined");
        expect(v.band).toBe("strict");
      } finally {
        rmSync(f.dir, { recursive: true, force: true });
      }
    });

    it("fails open when the forge cannot answer, never reading the working tree", () => {
      const f = runWithForge(PERMISSIVE, true);
      try {
        const r = f.run();
        expect(r.status).toBe(0);
        const v = JSON.parse(String(r.stdout)) as {
          stance: string;
          armed: boolean;
          anomalies: string[];
        };
        expect(v.stance).toBe("accepted");
        expect(v.armed).toBe(false);
        expect(v.anomalies.join(" ")).toContain("base branch");
      } finally {
        rmSync(f.dir, { recursive: true, force: true });
      }
    });

    it("treats a base without the ladder file as off, not the working tree", () => {
      const f = runWithForge(null);
      try {
        const r = f.run();
        expect(r.status).toBe(0);
        const v = JSON.parse(String(r.stdout)) as {
          stance: string;
          armed: boolean;
          anomalies: string[];
        };
        expect(v.stance).toBe("accepted");
        expect(v.armed).toBe(false);
        expect(v.anomalies.join(" ")).toContain("not present");
      } finally {
        rmSync(f.dir, { recursive: true, force: true });
      }
    });
  });
});

interface PrViewStub {
  code: number;
  stdout?: string;
  stderr?: string;
}

function runWithPrViewStub(
  stub: PrViewStub,
  options: {
    workingTreeConfig?: string;
    extraArgs?: string[];
    extraEnv?: Record<string, string | undefined>;
    apiBase?: string;
    exitCode?: number;
  } = {},
): {
  stance: string;
  armed: boolean;
  band: string | null;
  anomalies: string[];
  stderr: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "ladder-pr-lookup-"));
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".config"), { recursive: true });
  writeFileSync(
    join(repo, ".config", "review-triage.yaml"),
    options.workingTreeConfig ?? FIXTURE,
  );
  const apiBase = options.apiBase ?? PERMISSIVE;
  const gh = `#!/usr/bin/env bun
const args = process.argv.slice(2);
const say = (v) => { process.stdout.write(JSON.stringify(v)); process.exit(0); };
if (args[0] === "pr" && args[1] === "view" && args.includes("number")) {
  process.stdout.write(${JSON.stringify(stub.stdout ?? "")});
  process.stderr.write(${JSON.stringify(stub.stderr ?? "")});
  process.exit(${stub.code});
}
if (args[0] === "repo" && args[1] === "view") {
  say({ nameWithOwner: "acme/app", defaultBranchRef: { name: "main" } });
}
if (args[0] === "api") {
  const path = args[1] ?? "";
  if (path === "repos/acme/app/pulls/999")
    say({ number: 999, base: { ref: "main" }, head: { ref: "topic" } });
  if (path === "repos/acme/app/git/ref/heads/main")
    say({ object: { sha: ${JSON.stringify("b".repeat(40))} } });
  if (path.startsWith("repos/acme/app/contents/.config/review-triage.yaml?ref="))
    say({ encoding: "base64", content: Buffer.from(${JSON.stringify(apiBase)}).toString("base64") });
}
process.stderr.write("gh: unexpected " + args.join(" ") + "\\n");
process.exit(1);
`;
  writeFakeProgram(join(dir, "gh"), gh);
  try {
    const r = spawnSync(
      process.execPath,
      [
        SCRIPT,
        ...(options.extraArgs ?? ["--round", "5"]),
        "--severity",
        "low",
        "--tier",
        "3",
        "--category",
        "style",
        "--self-inflicted",
        "false",
      ],
      {
        cwd: repo,
        encoding: "utf8",
        env: cleanEnv({
          PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
          JIG_CONSUMER_ROOT: repo,
          JIG_OVERLAY: "",
          JIG_USER_LAYER: "off",
          JIG_GH_CACHE: "off",
          JIG_FORGE_BUDGET: "off",
          ...options.extraEnv,
        }),
      },
    );
    const exitCode = options.exitCode ?? 0;
    expectSpawnExit(
      { exitCode: r.status, stdout: r.stdout, stderr: r.stderr },
      exitCode,
    );
    const stderr = String(r.stderr);
    if (exitCode !== 0)
      return { stance: "", armed: false, band: null, anomalies: [], stderr };
    const verdict = JSON.parse(String(r.stdout)) as {
      stance: string;
      armed: boolean;
      band: string | null;
      anomalies: string[];
    };
    return { ...verdict, stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("implicit PR lookup boundaries", () => {
  const unreadableCases: Array<[string, PrViewStub]> = [
    ["a transient HTTP 500", { code: 1, stderr: "gh: HTTP 500\n" }],
    [
      "a 404 repository error",
      { code: 1, stderr: "gh: Not Found (HTTP 404)\n" },
    ],
    [
      "a near-miss without 'for branch'",
      { code: 1, stderr: "gh: no pull requests found\n" },
    ],
    [
      "an HTTP error embedding the no-PR phrase",
      {
        code: 1,
        stderr: 'gh: HTTP 500: no pull requests found for branch "topic"\n',
      },
    ],
    [
      "the no-PR phrase with exit code 2",
      { code: 2, stderr: 'no pull requests found for branch "topic"\n' },
    ],
    [
      "a detached HEAD with no drive record",
      { code: 1, stderr: "could not determine current branch\n" },
    ],
    ["exit 0 with non-numeric output", { code: 0, stdout: "not-a-pr\n" }],
  ];

  for (const [label, stub] of unreadableCases) {
    it(`leaves the ladder inert on ${label}`, () => {
      const v = runWithPrViewStub(stub);
      expect(v.stance).toBe("accepted");
      expect(v.armed).toBe(false);
      expect(v.anomalies.join(" ")).toContain("pull request");
    });
  }

  it("leaves the ladder inert when gh finds no pull request for the branch", () => {
    const v = runWithPrViewStub({
      code: 1,
      stderr: 'no pull requests found for branch "topic"\n',
    });
    expect(v.stance).toBe("accepted");
    expect(v.armed).toBe(false);
    expect(v.anomalies.join(" ")).toContain("--local");
  });

  it("reads the working tree only for a --local session with no pull request", () => {
    const v = runWithPrViewStub(
      { code: 1, stderr: 'no pull requests found for branch "topic"\n' },
      { extraArgs: ["--round", "5", "--local"] },
    );
    expect(v.stance).toBe("declined");
    expect(v.band).toBe("strict");
    expect(v.anomalies).toEqual([]);
  });

  it("reads the working tree for --local when the lookup is unreadable", () => {
    const v = runWithPrViewStub(
      { code: 1, stderr: "gh: HTTP 500\n" },
      { extraArgs: ["--round", "5", "--local"] },
    );
    expect(v.stance).toBe("declined");
    expect(v.band).toBe("strict");
  });

  const refusedLocal: Array<
    [string, PrViewStub, string[], Record<string, string>]
  > = [
    [
      "a pull request found for the tree",
      { code: 0, stdout: "999\n" },
      ["--round", "5", "--local"],
      {},
    ],
    [
      "a pull request found while reading the round",
      { code: 0, stdout: "999\n" },
      ["--local"],
      {},
    ],
    [
      "an explicit config file on a tree with a pull request",
      { code: 0, stdout: "999\n" },
      ["--round", "5", "--local", "--config", ".config/review-triage.yaml"],
      {},
    ],
    [
      "a config override from the environment on a tree with a pull request",
      { code: 0, stdout: "999\n" },
      ["--round", "5", "--local"],
      { JIG_REVIEW_TRIAGE_CONFIG: ".config/review-triage.yaml" },
    ],
    ["--pr", { code: 0, stdout: "999\n" }, ["--pr", "999", "--local"], {}],
    [
      "a driver pass",
      { code: 1, stderr: 'no pull requests found for branch "topic"\n' },
      ["--round", "5", "--local"],
      { DRIVE_PR_POLICY_BASE: "b".repeat(40) },
    ],
  ];

  for (const [label, stub, extraArgs, extraEnv] of refusedLocal) {
    it(`refuses --local with ${label}`, () => {
      const r = runWithPrViewStub(stub, { extraArgs, extraEnv, exitCode: 2 });
      expect(r.stderr).toMatch(/--local (is refused|means this session)/);
      expect(r.stderr).not.toContain("unknown argument");
    });
  }

  it("leaves the ladder inert when --round is omitted and gh pr view fails", () => {
    const v = runWithPrViewStub(
      { code: 1, stderr: "gh: HTTP 500\n" },
      { extraArgs: [] },
    );
    expect(v.stance).toBe("accepted");
    expect(v.armed).toBe(false);
    expect(v.anomalies.join(" ")).toContain("pull request");
  });

  it("uses DRIVE_PR_TARGET when set even if gh pr view would fail", () => {
    const v = runWithPrViewStub(
      { code: 1, stderr: "gh: HTTP 500\n" },
      { extraEnv: { DRIVE_PR_TARGET: "999" }, apiBase: PERMISSIVE },
    );
    expect(v.stance).toBe("accepted");
    expect(v.armed).toBe(false);
    expect(v.anomalies.join(" ")).toContain("DRIVE_PR_POLICY_BASE");
  });

  it("uses DRIVE_PR_TARGET and DRIVE_PR_POLICY_BASE when set even if gh pr view would fail", () => {
    const { dir, commit } = reviewRepo(PERMISSIVE);
    try {
      const r = spawnSync(
        process.execPath,
        [
          SCRIPT,
          "--round",
          "5",
          "--severity",
          "low",
          "--tier",
          "3",
          "--category",
          "style",
          "--self-inflicted",
          "false",
        ],
        {
          cwd: dir,
          encoding: "utf8",
          env: cleanEnv({
            JIG_CONSUMER_ROOT: dir,
            JIG_OVERLAY: "",
            JIG_USER_LAYER: "off",
            JIG_GH_CACHE: "off",
            JIG_FORGE_BUDGET: "off",
            DRIVE_PR_TARGET: "999",
            DRIVE_PR_POLICY_BASE: commit,
          }),
        },
      );
      expectSpawnExit(
        { exitCode: r.status, stdout: r.stdout, stderr: r.stderr },
        0,
      );
      const v = JSON.parse(String(r.stdout)) as {
        stance: string;
        anomalies: string[];
      };
      expect(v.stance).toBe("accepted");
      expect(v.anomalies).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("honours JIG_REVIEW_TRIAGE_CONFIG without querying gh pr view", () => {
    const dir = mkdtempSync(join(tmpdir(), "ladder-override-"));
    const override = join(dir, "custom.yaml");
    writeFileSync(override, FIXTURE);
    try {
      const v = runWithPrViewStub(
        { code: 1, stderr: "gh: HTTP 500\n" },
        {
          workingTreeConfig: PERMISSIVE,
          extraEnv: { JIG_REVIEW_TRIAGE_CONFIG: override },
        },
      );
      expect(v.stance).toBe("declined");
      expect(v.band).toBe("strict");
      expect(v.anomalies).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
