// Contracts for the sharded `packages` CI matrix in `.github/workflows/gates.yml`:
// - every PostgreSQL test file under `tools/packages/` (new files and alternate
//   Bun test extensions included) appears in exactly one shard;
// - `.github/workflows/gates.yml` runs the exact single-axis shard matrix,
//   starts PostgreSQL only for PostgreSQL shards, runs their phases in one step,
//   and fails `gates` if any selected shard fails or is skipped;
// - JUnit verification rejects missing, skipped, failed, wrong-file or malformed reports.
import { afterAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { isRecord } from "../../lib/record.ts";
import {
  expectSpawnExit,
  expectSpawnExited,
} from "../../lib/test-helpers/expect-spawn-exit.ts";
import { load as loadYaml } from "../../lib/vendor/js-yaml.mjs";
import {
  discoverPostgresPackageTests,
  PACKAGE_SHARDS,
  type PackageShard,
  runShard,
  scanPostgresPackageTests,
  type ShardPhase,
  shardTestFiles,
  validateShardPartition,
  validateWorkflowShards,
  verifyPhaseJunit,
} from "./ci-shards.ts";
import {
  planPackageHalves,
  validatePackageHalves,
  withDiscoveredPackageTests,
} from "./ci-shard-halves.ts";
import { requiredRetryCases } from "./hub-retry-cases.ts";

const ROOT = resolve(import.meta.dir, "../..");
const EXPR = "$" + "{{";
const posixOnly = test.skipIf(process.platform === "win32");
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

const VALID_DIGEST = `18.7-alpine@sha256:${"a".repeat(64)}`;

const URL_GUARD = `: "\${JIG_HUB_POSTGRES_TEST_URL:?missing}"`;

const boundaryStep = (
  loadYaml(readFileSync(join(ROOT, ".github/workflows/gates.yml"), "utf8")) as {
    jobs: { packages: { steps: { name?: string; run?: string }[] } };
  }
).jobs.packages.steps.find(
  (step) => step.name === "Run package boundary checks",
);

function minimalValidWorkflow(overrides: Partial<Record<string, string>> = {}) {
  const wfHeader = overrides.wfHeader ?? "";
  const matrix = overrides.matrix ?? "        shard: [boundary, one]";
  const timeout = overrides.timeout ?? "15";
  const pgIf =
    overrides.pgIf ??
    `${EXPR} !cancelled() && matrix.shard != 'boundary' && steps.install.outcome == 'success' }}`;
  const walkRun =
    overrides.walkRun ??
    [
      `          ${URL_GUARD}`,
      '          bun tools/packages/ci-shards.ts --run "$PACKAGE_SHARD"',
    ].join("\n");
  const walkExtra = overrides.walkExtra ?? "";
  const extraStep = overrides.extraStep ?? "";
  const gatesNeeds = overrides.gatesNeeds ?? "[areas, gate-set, packages]";
  const gatesRun =
    overrides.gatesRun ??
    [
      '          failed=""',
      '          if [ "$PACKAGES_SELECTED" = true ]; then',
      '            [ "$PACKAGES" = success ] || failed="$failed packages($PACKAGES)"',
      "          else",
      '            [ "$PACKAGES" = skipped ] || failed="$failed packages($PACKAGES)"',
      "          fi",
      '          if [ -n "$failed" ]; then',
      '            echo "::error::required jobs did not pass:$failed"',
      "            exit 1",
      "          fi",
    ].join("\n");
  return [
    ...(wfHeader ? [wfHeader] : []),
    "jobs:",
    "  packages:",
    `    timeout-minutes: ${timeout}`,
    "    strategy:",
    "      fail-fast: false",
    "      matrix:",
    matrix,
    "    steps:",
    "      - id: install",
    "        run: bun install --frozen-lockfile --ignore-scripts",
    "      - name: Run package boundary checks",
    `        if: ${overrides.boundaryIf ?? `${EXPR} matrix.shard == 'boundary' }}`}`,
    "        env:",
    `          EVENT_NAME: ${EXPR} github.event_name }}`,
    `          BEFORE_SHA: ${EXPR} github.event.before }}`,
    "        run: |",
    ...(overrides.boundaryRun ?? boundaryStep?.run ?? "")
      .trimEnd()
      .split("\n")
      .map((line) => `          ${line}`),
    "      - id: hub-postgres",
    `        if: ${pgIf}`,
    "        env:",
    `          HUB_POSTGRES_VERSION: ${VALID_DIGEST}`,
    "        run: |",
    "          url=$(tools/packages/start-hub-postgres.sh)",
    '          echo "url=$url" >> "$GITHUB_OUTPUT"',
    "      - name: Run walkthroughs, retry and checkpoint tests",
    "        id: package-tests",
    `        if: ${EXPR} !cancelled() && steps.hub-postgres.outcome == 'success' }}`,
    ...(walkExtra ? [walkExtra] : []),
    "        env:",
    `          PACKAGE_SHARD: ${EXPR} matrix.shard }}`,
    `          JIG_HUB_POSTGRES_TEST_URL: ${EXPR} steps.hub-postgres.outputs.url }}`,
    "        run: |",
    walkRun,
    ...(extraStep ? [extraStep] : []),
    "  gates:",
    `    needs: ${gatesNeeds}`,
    `    if: ${EXPR} !cancelled() }}`,
    "    steps:",
    "      - name: Require every selected job",
    `        if: ${EXPR} !(github.event.label.name && github.event.label.name != 'ci:hold') }}`,
    "        env:",
    `          PACKAGES: ${EXPR} needs.packages.result }}`,
    `          PACKAGES_SELECTED: ${EXPR} contains(needs.areas.outputs.areas, '"packages"') }}`,
    "        run: |",
    gatesRun,
    "",
  ].join("\n");
}

function makeFixtureRepo(workflow: string): {
  dir: string;
  shards: PackageShard[];
} {
  const dir = tempDir();
  writeFiles(dir, {
    "tools/packages/alpha.test.ts":
      "const url = process.env.JIG_HUB_POSTGRES_TEST_URL; void url;\n",
    ".github/workflows/gates.yml": workflow,
  });
  const shards: PackageShard[] = [
    { name: "boundary", postgres: false, phases: [] },
    {
      name: "one",
      postgres: true,
      phases: [
        {
          kind: "walkthrough",
          files: ["tools/packages/alpha.test.ts"],
          requiredCases: { "tools/packages/alpha.test.ts": ["alpha passes"] },
        },
      ],
    },
  ];
  return { dir, shards };
}

test("gates.yml shards packages across the measured matrix and gates needs every shard", () => {
  expect(validateWorkflowShards(ROOT)).toEqual([]);
});

test("every PostgreSQL test file under tools/packages runs in exactly one shard", () => {
  const discovered = discoverPostgresPackageTests(ROOT);
  const assigned = shardTestFiles(
    withDiscoveredPackageTests(PACKAGE_SHARDS, discovered),
  );
  expect(discovered.length).toBeGreaterThanOrEqual(13);
  expect(new Set(assigned).size).toBe(assigned.length);
  expect([...assigned].sort((a, b) => a.localeCompare(b))).toEqual(discovered);
});

test("discovery catches alternate test extensions, destructuring, namespace imports, local fixtures and syntax errors, while ignoring type-only imports", () => {
  const dir = tempDir();
  writeFiles(dir, {
    "tools/packages/hub-program-install.ts":
      "export function provisionAnchor() {}\n",
    "tools/packages/recovery-log/postgres-fixture.ts":
      "export const postgresAddress = ''; export function recoveryDatabase() {}\n",
    "tools/packages/local-pg-fixture.ts":
      'import { provisionAnchor } from "./hub-program-install.ts"; export const isSkipped = !provisionAnchor;\n',
    "tools/packages/dir-fixture/index.ts":
      'import { provisionAnchor } from "../hub-program-install.ts"; export const dirFlag = !provisionAnchor;\n',
    "tools/packages/js-fixture.js":
      'export const pgUrl = process["env"].JIG_HUB_POSTGRES_TEST_URL;\n',
    "tools/packages/reexport-pg-fixture.ts":
      'export { postgresAddress } from "./recovery-log/postgres-fixture";\n',
    "tools/packages/cycle-a.ts":
      'import "./cycle-b.ts"; import { isSkipped } from "./local-pg-fixture"; export const a = isSkipped;\n',
    "tools/packages/cycle-b.ts": 'import "./cycle-a.ts"; export const b = 1;\n',
    "tools/packages/destructured.spec.ts":
      'const { "JIG_HUB_POSTGRES_TEST_URL": u } = process.env; void u;\n',
    "tools/packages/alias-env.test.ts":
      "const env = process.env; void env.JIG_HUB_POSTGRES_TEST_URL;\n",
    "tools/packages/block-assign-alias.test.ts":
      "let env: Record<string, string | undefined> = {}; { env = process.env; } void env.JIG_HUB_POSTGRES_TEST_URL;\n",
    "tools/packages/loop-clear-alias.test.ts":
      "let env: Record<string, string | undefined> = process.env; while (false) { env = {}; } void env.JIG_HUB_POSTGRES_TEST_URL;\n",
    "tools/packages/fn-local-clear.test.ts":
      "export function f() { let env: Record<string, string | undefined> = process.env; env = {}; return env.JIG_HUB_POSTGRES_TEST_URL; }\n",
    "tools/packages/for-init-clear.test.ts":
      "let env: Record<string, string | undefined> = process.env; for (env = {}; false; ) {} void env.JIG_HUB_POSTGRES_TEST_URL;\n",
    "tools/packages/tsx-beats-ts.tsx":
      "export const flag = Boolean(process.env.JIG_HUB_POSTGRES_TEST_URL);\n",
    "tools/packages/tsx-beats-ts.ts": "export const flag = false;\n",
    "tools/packages/via-tsx-order.test.ts":
      'import { flag } from "./tsx-beats-ts"; void flag;\n',
    "tools/packages/shadowed-alias.test.ts":
      "const env = process.env; void env.HOME; function f(env: Record<string, string>) { return env.JIG_HUB_POSTGRES_TEST_URL; } let m: Record<string, string | undefined> = process.env; m = {}; void m.JIG_HUB_POSTGRES_TEST_URL; void f;\n",
    "tools/packages/namespace_test.ts":
      'import * as pg from "./recovery-log/postgres-fixture.ts"; const { postgresAddress } = pg; void postgresAddress;\n',
    "tools/packages/via-fixture.test.tsx":
      'import { isSkipped } from "./local-pg-fixture"; void isSkipped;\n',
    "tools/packages/via-dir-index.test.ts":
      'import { dirFlag } from "./dir-fixture"; void dirFlag;\n',
    "tools/packages/via-js-helper.test.ts":
      'import { pgUrl } from "./js-fixture"; void pgUrl;\n',
    "tools/packages/via-reexport.test.ts":
      'import { postgresAddress } from "./reexport-pg-fixture"; void postgresAddress;\n',
    "tools/packages/via-remapped-query.test.ts":
      'import { isSkipped } from "./local-pg-fixture.js?v=1"; void isSkipped;\n',
    "tools/packages/via-dynamic-fixture.test.ts":
      "export async function run() { return import(`./recovery-log/postgres-fixture`); }\n",
    "tools/packages/via-require.test.ts":
      'const mod = require("./local-pg-fixture"); void mod;\n',
    "tools/packages/via-cycle-b.test.ts":
      'import { b } from "./cycle-b"; void b;\n',
    "tools/packages/type-only.test.ts":
      'import type { provisionAnchor } from "./hub-program-install.ts"; export type T = typeof provisionAnchor;\n',
    "tools/packages/inline-type-only.test.ts":
      'import { type isSkipped } from "./local-pg-fixture.ts"; export type S = typeof isSkipped;\n',
    "tools/packages/escaped-env.test.ts":
      'const url = process.env["\\x4aIG_HUB_POSTGRES_TEST_URL"]; void url;\n',
    "tools/packages/reexport-all-pg.test.ts":
      'export * from "./recovery-log/postgres-fixture";\n',
    "tools/packages/reexport-empty.test.ts":
      'export {} from "./local-pg-fixture";\n',
    "tools/packages/reexport-empty-comment.test.ts":
      'export /* side effect */ { /* comment */ } from "./local-pg-fixture";\n',
    "tools/packages/import-type-empty.test.ts":
      'import type {} from "./local-pg-fixture";\n',
    "tools/packages/unrelated-import.test.ts":
      'import { provisionAnchor } from "./other.ts"; void provisionAnchor;\n',
    "tools/packages/other.ts": "export const provisionAnchor = 1;\n",
    "tools/packages/hub-recovery-gate/drill.test.ts":
      "const url = process.env.JIG_HUB_POSTGRES_TEST_URL; void url;\n",
  });

  expect(discoverPostgresPackageTests(dir)).toEqual([
    "tools/packages/alias-env.test.ts",
    "tools/packages/block-assign-alias.test.ts",
    "tools/packages/destructured.spec.ts",
    "tools/packages/escaped-env.test.ts",
    "tools/packages/loop-clear-alias.test.ts",
    "tools/packages/namespace_test.ts",
    "tools/packages/reexport-all-pg.test.ts",
    "tools/packages/reexport-empty-comment.test.ts",
    "tools/packages/reexport-empty.test.ts",
    "tools/packages/via-cycle-b.test.ts",
    "tools/packages/via-dir-index.test.ts",
    "tools/packages/via-dynamic-fixture.test.ts",
    "tools/packages/via-fixture.test.tsx",
    "tools/packages/via-js-helper.test.ts",
    "tools/packages/via-reexport.test.ts",
    "tools/packages/via-remapped-query.test.ts",
    "tools/packages/via-require.test.ts",
    "tools/packages/via-tsx-order.test.ts",
  ]);

  // Syntax errors in test files are reported rather than silently skipped.
  writeFiles(dir, { "tools/packages/broken.test.ts": "const = ;\n" });
  const scanned = scanPostgresPackageTests(dir);
  expect(
    scanned.parseErrors.some((e) =>
      e.includes("tools/packages/broken.test.ts"),
    ),
  ).toBe(true);
});

test("partition check rejects unassigned, duplicated, or empty-requiredCases shards", () => {
  const dir = tempDir();
  writeFiles(dir, {
    "tools/packages/alpha.test.ts":
      "const url = process.env.JIG_HUB_POSTGRES_TEST_URL; void url;\n",
    "tools/packages/beta.test.ts":
      "const url = Bun.env.JIG_HUB_POSTGRES_TEST_URL; void url;\n",
  });
  const missingCases: PackageShard[] = [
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
      phases: [
        {
          kind: "walkthrough",
          files: ["tools/packages/beta.test.ts"],
          requiredCases: { "tools/packages/beta.test.ts": [] },
        },
      ],
    },
  ];
  const caseProblems = validateShardPartition(dir, missingCases);
  expect(caseProblems.some((p) => p.includes("non-empty requiredCases"))).toBe(
    true,
  );
  expect(caseProblems.some((p) => p.includes("no requiredCases for"))).toBe(
    true,
  );

  // Unassigned new PostgreSQL test file must fail.
  const unassigned: PackageShard[] = [
    { name: "boundary", postgres: false, phases: [] },
    {
      name: "one",
      postgres: true,
      phases: [
        {
          kind: "walkthrough",
          files: ["tools/packages/alpha.test.ts"],
          requiredCases: { "tools/packages/alpha.test.ts": ["a"] },
        },
      ],
    },
  ];
  expect(validateShardPartition(dir, unassigned)).toEqual([
    "PostgreSQL test file is not assigned to any shard: tools/packages/beta.test.ts",
  ]);

  const dup: PackageShard[] = [
    { name: "boundary", postgres: false, phases: [] },
    {
      name: "one",
      postgres: true,
      phases: [
        {
          kind: "walkthrough",
          files: [
            "tools/packages/alpha.test.ts",
            "tools/packages/beta.test.ts",
          ],
          requiredCases: {
            "tools/packages/alpha.test.ts": ["a"],
            "tools/packages/beta.test.ts": ["b"],
          },
        },
      ],
    },
    {
      name: "two",
      postgres: true,
      phases: [
        {
          kind: "walkthrough",
          files: ["tools/packages/beta.test.ts"],
          requiredCases: { "tools/packages/beta.test.ts": ["b"] },
        },
      ],
    },
  ];
  expect(
    validateShardPartition(dir, dup).some((p) =>
      p.includes("appears in multiple shards"),
    ),
  ).toBe(true);
});

test("workflow validation rejects a skipped package boundary shard", () => {
  const { dir, shards } = makeFixtureRepo(
    minimalValidWorkflow({ boundaryIf: `${EXPR} false }}` }),
  );
  expect(validateWorkflowShards(dir, shards)).toContain(
    "packages boundary step must run on the boundary shard",
  );
});

test("workflow validation rejects a no-op package boundary shard", () => {
  const { dir, shards } = makeFixtureRepo(
    minimalValidWorkflow({ boundaryRun: "echo noop" }),
  );
  expect(validateWorkflowShards(dir, shards)).toContain(
    "packages boundary step must run package checks against the event's base",
  );
});

test("workflow validation rejects matrix exclusions, bad timeouts, commented or literal shard runs, and missing gates dependency", () => {
  const baseline = makeFixtureRepo(minimalValidWorkflow());
  expect(validateWorkflowShards(baseline.dir, baseline.shards)).toEqual([]);

  const cases: ReadonlyArray<
    [string, Partial<Record<string, string>>, string]
  > = [
    [
      "matrix exclude",
      {
        matrix: [
          "        shard: [boundary, one]",
          "        exclude:",
          "          - shard: one",
        ].join("\n"),
      },
      "only axis 'shard'",
    ],
    ["timeout > 15", { timeout: "20" }, "integer in 1..15"],
    ["fractional timeout", { timeout: "10.5" }, "integer in 1..15"],
    [
      "weakened pg if",
      { pgIf: `${EXPR} false && matrix.shard != 'boundary' }}` },
      "hub-postgres if must be",
    ],
    [
      "commented shard command",
      {
        walkRun:
          '          # bun tools/packages/ci-shards.ts --run "$PACKAGE_SHARD"\n          echo noop',
      },
      "must guard JIG_HUB_POSTGRES_TEST_URL and run only",
    ],
    [
      "literal shard argument",
      {
        walkRun: `          ${URL_GUARD}\n          bun tools/packages/ci-shards.ts --run one`,
      },
      "must guard JIG_HUB_POSTGRES_TEST_URL and run only",
    ],
    [
      "duplicate quoted phase step",
      {
        extraStep: [
          "      - name: Duplicate walkthroughs",
          "        id: package-tests",
          `        if: ${EXPR} !cancelled() && steps.hub-postgres.outcome == 'success' }}`,
          "        run: |",
          `          ${URL_GUARD}`,
          '          bun tools/packages/ci-shards.ts --run "$PACKAGE_SHARD"',
        ].join("\n"),
      },
      "must have exactly one step executing",
    ],
    [
      "unowned phase invocation",
      {
        extraStep: [
          "      - name: Stale retry step",
          "        run: |",
          `          ${URL_GUARD}`,
          '          bun tools/packages/ci-shards.ts --run "$PACKAGE_SHARD" --phase retry',
        ].join("\n"),
      },
      "unexpected executable step",
    ],
    [
      "runner hidden in known bootstrap",
      {
        extraStep: [
          "      - id: hub-agents",
          "        run: |",
          "          bash .github/scripts/allow-bubblewrap-userns.sh",
          '          bun tools/packages/ci-shards.ts --run "$PACKAGE_SHARD"',
        ].join("\n"),
      },
      "bootstrap step must only prepare",
    ],
    [
      "custom workflow default shell",
      { wfHeader: "defaults:\n  run:\n    shell: sh" },
      "shell must be omitted or 'bash'",
    ],
    [
      "custom step shell",
      { walkExtra: "        shell: sh" },
      "shell must be omitted or 'bash'",
    ],
    [
      "continue-on-error",
      { walkExtra: "        continue-on-error: true" },
      "must not set continue-on-error",
    ],
    [
      "gates early exit 0",
      {
        gatesRun: [
          '          failed=""',
          "          exit 0",
          '          if [ "$PACKAGES_SELECTED" = true ]; then',
          '            [ "$PACKAGES" = success ] || failed="$failed packages($PACKAGES)"',
          "          else",
          '            [ "$PACKAGES" = skipped ] || failed="$failed packages($PACKAGES)"',
          "          fi",
          '          if [ -n "$failed" ]; then',
          '            echo "::error::required jobs did not pass:$failed"',
          "            exit 1",
          "          fi",
        ].join("\n"),
      },
      "must verify PACKAGES is success when selected",
    ],
    [
      "gates missing packages",
      { gatesNeeds: "[areas, gate-set]" },
      "must list 'packages' in needs",
    ],
  ];

  for (const [label, overrides, expected] of cases) {
    const fixture = makeFixtureRepo(minimalValidWorkflow(overrides));
    const problems = validateWorkflowShards(fixture.dir, fixture.shards);
    expect({
      label,
      matched: problems.some((p) => p.includes(expected)),
      problems,
    }).toMatchObject({ label, matched: true });
  }
});

posixOnly(
  "gates summary job verdict rejects failed, cancelled, or unexpectedly skipped packages matrix",
  () => {
    const wf = loadYaml(
      readFileSync(join(ROOT, ".github/workflows/gates.yml"), "utf8"),
    ) as { jobs: { gates: { steps: Record<string, unknown>[] } } };
    const step = wf.jobs.gates.steps.find(
      (s) => isRecord(s) && s.name === "Require every selected job",
    );
    const script = String(step?.run ?? "");
    const baseEnv = {
      AREAS: "success",
      GATE_SET: "success",
      DRIVE_PR: "skipped",
      DRIVE_PR_SELECTED: "false",
      PROCEDURES: "skipped",
      PROCEDURES_SELECTED: "false",
      FORMAL: "skipped",
      FORMAL_SELECTED: "false",
    };
    for (const [selected, result, expectedExit] of [
      ["true", "success", 0],
      ["true", "failure", 1],
      ["true", "cancelled", 1],
      ["true", "skipped", 1],
      ["true", "timed_out", 1],
      ["false", "skipped", 0],
      ["false", "failure", 1],
    ] as const) {
      const run = Bun.spawnSync(["bash", "-c", script], {
        env: {
          ...process.env,
          ...baseEnv,
          PACKAGES_SELECTED: selected,
          PACKAGES: result,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expectSpawnExit(
        run,
        expectedExit,
        `gates summary with PACKAGES_SELECTED=${selected} PACKAGES=${result}`,
      );
    }
  },
);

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
    /^a repair against an advancing base pushes once when killed /,
    '"a repair against an advancing base pushes once when killed %s"',
  ],
  [
    /^a round killed at every step after its agent pushes, replies and resolves once \((?:reserve|consume)\)$/,
    '"a round killed at every step after its agent pushes, replies and resolves once (%s)"',
  ],
  [
    /^a round whose branch moved during a restart pushes nothing and says why: /,
    '"a round whose branch moved during a restart pushes nothing and says why: %s"',
  ],
  [
    /^a follow-up killed at every step after its agent files, comments and closes once \((?:reserve|consume)\)$/,
    '"a follow-up killed at every step after its agent files, comments and closes once (%s)"',
  ],
];

test("checkpoint and retry phases exist explicitly and every required case matches its own test file", () => {
  const allPhases = PACKAGE_SHARDS.flatMap((s) => s.phases);
  const checkpoint = allPhases.filter((p) => p.kind === "checkpoint");
  expect(checkpoint.map((p) => p.files)).toEqual([
    [
      "tools/packages/recovery-log/postgres-checkpoint.test.ts",
      "tools/packages/recovery-log/hub-start.test.ts",
      "tools/packages/hub-postgres-schema.test.ts",
    ],
  ]);
  for (const file of checkpoint[0]?.files ?? []) {
    const expected = [
      ...readFileSync(join(ROOT, file), "utf8").matchAll(
        /^test[^"]*"([^"]+)"/gm,
      ),
    ].map((match) => String(match[1]));
    expect(expected.length).toBeGreaterThan(0);
    expect(checkpoint[0]?.requiredCases?.[file]).toEqual(expected);
  }

  const retry = allPhases.filter((p) => p.kind === "retry");
  expect(retry.map((p) => p.files)).toEqual([
    ["tools/packages/hub-retry.test.ts"],
  ]);

  for (const phase of allPhases.filter((p) => p.kind === "walkthrough")) {
    for (const [file, names] of Object.entries(phase.requiredCases ?? {})) {
      const source =
        readFileSync(join(ROOT, file), "utf8") +
        (file === "tools/packages/repair-base.test.ts"
          ? readFileSync(
              join(ROOT, "tools/packages/repair-base-cases.ts"),
              "utf8",
            )
          : "");
      for (const name of names) {
        const dynamic = DYNAMIC_CASE_PATTERNS.find(([re]) =>
          re.test(name),
        )?.[1];
        expect(source).toContain(dynamic ?? `"${name}"`);
      }
    }
  }
});

test("verifyPhaseJunit enforces per-file identity, zero skips, zero failures, and well-formed XML", () => {
  const phase: ShardPhase = {
    kind: "checkpoint",
    files: ["tools/packages/a.test.ts", "tools/packages/b.test.ts"],
    requiredCases: {
      "tools/packages/a.test.ts": ["case alpha"],
      "tools/packages/b.test.ts": ["case beta"],
    },
  };
  const xml = (suites: string) =>
    `<?xml version="1.0" encoding="UTF-8"?><testsuites>${suites}</testsuites>`;
  const suite = (file: string, body: string) =>
    `<testsuite name="${file}" file="${file}">${body}</testsuite>`;

  // Passing report passes.
  expect(
    verifyPhaseJunit(
      phase,
      xml(
        suite("tools/packages/a.test.ts", '<testcase name="case alpha" />') +
          suite("tools/packages/b.test.ts", '<testcase name="case beta" />'),
      ),
      ROOT,
    ),
  ).toEqual([]);

  expect(verifyPhaseJunit(phase, xml(""), ROOT)).toContain(
    "tools/packages/a.test.ts: executed no passing test cases",
  );

  // Same case name in the WRONG file must fail (no cross-file spoofing).
  expect(
    verifyPhaseJunit(
      phase,
      xml(
        suite(
          "tools/packages/a.test.ts",
          '<testcase name="case alpha" /><testcase name="case beta" />',
        ) + suite("tools/packages/b.test.ts", '<testcase name="other" />'),
      ),
      ROOT,
    ).some((p) => p.includes("tools/packages/b.test.ts: required checkpoint")),
  ).toBe(true);

  // Any skipped case (even an extra non-required one) must fail.
  expect(
    verifyPhaseJunit(
      phase,
      xml(
        suite(
          "tools/packages/a.test.ts",
          '<testcase name="case alpha" /><testcase name="extra"><skipped /></testcase>',
        ) + suite("tools/packages/b.test.ts", '<testcase name="case beta" />'),
      ),
      ROOT,
    ).some((p) => p.includes("skipped")),
  ).toBe(true);

  // Any failed case or malformed XML must fail.
  expect(
    verifyPhaseJunit(
      phase,
      xml(
        suite(
          "tools/packages/a.test.ts",
          '<testcase name="case alpha"><failure message="boom" /></testcase>',
        ) + suite("tools/packages/b.test.ts", '<testcase name="case beta" />'),
      ),
      ROOT,
    ).some((p) => p.includes("failed")),
  ).toBe(true);
  expect(
    verifyPhaseJunit(phase, "<testsuites><broken", ROOT).some((p) =>
      p.includes("unreadable JUnit report"),
    ),
  ).toBe(true);

  // Nested fileless outer suite with file-bearing inner suite passes; conflicting files fail.
  expect(
    verifyPhaseJunit(
      phase,
      xml(
        `<testsuite name="group"><testsuite name="a" file="tools/packages/a.test.ts"><testcase name="case alpha" /></testsuite></testsuite>` +
          suite("tools/packages/b.test.ts", '<testcase name="case beta" />'),
      ),
      ROOT,
    ),
  ).toEqual([]);
  expect(
    verifyPhaseJunit(
      phase,
      xml(
        `<testsuite name="outer" file="tools/packages/a.test.ts"><testsuite name="inner" file="tools/packages/b.test.ts"><testcase name="case alpha" /></testsuite></testsuite>` +
          suite("tools/packages/b.test.ts", '<testcase name="case beta" />'),
      ),
      ROOT,
    ).some((p) => p.includes("conflicting suite files")),
  ).toBe(true);

  // Retry phase checks every required retry case against hub-retry.test.ts.
  const retryPhase: ShardPhase = {
    kind: "retry",
    files: ["tools/packages/hub-retry.test.ts"],
  };
  const retryPass = requiredRetryCases
    .map((n) => `<testcase name="${n}" />`)
    .join("");
  expect(
    verifyPhaseJunit(
      retryPhase,
      xml(suite("tools/packages/hub-retry.test.ts", retryPass)),
      ROOT,
    ),
  ).toEqual([]);
  expect(
    verifyPhaseJunit(
      retryPhase,
      xml(
        suite(
          "tools/packages/hub-retry.test.ts",
          requiredRetryCases
            .slice(1)
            .map((n) => `<testcase name="${n}" />`)
            .join(""),
        ),
      ),
      ROOT,
    ).some((p) => p.includes("required retry case did not pass")),
  ).toBe(true);
});

test("runShard refuses an unknown shard, a non-PostgreSQL shard, an empty URL, or an absent phase", async () => {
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
  expect(
    await runShard(
      ROOT,
      "first-run",
      { JIG_HUB_POSTGRES_TEST_URL: "postgres://x" },
      "checkpoint",
    ),
  ).toBe(1);
});

test("discovery skips full AST walks for plain modules and avoids repeating non-PostgreSQL subgraphs", () => {
  const dir = tempDir();
  writeFiles(dir, {
    "tools/packages/shared-a.ts": 'export { b } from "./shared-b.ts";\n',
    "tools/packages/shared-b.ts": "export const b = 42;\n",
    "tools/packages/plain-1.test.ts":
      'import { b } from "./shared-a.ts"; export const x = b;\n',
    "tools/packages/plain-2.test.ts":
      'import { b } from "./shared-a.ts"; export const y = b;\n',
  });
  const scanned = scanPostgresPackageTests(dir);
  expect(scanned.files).toEqual([]);
  expect(scanned.parseErrors).toEqual([]);
  expect(scanned.stats.parsedFiles).toBe(4);
  expect(scanned.stats.astWalks).toBe(0);
  expect(scanned.stats.graphVisits).toBe(4);
});

test.concurrent("ci-shards --check passes as a standalone CLI", async () => {
  const args = [join(ROOT, "tools/packages/ci-shards.ts"), "--check"];
  const proc = Bun.spawn([process.execPath, ...args], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  await expectSpawnExited(proc, 0, args.join(" "));
});

test.concurrent("scripts/check-package-shards.ts passes as a standalone CLI", async () => {
  const args = [join(ROOT, "scripts/check-package-shards.ts")];
  const proc = Bun.spawn([process.execPath, ...args], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  await expectSpawnExited(proc, 0, args.join(" "));
});

test("a newly discovered PostgreSQL file runs whole in one half and omissions fail", () => {
  const added = "tools/packages/new-walkthrough.test.ts";
  const program = withDiscoveredPackageTests(PACKAGE_SHARDS, [added]).find(
    (shard) => shard.name === "program",
  );
  if (!program) throw new Error("program shard is missing");
  const halves = planPackageHalves(program.phases);
  const matches = halves.flat().filter((batch) => batch.files.includes(added));
  expect(matches).toHaveLength(1);
  expect(matches[0]?.selection).toBeUndefined();
  expect(validatePackageHalves(program.phases, halves)).toEqual([]);
  const duplicated = halves.map((half) =>
    half.map((batch) =>
      batch.files.includes(added)
        ? { ...batch, files: [...batch.files, added] }
        : batch,
    ),
  );
  expect(validatePackageHalves(program.phases, duplicated)).toContain(
    `${added}: package halves do not cover the file exactly once`,
  );
  expect(
    validatePackageHalves(
      program.phases,
      halves.map((half) =>
        half.filter((batch) => !batch.files.includes(added)),
      ),
    ),
  ).toContain(`${added}: is in no package half`);
});

test("JUnit checks every case owned by the half and refuses a case run in the wrong half", () => {
  const file = "tools/packages/first-run.test.ts";
  const name = "case (with punctuation)";
  const report = (cases: string) =>
    `<testsuite name="${file}" file="${file}">${cases}</testsuite>`;
  const selected = `<testcase name="${name}" />`;
  const other = '<testcase name="different case"><skipped /></testcase>';
  const batch = {
    kind: "walkthrough" as const,
    files: [file],
    selection: { names: [name], include: true },
    requiredCases: { [file]: [name] },
  };
  expect(verifyPhaseJunit(batch, report(selected + other), ROOT)).toEqual([]);
  const qualified = `group ${name}`;
  expect(
    verifyPhaseJunit(
      {
        ...batch,
        selection: { names: [qualified], include: true },
        requiredCases: { [file]: [qualified] },
      },
      report(`<testsuite name="group" file="${file}">${selected}</testsuite>`),
      ROOT,
    ),
  ).toEqual([]);
  expect(
    verifyPhaseJunit(
      batch,
      report(`${selected}<testcase name="different case" />`),
      ROOT,
    ),
  ).toContain(`${file}: unselected case 'different case' passed`);
  expect(
    verifyPhaseJunit(
      batch,
      report(`<testcase name="${name}"><skipped /></testcase>${other}`),
      ROOT,
    ),
  ).toContain(`${file}: case '${name}' skipped (expected passed)`);
});

test("the after-merge shard is refused when its files or its matrix leg are left out", () => {
  const unassigned =
    "PostgreSQL test file is not assigned to any shard: tools/packages/after-merge.test.ts";
  const emptied = PACKAGE_SHARDS.map((shard) =>
    shard.name === "after-merge" ? { ...shard, phases: [] } : shard,
  );
  expect(validateShardPartition(ROOT, emptied)).toContain(unassigned);

  const source = readFileSync(
    join(ROOT, ".github/workflows/gates.yml"),
    "utf8",
  );
  const workflow = join(tempDir(), "gates.yml");
  const matrixProblems = (text: string) => {
    writeFileSync(workflow, text);
    return validateWorkflowShards(
      ROOT,
      undefined,
      relative(ROOT, workflow),
    ).filter((problem) => problem.startsWith("packages matrix"));
  };
  const cut = source.replace(
    "repair-base, after-merge, program]",
    "repair-base, program]",
  );
  expect(cut).not.toBe(source);
  expect(matrixProblems(cut)).toHaveLength(1);
});

// The runtime sends a file that no shard names to `program`, so taking a shard
// out of the manifest and the matrix together would pass their own checks and
// overload that leg again.
test("the manifest keeps the measured shards and the cases each half runs", () => {
  const files = Object.fromEntries(
    PACKAGE_SHARDS.map((shard) => [
      shard.name,
      shard.phases.flatMap((phase) => phase.files),
    ]),
  );
  expect(Object.keys(files)).toEqual([
    "boundary",
    "first-run",
    "repair-rounds",
    "repair-base",
    "after-merge",
    "program",
  ]);
  expect(files["after-merge"]).toEqual([
    "tools/packages/after-merge.test.ts",
    "tools/packages/hub-postgres-store.test.ts",
  ]);
  const halves = (name: string) =>
    planPackageHalves(
      PACKAGE_SHARDS.find((shard) => shard.name === name)?.phases ?? [],
    ).map((half) =>
      half.flatMap((batch) =>
        batch.selection?.include
          ? batch.selection.names
          : batch.selection
            ? []
            : batch.files,
      ),
    );
  expect(halves("after-merge")).toEqual([
    [
      "settle five queued merges through one host slot",
      "write nothing twice when the host dies, and nothing after a stop or a revert",
      "a follow-up killed at every step after its agent files, comments and closes once (reserve)",
      "a follow-up killed at every step after its agent files, comments and closes once (consume)",
    ],
    ["tools/packages/hub-postgres-store.test.ts"],
  ]);
  expect(halves("repair-rounds")).toEqual([
    [
      "Chromium approves installed repair rounds and refuses a moved head",
      "answer a review and repair the checks, one bounded round after the other",
      "a conflict merge against an older base starts another round when the base still conflicts",
      "repair the original base after changing the setting and refuse a retargeted pull",
    ],
    [],
  ]);
});
