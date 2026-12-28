import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { planChange, validDocument } from "./change-areas.ts";
import { importClosure, workingTree } from "./scope-inputs.ts";
import { runnableTests, testStartupFiles } from "./test-reach.ts";

const root = resolve(import.meta.dir, "..");

type WorkflowStep = {
  id?: string;
  if?: string;
  env?: Record<string, string>;
  run?: string;
  uses?: string;
  name?: string;
  with?: Record<string, unknown>;
};

// The formal proof job's legs, one per runner, and the condition a step
// carries for them. A step without one runs in every leg.
const LEGS = ["lean", "models", "faults"];
const LEAN_LEG = `\${{ matrix.part == 'lean' }}`;
const MODELS_LEG = `\${{ matrix.part == 'models' }}`;
const FAULTS_LEG = `\${{ matrix.part == 'faults' }}`;
const QUINT_LEGS = `\${{ matrix.part != 'lean' }}`;

// The formal proof job and the gate job that waits for it: the workflow's
// formal-proofs area, its CI hold, and the Lean toolchain it must not skip.
async function gatesJobs(): Promise<
  Record<
    string,
    {
      name?: string;
      if?: string;
      needs?: string | string[];
      strategy?: { "fail-fast"?: boolean; matrix?: Record<string, unknown> };
      outputs?: Record<string, string>;
      steps?: WorkflowStep[];
    }
  >
> {
  const { load } = await import("js-yaml");
  const workflow = readFileSync(
    join(root, ".github/workflows/gates.yml"),
    "utf8",
  );
  return (load(workflow) as { jobs: Record<string, never> }).jobs;
}

test("the formal proof job runs only for the formal-proofs area, under the CI hold's exclusions", async () => {
  const jobs = await gatesJobs();
  const formal = jobs["formal-proofs"];
  expect(jobs.areas?.outputs?.formal_selected).toBe(
    `\${{ steps.proof-routing.outputs.required == 'true' || contains(steps.resolve.outputs.areas, '"formal-proofs"') }}`,
  );
  expect(formal?.needs).toBe("areas");
  expect(formal?.if).toBe(
    `\${{ needs.areas.outputs.formal_selected == 'true' && !contains(github.event.pull_request.labels.*.name, 'ci:hold') && !(github.event.label.name && github.event.label.name != 'ci:hold') }}`,
  );
});

const WITH_JAVA = [
  'export JAVA_HOME="$JAVA_HOME_21_X64"',
  'export PATH="$JAVA_HOME/bin:$PATH"',
];
/** The environment that makes a leg's tests write the failure records the
    selection audit reads. */
const RECORDS_ENV = {
  JIG_SELECTION_AUDIT_RESULTS: `\${{ (github.event_name == 'pull_request' || github.ref == 'refs/heads/main') && format('{0}/selection-audit-results', runner.temp) || '' }}`,
  JIG_SELECTION_AUDIT_PRODUCER: `formal proofs (linux, \${{ matrix.part }})`,
};

// The whole job as the workflow holds it, but for what `readable` leaves out.
// A leg stays green when a step loses its condition, moves behind the check it
// serves, checks out another revision, or uploads under a name its sibling
// legs share, so every value of every step is compared.
const FORMAL_JOB = {
  name: `formal proofs (linux, \${{ matrix.part }})`,
  needs: "areas",
  if: `\${{ needs.areas.outputs.formal_selected == 'true' && !contains(github.event.pull_request.labels.*.name, 'ci:hold') && !(github.event.label.name && github.event.label.name != 'ci:hold') }}`,
  // Every leg reports, so one failure does not hide another.
  strategy: { "fail-fast": false, matrix: { part: LEGS } },
  "runs-on": "ubuntu-latest",
  "timeout-minutes": 10,
  steps: [
    // No `ref`: every leg checks the revision the run is for.
    { uses: "actions/checkout" },
    { uses: "jdx/mise-action" },
    {
      name: "Install locked dependencies, scripts off",
      run: ["bun install --frozen-lockfile --ignore-scripts"],
    },
    {
      name: "Restore the pinned Lean 4 toolchain",
      if: LEAN_LEG,
      uses: "actions/cache",
      with: {
        path: `\${{ github.workspace }}/.context/lean4`,
        key: `lean4-\${{ runner.os }}-\${{ hashFiles('formal/lean-toolchain', 'formal/lean-toolchain.sha256') }}`,
      },
    },
    {
      name: "Fetch pinned Lean 4 toolchain",
      if: LEAN_LEG,
      // The digest is checked before the archive is unpacked.
      run: [
        "set -euo pipefail",
        "toolchain=$(tr -d '[:space:]' < formal/lean-toolchain)",
        `tag=\${toolchain##*:}`,
        `version=\${tag#v}`,
        "expected=$(tr -d '[:space:]' < formal/lean-toolchain.sha256)",
        'dir="$GITHUB_WORKSPACE/.context/lean4"',
        `if [ ! -d "$dir/lean-\${version}-linux" ]; then`,
        'mkdir -p "$dir"',
        "curl -fsSL --proto '=https' --proto-redir '=https' \\",
        `"https://releases.lean-lang.org/lean4/\${tag}/lean-\${version}-linux.tar.zst" \\`,
        '-o "$dir/lean.tar.zst"',
        `printf '%s  %s\\n' "$expected" "$dir/lean.tar.zst" | sha256sum -c -`,
        'tar --zstd -xf "$dir/lean.tar.zst" -C "$dir"',
        'rm "$dir/lean.tar.zst"',
        "fi",
        `echo "$dir/lean-\${version}-linux/bin" >> "$GITHUB_PATH"`,
      ],
    },
    {
      name: "Verify Lean 4 proofs and vector freshness",
      if: LEAN_LEG,
      env: { JIG_REQUIRE_LEAN: "1" },
      run: ["bun tools/formal/check-formal.ts --check"],
    },
    {
      name: "Test the proof-dependency checks",
      if: LEAN_LEG,
      env: { JIG_REQUIRE_LEAN: "1", ...RECORDS_ENV },
      run: ["bun run test tools/formal/check-formal.test.ts"],
    },
    {
      name: "Read pinned Quint and Apalache versions",
      if: QUINT_LEGS,
      id: "quint-tools",
      run: ["bun tools/formal/fetch-quint-evaluator.ts --github-outputs"],
    },
    {
      name: "Restore the pinned Quint and Apalache tools",
      if: QUINT_LEGS,
      id: "quint-cache",
      uses: "actions/cache",
      with: {
        path: "~/.quint",
        key: `quint-\${{ runner.os }}-\${{ runner.arch }}-\${{ steps.quint-tools.outputs.quint }}-\${{ steps.quint-tools.outputs.apalache }}`,
        "restore-keys": `quint-\${{ runner.os }}-\${{ runner.arch }}-\n`,
      },
    },
    {
      name: "Fetch the pinned Quint Rust evaluator",
      if: QUINT_LEGS,
      env: {
        QUINT_CACHE_HIT: `\${{ steps.quint-cache.outputs.cache-hit }}`,
      },
      run: ["bun tools/formal/fetch-quint-evaluator.ts"],
    },
    {
      name: "Install the pinned Apalache",
      if: QUINT_LEGS,
      run: [...WITH_JAVA, "bun tools/formal/fetch-apalache.ts"],
    },
    {
      name: "Check the hosted Hub's bounded models",
      if: MODELS_LEG,
      env: { JIG_REQUIRE_APALACHE: "1" },
      run: [
        ...WITH_JAVA,
        "bun tools/formal/check-hub-models.ts",
        "bun tools/formal/generate-hub-storage-traces.ts --verify",
        "bun tools/formal/generate-hub-replay.ts --verify",
      ],
    },
    {
      name: "Test the bounded-model checker against real faults",
      if: FAULTS_LEG,
      env: { JIG_REQUIRE_APALACHE: "1", ...RECORDS_ENV },
      run: [
        ...WITH_JAVA,
        "bun run test --parallel=2 tools/formal/hub-models/run",
      ],
    },
    {
      name: "Upload selection-audit failure records",
      if: `\${{ failure() && (github.event_name == 'pull_request' || github.ref == 'refs/heads/main') }}`,
      uses: "actions/upload-artifact",
      with: {
        // One name per leg: a second upload under one name is refused. The
        // audit downloads by the `selection-audit-results-` prefix.
        name: `selection-audit-results-formal-proofs-\${{ matrix.part }}`,
        path: `\${{ runner.temp }}/selection-audit-results`,
        "if-no-files-found": "ignore",
        "retention-days": 7,
      },
    },
    {
      name: "Upload the model run record and traces",
      if: `\${{ always() && matrix.part == 'models' }}`,
      uses: "actions/upload-artifact",
      with: {
        name: "hub-model-run-record",
        path: ".context/hub-models",
        "include-hidden-files": true,
        "if-no-files-found": "ignore",
        "retention-days": 7,
      },
    },
  ],
};

/** A step without what may change on its own: an action's pinned commit, and
    the comments and indentation of a script. A line after a backslash belongs
    to the command before it, so it stays, also when it is a comment. */
function readable(step: WorkflowStep) {
  const { uses, run, ...rest } = step;
  return {
    ...rest,
    ...(uses === undefined ? {} : { uses: uses.replace(/@[0-9a-f]{40}$/, "") }),
    ...(run === undefined
      ? {}
      : {
          run: run
            .split("\n")
            .map((line) => line.trimStart())
            .filter(
              (line, at, lines) =>
                lines[at - 1]?.endsWith("\\") ||
                (line && !line.startsWith("#")),
            ),
        }),
  };
}

test("the formal proof job splits over one leg per check, and holds each step as written here", async () => {
  const formal = (await gatesJobs())["formal-proofs"];
  // An action named by a tag or a branch keeps its `@`, and so differs.
  expect({ ...formal, steps: formal?.steps?.map(readable) }).toEqual(
    FORMAL_JOB,
  );
});

test("a selected formal proof job must pass, and cannot skip its Lean requirement", async () => {
  const jobs = await gatesJobs();
  const formal = jobs["formal-proofs"];
  const proof = (formal?.steps ?? []).find(
    (step) => step.run === "bun tools/formal/check-formal.ts --check",
  );
  expect(proof?.env?.JIG_REQUIRE_LEAN).toBe("1");
  // The proof-dependency checks compile Lean projects, so the Lean-equipped
  // job runs them and requires the toolchain; the gate set's test legs skip
  // them, where a toolchain that failed to install would otherwise hide.
  const tests = (formal?.steps ?? []).find(
    (step) => step.run === "bun run test tools/formal/check-formal.test.ts",
  );
  expect(tests?.env?.JIG_REQUIRE_LEAN).toBe("1");
  const status = (jobs.gates?.steps ?? []).find((step) =>
    (step.run ?? "").includes("required jobs did not pass"),
  );
  expect(status?.env?.FORMAL_SELECTED).toBe(
    `\${{ needs.areas.outputs.formal_selected == 'true' }}`,
  );
  expect(status?.run).toBeDefined();
  for (const [selected, result, exit] of [
    ["true", "success", 0],
    ["true", "skipped", 1],
    ["false", "skipped", 0],
  ] as const) {
    expectSpawnExit(
      Bun.spawnSync(["bash", "-e", "-c", status?.run ?? ""], {
        env: {
          AREAS: "success",
          GATE_SET: "success",
          DRIVE_PR_SELECTED: "false",
          DRIVE_PR: "skipped",
          PROCEDURES_SELECTED: "false",
          PROCEDURES: "skipped",
          FORMAL_SELECTED: selected,
          FORMAL: result,
          PACKAGES_SELECTED: "false",
          PACKAGES: "skipped",
        },
      }),
      exit,
      `formal selected=${selected}, result=${result}`,
    );
  }
});

test("a selected formal proof job runs the bounded Hub models and cannot skip their Java requirement", async () => {
  const formal = (await gatesJobs())["formal-proofs"];
  const steps = formal?.steps ?? [];
  const models = steps.find((step) =>
    step.run?.includes("bun tools/formal/check-hub-models.ts"),
  );
  expect(models?.env?.JIG_REQUIRE_APALACHE).toBe("1");
  expect(models?.run).toContain("JAVA_HOME_21_X64");
  // No other job compares a fresh Quint run with Lean and the recordings.
  const modelCommands = (models?.run ?? "").split("\n").map((l) => l.trim());
  for (const generator of [
    "generate-hub-storage-traces",
    "generate-hub-replay",
  ])
    expect(modelCommands).toContain(
      `bun tools/formal/${generator}.ts --verify`,
    );
  const tests = steps.find((step) =>
    step.run?.includes("bun run test --parallel=2 tools/formal/hub-models/run"),
  );
  expect(tests?.env?.JIG_REQUIRE_APALACHE).toBe("1");
  // The filter is a path prefix, so it must be that command's own line and
  // must select every real-run suite in the directory: a narrower filter
  // would skip suites while the job stays green.
  const filter = "tools/formal/hub-models/run";
  const commands = (tests?.run ?? "").split("\n").map((line) => line.trim());
  expect(commands).toContain(`bun run test --parallel=2 ${filter}`);
  const suites = readdirSync(join(root, "tools/formal/hub-models")).filter(
    (name) => /^run.*\.test\.ts$/.test(name),
  );
  expect(suites.length).toBeGreaterThan(1);
  for (const suite of suites)
    expect(`tools/formal/hub-models/${suite}`.startsWith(filter)).toBe(true);
});

test("the Quint and Apalache cache keys on pinned tool versions with restore-keys and pre-fetches the evaluator", async () => {
  const formal = (await gatesJobs())["formal-proofs"];
  const steps = formal?.steps ?? [];
  const versionsIdx = steps.findIndex(
    (step) => step.name === "Read pinned Quint and Apalache versions",
  );
  const cacheIdx = steps.findIndex(
    (step) => step.name === "Restore the pinned Quint and Apalache tools",
  );
  const fetchIdx = steps.findIndex(
    (step) => step.name === "Fetch the pinned Quint Rust evaluator",
  );
  const modelsIdx = steps.findIndex((step) =>
    step.run?.includes("bun tools/formal/check-hub-models.ts"),
  );
  expect(versionsIdx).toBeGreaterThanOrEqual(0);
  expect(cacheIdx).toBeGreaterThan(versionsIdx);
  expect(fetchIdx).toBeGreaterThan(cacheIdx);
  expect(modelsIdx).toBeGreaterThan(fetchIdx);

  const versions = steps[versionsIdx];
  expect(versions?.id).toBe("quint-tools");
  expect(versions?.run).toBe(
    "bun tools/formal/fetch-quint-evaluator.ts --github-outputs",
  );

  const cache = steps[cacheIdx];
  expect(cache?.id).toBe("quint-cache");
  expect(cache?.with?.path).toBe("~/.quint");
  expect(cache?.with?.key).toBe(
    `quint-\${{ runner.os }}-\${{ runner.arch }}-\${{ steps.quint-tools.outputs.quint }}-\${{ steps.quint-tools.outputs.apalache }}`,
  );
  expect(String(cache?.with?.["restore-keys"] ?? "").trim()).toBe(
    `quint-\${{ runner.os }}-\${{ runner.arch }}-`,
  );

  const fetcher = steps[fetchIdx];
  expect(fetcher?.run).toBe("bun tools/formal/fetch-quint-evaluator.ts");
  expect(fetcher?.env?.QUINT_CACHE_HIT).toBe(
    `\${{ steps.quint-cache.outputs.cache-hit }}`,
  );
});

test("the model run record is uploaded from its hidden directory", async () => {
  const upload = ((await gatesJobs())["formal-proofs"]?.steps ?? []).find(
    (step) => step.with?.name === "hub-model-run-record",
  );
  // Only this leg writes the record, and it is kept when a check fails.
  expect(upload?.if).toBe(`\${{ always() && matrix.part == 'models' }}`);
  expect(upload?.with?.path).toBe(".context/hub-models");
  // The uploader skips a dot-prefixed directory unless told to include it.
  expect(upload?.with?.["include-hidden-files"]).toBe(true);
});

test("the formal area covers every document the Hub model checker reads", async () => {
  const { load } = await import("js-yaml");
  const catalog = load(
    readFileSync(join(root, ".config/change-areas.yaml"), "utf8"),
  ) as { areas: Record<string, { paths: string[] }> };
  const paths = catalog.areas.formal?.paths ?? [];
  // A change to only the chapter, the catalogs or the matrix must still run
  // the static check that compares the index against them.
  expect(paths).toContain("design/hub-verification.md");
  expect(paths).toContain("design/hub-protocol/**");
});

test("a change to a helper the Hub model checker runs on selects the formal area", async () => {
  const { resolveAreas, readCatalog } = await import("./change-areas.ts");
  const doc = readCatalog(join(root, ".config/change-areas.yaml")) as {
    areas: Parameters<typeof resolveAreas>[1];
  };
  for (const path of [
    "tools/packages/child.ts",
    "lib/tree-root.ts",
    "lib/bounded-shell.ts",
    "lib/cli.ts",
    "plugin/shared/guards.ts",
    "plugin/shared/outcome.ts",
    "plugin/shared/errors.ts",
    "plugin/shared/log.ts",
    "plugin/shared/dropped.ts",
    "plugin/shared/time.ts",
    "design/hub-protocol/verification-matrix.md",
  ])
    expect(resolveAreas([path], doc.areas).areas, path).toContain("formal");
});

type Areas = Record<string, { paths: string[]; impliedBy: string[] }>;

async function catalogAreas(): Promise<Areas> {
  const { load } = await import("js-yaml");
  return (
    load(readFileSync(join(root, ".config/change-areas.yaml"), "utf8")) as {
      areas: Areas;
    }
  ).areas;
}

/** Local Bun entry points from every command the proof job runs. */
function proofEntries(
  steps: WorkflowStep[],
  tracked: string[],
  tests: string[],
): string[] {
  const commands = steps.filter((step) => step.run !== undefined);
  const setup = commands.filter((step) => !/^\s*bun /m.test(step.run ?? ""));
  expect(setup.map((step) => step.name)).toEqual([
    "Fetch pinned Lean 4 toolchain",
  ]);
  return commands.flatMap((step) =>
    (step.run ?? "").split("\n").flatMap((line) => {
      const command = line.trim();
      if (!command.startsWith("bun ")) return [];
      const args = command.split(/\s+/).slice(1);
      if (command === "bun install --frozen-lockfile --ignore-scripts")
        return [];
      if (args[0] === "run" && args[1] === "test") {
        const filters = args.slice(2).filter((arg) => !arg.startsWith("-"));
        expect(filters.length).toBeGreaterThan(0);
        return filters.flatMap((filter) => {
          const matching = tests.filter((file) => file.startsWith(filter));
          expect(matching.length, command).toBeGreaterThan(0);
          return matching;
        });
      }
      const entry = args[0] as string;
      expect(tracked, command).toContain(entry);
      return [entry];
    }),
  );
}

test("the formal-proofs area holds every file the job's checks import, and only proof obligations imply it", async () => {
  const { resolveAreas, readCatalog } = await import("./change-areas.ts");
  const areas = await catalogAreas();
  // A change that may retire a test runs the compiled check with Lean.
  expect(areas["formal-proofs"]?.impliedBy).toEqual(["proof-obligations"]);
  for (const [id, area] of Object.entries(areas))
    expect(area.impliedBy, id).not.toContain("formal-proofs");
  const doc = readCatalog(join(root, ".config/change-areas.yaml")) as {
    areas: Parameters<typeof resolveAreas>[1];
  };
  const tree = workingTree(root);
  const tracked = tree.files();
  const startup = testStartupFiles(tracked, tree.read);
  expect(startup).toBeDefined();
  const formal = (await gatesJobs())["formal-proofs"];
  const entries = proofEntries(
    formal?.steps ?? [],
    tracked,
    runnableTests(tracked, tree.read),
  );
  const files = [
    ...importClosure(tree, [...entries, ...(startup ?? [])]),
    "package.json",
    "bun.lock",
    "mise.toml",
    "biome.json",
    ".github/workflows/gates.yml",
    "formal/hub/index.json",
    "formal/quint-evaluator.json",
    "formal/lean-toolchain",
    "design/hub-verification.md",
    "design/hub-protocol/verification-matrix.md",
  ];
  for (const file of files)
    expect(resolveAreas([file], doc.areas).seedAreas, file).toContain(
      "formal-proofs",
    );
});

test("a change only the formal area's own tests read leaves the formal proof job out", async () => {
  const doc = validDocument(root);
  const tree = workingTree(root);
  const plan = planChange(
    ["packages/harness/src/skills/drive-pr/drive-status.ts"],
    doc,
    tree.files(),
    tree.read,
  );
  expect(plan.areas).toContain("formal");
  expect(plan.areas).not.toContain("formal-proofs");
  expect(
    plan.matrix.include.some((leg) =>
      leg.paths?.split(" ").includes("./tools/formal/"),
    ),
  ).toBe(true);
  expect(
    planChange(["formal/JigFormal.lean"], doc, tree.files(), tree.read).areas,
  ).toContain("formal-proofs");
});

test("a test-only change that may retire a test selects the formal proof job", () => {
  const doc = validDocument(root);
  const tree = workingTree(root);
  for (const file of [
    "scripts/validation-plan.test.ts",
    "design/example_spec.mjs",
    "formal/lakefile.toml",
  ]) {
    const plan = planChange([file], doc, tree.files(), tree.read);
    expect(plan.areas, file).toContain("proof-obligations");
    expect(plan.areas, file).toContain("formal-proofs");
  }
});
