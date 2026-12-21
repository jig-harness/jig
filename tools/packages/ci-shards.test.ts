// Contracts for the sharded `packages` CI matrix in `.github/workflows/gates.yml`:
// - every PostgreSQL test file under `tools/packages/` (new files included)
//   appears in exactly one shard;
// - `.github/workflows/gates.yml` runs the exact matrix of shards, gives
//   PostgreSQL only to shards that need it, and requires `packages` in `gates`;
// - required case checks reject missing, skipped, or failed cases.
import { afterAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  discoverPostgresPackageTests,
  missingRequiredCases,
  PACKAGE_SHARDS,
  type PackageShard,
  runShard,
  type ShardPhase,
  shardTestFiles,
  validateShardPartition,
  validateWorkflowShards,
} from "./ci-shards.ts";

const ROOT = resolve(import.meta.dir, "../..");
const temporary: string[] = [];

function tempDir(prefix = "jig-ci-shards-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temporary.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  }
}

test("gates.yml shards packages across the measured matrix and gates needs every shard", () => {
  expect(validateWorkflowShards(ROOT)).toEqual([]);
});

test("every PostgreSQL test file under tools/packages runs in exactly one shard", () => {
  const discovered = discoverPostgresPackageTests(ROOT);
  const assigned = shardTestFiles();
  expect(discovered.length).toBeGreaterThanOrEqual(13);
  expect(new Set(assigned).size).toBe(assigned.length);
  expect([...assigned].sort((a, b) => a.localeCompare(b))).toEqual(discovered);
});

test("partition check fails when a new PostgreSQL test file is unassigned or duplicated", () => {
  const dir = tempDir();
  writeFiles(dir, {
    "tools/packages/alpha.test.ts":
      'const url = process.env.JIG_HUB_POSTGRES_TEST_URL; test.skipIf(!url)("a", () => {});\n',
    "tools/packages/beta.test.ts":
      'import { postgresAddress } from "./recovery-log/postgres-fixture.ts"; test.skipIf(!postgresAddress)("b", () => {});\n',
    "tools/packages/unit.test.ts": 'test("plain unit", () => {});\n',
    "tools/packages/hub-recovery-gate/drill.test.ts":
      'const url = process.env.JIG_HUB_POSTGRES_TEST_URL; test.skipIf(!url)("d", () => {});\n',
  });

  const valid: PackageShard[] = [
    { name: "boundary", postgres: false, phases: [] },
    {
      name: "one",
      postgres: true,
      phases: [
        { kind: "walkthrough", files: ["tools/packages/alpha.test.ts"] },
      ],
    },
    {
      name: "two",
      postgres: true,
      phases: [{ kind: "walkthrough", files: ["tools/packages/beta.test.ts"] }],
    },
  ];
  expect(validateShardPartition(dir, valid)).toEqual([]);

  // Adding a new PostgreSQL test file via a local fixture without assigning it fails.
  writeFiles(dir, {
    "tools/packages/local-pg-fixture.ts":
      'import { provisionAnchor } from "./hub-program-install.ts"; export const isSkipped = !provisionAnchor;\n',
    "tools/packages/gamma.test.ts":
      'import { isSkipped } from "./local-pg-fixture.ts"; void isSkipped;\n',
  });
  expect(validateShardPartition(dir, valid)).toEqual([
    "PostgreSQL test file is not assigned to any shard: tools/packages/gamma.test.ts",
  ]);

  // Assigning the same file to two shards fails.
  const duplicated: PackageShard[] = [
    ...valid,
    {
      name: "three",
      postgres: true,
      phases: [
        {
          kind: "walkthrough",
          files: [
            "tools/packages/beta.test.ts",
            "tools/packages/gamma.test.ts",
          ],
        },
      ],
    },
  ];
  expect(
    validateShardPartition(dir, duplicated).some((p) =>
      p.includes("appears in multiple shards"),
    ),
  ).toBe(true);
});

test("workflow validation fails when a shard is omitted or gates drops packages from needs", () => {
  const dir = tempDir();
  writeFiles(dir, {
    "tools/packages/alpha.test.ts":
      "const url = process.env.JIG_HUB_POSTGRES_TEST_URL; void url;\n",
    ".github/workflows/gates.yml": [
      "jobs:",
      "  packages:",
      "    timeout-minutes: 15",
      "    strategy:",
      "      fail-fast: false",
      "      matrix:",
      "        shard: [boundary]",
      "    steps:",
      "      - id: hub-postgres",
      `        if: \${{ matrix.shard != 'boundary' }}`,
      '      - run: bun tools/packages/ci-shards.ts --run "$PACKAGE_SHARD"',
      "  gates:",
      "    needs: [areas, gate-set]",
      "",
    ].join("\n"),
  });
  const shards: PackageShard[] = [
    { name: "boundary", postgres: false, phases: [] },
    {
      name: "one",
      postgres: true,
      phases: [
        { kind: "walkthrough", files: ["tools/packages/alpha.test.ts"] },
      ],
    },
  ];
  const problems = validateWorkflowShards(dir, shards);
  expect(problems.some((p) => p.includes("matrix shards"))).toBe(true);
  expect(
    problems.some((p) => p.includes("must list 'packages' in needs")),
  ).toBe(true);
});

const DYNAMIC_CASE_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [
    /^GitHub returning (?:403|null) retires readiness$/,
    "`GitHub returning $" + "{missing} retires readiness`",
  ],
  [
    /^review repair with a recorded base SHA: (?:advance|rewrite|retarget)$/,
    '"review repair with a recorded base SHA: %s"',
  ],
  [
    /^a conflict never launches an agent for a /,
    '"a conflict never launches an agent for a %s"',
  ],
  [
    /^a round waits when the live policy newly protects its file /,
    '"a round waits when the live policy newly protects its file %s"',
  ],
  [
    /^a repair against an advancing base pushes at most once when killed /,
    '"a repair against an advancing base pushes at most once when killed %s"',
  ],
];

function expectWalkthroughCasesExist(phase: ShardPhase): void {
  const sources = [
    ...phase.files,
    ...(phase.files.includes("tools/packages/repair-base.test.ts")
      ? ["tools/packages/repair-base-cases.ts"]
      : []),
  ];
  const joined = sources
    .map((file) => readFileSync(join(ROOT, file), "utf8"))
    .join("\n");
  for (const name of phase.requiredCases ?? []) {
    const dynamic = DYNAMIC_CASE_PATTERNS.find(([re]) => re.test(name))?.[1];
    expect(joined).toContain(dynamic ?? `"${name}"`);
  }
}

function expectCheckpointCasesMatch(phase: ShardPhase): void {
  const cases = phase.files.flatMap((file) =>
    [
      ...readFileSync(join(ROOT, file), "utf8").matchAll(
        /^test[^"]*"([^"]+)"/gm,
      ),
    ].map((match) => String(match[1])),
  );
  expect(cases.length).toBeGreaterThan(0);
  expect(phase.requiredCases).toEqual(cases);
}

test("every named walkthrough and checkpoint case matches the test files on disk", () => {
  for (const phase of PACKAGE_SHARDS.flatMap((s) => s.phases)) {
    if (phase.kind === "walkthrough") expectWalkthroughCasesExist(phase);
    if (phase.kind === "checkpoint") expectCheckpointCasesMatch(phase);
  }
});

test("runShard refuses an unknown shard, a non-PostgreSQL shard, or an empty URL", async () => {
  expect(
    await runShard(ROOT, "nonexistent", {
      JIG_HUB_POSTGRES_TEST_URL: "postgres://x",
    }),
  ).toBe(1);
  expect(
    await runShard(ROOT, "boundary", {
      JIG_HUB_POSTGRES_TEST_URL: "postgres://x",
    }),
  ).toBe(1);
  expect(await runShard(ROOT, "first-run", {})).toBe(1);
});

test("required case check rejects missing, skipped, or renamed pass lines", () => {
  const cases = ["case alpha", "case beta"];
  const passing = cases.map((c) => `(pass) ${c} [12.34ms]`).join("\n");
  expect(missingRequiredCases(passing, cases, false)).toEqual([]);
  expect(missingRequiredCases(passing, cases, true)).toEqual([]);
  expect(
    missingRequiredCases("(pass) case alpha [12.34ms]\n", cases, false),
  ).toEqual(["case beta"]);
  expect(
    missingRequiredCases(
      "(pass) case alpha [12.34ms]\n(skip) case beta\n",
      cases,
      false,
    ),
  ).toEqual(["case beta"]);
  expect(
    missingRequiredCases(
      "(pass) case alpha [12.34ms]\n(pass) case beta again [1.00ms]\n",
      cases,
      true,
    ),
  ).toEqual(["case beta"]);
});

test("ci-shards --check passes as a standalone CLI command", () => {
  const result = Bun.spawnSync(
    [process.execPath, join(ROOT, "tools/packages/ci-shards.ts"), "--check"],
    { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(result, 0, "ci-shards --check");
});
