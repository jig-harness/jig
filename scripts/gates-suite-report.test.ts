import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { readYaml, workflowFiles } from "../lib/workflows.ts";

const root = resolve(import.meta.dir, "..");

/** A step allowed to run `bun test` directly: the one step of that name in
 * that job of that workflow file, running exactly the pinned command under
 * the pinned shell (none declared on the step, the job's or the workflow's
 * `defaults.run` when `shell` is absent), with the reason it cannot go through
 * the reporting runner. A renamed, duplicated or changed step leaves the
 * exemption stale and its command reported. */
type Exemption = {
  workflow: string;
  job: string;
  step: string;
  run: string;
  shell?: string;
  reason: string;
};

const rawBunTestExemptions: readonly Exemption[] = [
  {
    workflow: "external-preconditions.yml",
    job: "observe",
    step: "Test the observer before it maintains an issue",
    run: "bun test modules/M10-environments-deploy/reference/external-preconditions/ scripts/check-external-preconditions.test.ts",
    reason:
      "a scheduled observer that installs nothing and runs no `bun run generate`, " +
      "so the reporting runner cannot start there; it tests itself before it " +
      "writes an issue, and the gates' whole suite runs the same files " +
      "through the runner on every change to them (#4569)",
  },
];

type StepRecord = {
  workflow: string;
  job: string;
  step: string | undefined;
  at: number;
  run: string;
  shell: string | undefined;
  /** The shell the step runs under as declared: its own, else its job's or
   * its workflow's `defaults.run.shell`; undefined when none is declared. */
  effectiveShell: string | undefined;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === "string";

/** `defaults.run.shell` of a workflow or job; null when it is not text. */
function defaultShell(
  owner: Record<string, unknown>,
): string | undefined | null {
  const run = isRecord(owner.defaults) ? owner.defaults.run : undefined;
  const shell = isRecord(run) ? run.shell : undefined;
  if (owner.defaults !== undefined && !isRecord(owner.defaults)) return null;
  if (run !== undefined && !isRecord(run)) return null;
  return isText(shell) ? shell : null;
}

/** The steps of one job. A reusable-workflow call (`uses`, no `steps`) has
 * none; any other job without a steps list is a problem. */
function jobSteps(
  workflow: string,
  job: string,
  body: unknown,
  workflowShell: string | undefined,
): { steps: StepRecord[]; problems: string[] } {
  const where = `${workflow} job ${job}`;
  if (!isRecord(body))
    return { steps: [], problems: [`${where}: not a mapping`] };
  const list = "uses" in body && !("steps" in body) ? [] : body.steps;
  const jobShell = defaultShell(body);
  if (!Array.isArray(list) || jobShell === null)
    return {
      steps: [],
      problems: [`${where}: no steps list, or defaults.run.shell is not text`],
    };
  const steps: StepRecord[] = [];
  const problems: string[] = [];
  list.forEach((step: unknown, index) => {
    if (
      isRecord(step) &&
      isText(step.name) &&
      isText(step.run) &&
      isText(step.shell)
    )
      steps.push({
        workflow,
        job,
        step: step.name,
        at: index + 1,
        run: step.run ?? "",
        shell: step.shell,
        effectiveShell: step.shell ?? jobShell ?? workflowShell,
      });
    else
      problems.push(
        `${where} step ${index + 1}: name, run and shell must be text`,
      );
  });
  return { steps, problems };
}

/** Every step of one parsed workflow file; a document, job or step of another
 * shape is a problem rather than a step with no command. */
function workflowSteps(
  workflow: string,
  doc: unknown,
): { steps: StepRecord[]; problems: string[] } {
  const workflowShell = isRecord(doc) ? defaultShell(doc) : null;
  if (!isRecord(doc) || !isRecord(doc.jobs) || workflowShell === null)
    return {
      steps: [],
      problems: [
        `${workflow}: no jobs mapping, or defaults.run.shell is not text`,
      ],
    };
  const read = Object.entries(doc.jobs).map(([job, body]) =>
    jobSteps(workflow, job, body, workflowShell),
  );
  return {
    steps: read.flatMap((r) => r.steps),
    problems: read.flatMap((r) => r.problems),
  };
}

/** The steps the exemptions hold, and a problem for every exemption that does
 * not name exactly one step running its pinned command; an exemption whose
 * file could not be read is left to that file's own problem. */
function heldSteps(
  steps: readonly StepRecord[],
  unread: ReadonlySet<string>,
  exemptions: readonly Exemption[],
): { held: Set<StepRecord>; stale: string[] } {
  const held = new Set<StepRecord>();
  const stale: string[] = [];
  for (const e of exemptions) {
    if (unread.has(e.workflow)) continue;
    const named = steps.filter(
      (s) => s.workflow === e.workflow && s.job === e.job && s.step === e.step,
    );
    const [only] = named;
    if (
      named.length === 1 &&
      only?.run === e.run &&
      only.effectiveShell === e.shell
    )
      held.add(only);
    else
      stale.push(
        `stale exemption: ${e.workflow} job ${e.job} step "${e.step}" is not one step running its pinned command`,
      );
  }
  return { held, stale };
}

/** Every stale exemption, then every step in `dir`'s workflow files that runs
 * `bun test` directly and no exemption holds. */
function rawBunTestProblems(
  dir: string,
  exemptions: readonly Exemption[],
): string[] {
  const listing = workflowFiles(dir);
  if (!("files" in listing))
    return ["error" in listing ? listing.error : `no workflow folder: ${dir}`];
  const problems: string[] = [];
  const steps: StepRecord[] = [];
  const unread = new Set<string>();
  for (const path of listing.files) {
    const file = readYaml(path);
    if ("error" in file) {
      problems.push(file.error);
      unread.add(basename(path));
      continue;
    }
    const read = workflowSteps(basename(path), file.doc);
    problems.push(...read.problems);
    steps.push(...read.steps);
  }
  const { held, stale } = heldSteps(steps, unread, exemptions);
  problems.push(...stale);
  for (const s of steps)
    if (!held.has(s) && usesRawBunTest(s.run, s.shell))
      problems.push(
        `${s.workflow} job ${s.job} step "${s.step ?? s.at}" runs bun test directly`,
      );
  return problems;
}

// The effective shell depends on step, job and workflow defaults and on the
// runner's platform (a Windows step with no shell runs PowerShell), so a step
// that declares none is scanned under every escape character that could apply.
function usesRawBunTest(command: string, shell?: string): boolean {
  const escapes =
    shell === undefined
      ? ["\\", "`"]
      : [shell === "pwsh" || shell === "powershell" ? "`" : "\\"];
  return escapes.some((escapeChar) => scansRawBunTest(command, escapeChar));
}

function scansRawBunTest(command: string, escapeChar: string): boolean {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = "";
  let quote: "'" | '"' | null = null;
  let comment = false;
  // PowerShell escapes with a backtick and reads a backslash literally,
  // everything else the reverse.
  const finishWord = () => {
    if (word) words.push(word);
    word = "";
  };
  const finishCommand = () => {
    finishWord();
    if (words.length) commands.push(words);
    words = [];
  };

  for (let index = 0; index < command.length; index++) {
    const character = command[index] ?? "";
    const next = command[index + 1];
    if (comment) {
      if (character === "\n") {
        comment = false;
        finishCommand();
      }
      continue;
    }
    if (quote) {
      if (character === quote) quote = null;
      else if (
        character === escapeChar &&
        quote === '"' &&
        next !== undefined
      ) {
        word += next;
        index++;
      } else word += character;
      continue;
    }
    if (character === escapeChar) {
      if (next === "\n") {
        index++;
        continue;
      }
      const escaped = command[++index];
      if (escaped) word += escaped;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (character === "#" && !word) {
      comment = true;
      continue;
    }
    if (/\s/.test(character)) {
      finishWord();
      if (character === "\n") finishCommand();
      continue;
    }
    if (
      character === ";" ||
      character === "|" ||
      character === "&" ||
      character === "(" ||
      character === ")"
    ) {
      finishCommand();
      if (next === character) index++;
      continue;
    }
    word += character;
  }
  finishCommand();

  // Conservative on purpose: any `bun` word, wherever shell grammar puts it
  // (after `then`, `env -u X`, `command`, `!`, a path), that reaches `test`
  // through its options counts. A harmless printed example in a here-document
  // is rewritten rather than taught to this scanner.
  const bunOptionsWithValue = new Set(["--cwd", "--preload", "-r"]);
  return commands.some((tokens) =>
    tokens.some((token, start) => {
      if (token.split("/").pop() !== "bun") return false;
      let next = start + 1;
      while (tokens[next]?.startsWith("-")) {
        if (bunOptionsWithValue.has(tokens[next] ?? "")) next++;
        next++;
      }
      return tokens[next] === "test";
    }),
  );
}

test("every CI suite uses the reporting runner and its executed-test check", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  expect(pkg.scripts.test).toBe("bun run generate && bun scripts/test.ts");
  const runner = readFileSync(join(root, "scripts/test.ts"), "utf8");
  expect(runner).toContain('"--reporter=junit"');
  expect(runner).toContain("`--reporter-outfile=$" + "{report}`");
  expect(runner).toContain("readReportInput(report)");
  expect(runner).toContain("checkReports([input])");
  // Direct Bun test commands bypass the fresh report and the tripwire, in
  // every workflow file, not only the gates'. The suite contracts in
  // gates.test.ts pin selections and complete shard sets.
  expect(
    rawBunTestProblems(join(root, ".github/workflows"), rawBunTestExemptions),
  ).toEqual([]);
  for (const exemption of rawBunTestExemptions)
    expect(exemption.reason.trim()).not.toBe("");
});

test("the raw-Bun scan reads every workflow file and fails a stale exemption", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-suite-report-"));
  try {
    // JSON strings are YAML double-quoted scalars, so any text fits.
    const write = (file: string, job: string, ...steps: [string, string][]) =>
      writeFileSync(
        join(dir, file),
        `jobs:\n  ${job}:\n    steps:\n${steps
          .map(
            ([name, run]) =>
              `      - name: ${JSON.stringify(name)}\n        run: ${JSON.stringify(run)}\n`,
          )
          .join("")}`,
      );
    const exemption: Exemption = {
      workflow: "observer.yaml",
      job: "observe",
      step: "Self-test",
      run: "bun test ./observer/",
      reason: "fixture",
    };
    const stale =
      'stale exemption: observer.yaml job observe step "Self-test" is not one step running its pinned command';
    const observerRaw =
      'observer.yaml job observe step "Self-test" runs bun test directly';
    write("website.yml", "build", ["Test", "bun test ./website/"]);
    write("observer.yaml", "observe", ["Self-test", "bun test ./observer/"]);
    expect(rawBunTestProblems(dir, [exemption])).toEqual([
      'website.yml job build step "Test" runs bun test directly',
    ]);
    write("website.yml", "build", ["Self-test", "bun test ./observer/"]);
    // The exemption holds its own workflow and job only.
    expect(
      rawBunTestProblems(dir, [{ ...exemption, workflow: "website.yml" }]),
    ).toEqual([
      'stale exemption: website.yml job observe step "Self-test" is not one step running its pinned command',
      observerRaw,
      'website.yml job build step "Self-test" runs bun test directly',
    ]);
    write("website.yml", "build", ["Test", "bun run test ./website/"]);
    // A second step of the same name, a command added to the step, a step
    // that only prints the old command, and a renamed step each leave the
    // exemption stale and report what runs.
    write(
      "observer.yaml",
      "observe",
      ["Self-test", "bun test ./observer/"],
      ["Self-test", "bun test ./elsewhere/"],
    );
    expect(rawBunTestProblems(dir, [exemption])).toEqual([
      stale,
      observerRaw,
      observerRaw,
    ]);
    write("observer.yaml", "observe", [
      "Self-test",
      "bun test ./observer/\nbun test ./elsewhere/",
    ]);
    expect(rawBunTestProblems(dir, [exemption])).toEqual([stale, observerRaw]);
    write("observer.yaml", "observe", [
      "Self-test",
      "bun run test ./observer/\necho bun test ./observer/",
    ]);
    expect(rawBunTestProblems(dir, [exemption])[0]).toBe(stale);
    write("observer.yaml", "observe", [
      "Self-test of the observer",
      "bun test ./observer/",
    ]);
    expect(rawBunTestProblems(dir, [exemption])).toEqual([
      stale,
      'observer.yaml job observe step "Self-test of the observer" runs bun test directly',
    ]);
    // A document, job or step of another shape is reported, not passed.
    writeFileSync(join(dir, "observer.yaml"), "");
    expect(rawBunTestProblems(dir, [])).toEqual([
      "observer.yaml: no jobs mapping, or defaults.run.shell is not text",
    ]);
    writeFileSync(
      join(dir, "observer.yaml"),
      "jobs:\n  observe:\n    steps:\n      - run: 1\n  other: 2\n",
    );
    expect(rawBunTestProblems(dir, [])).toEqual([
      "observer.yaml job observe step 1: name, run and shell must be text",
      "observer.yaml job other: not a mapping",
    ]);
    // Only a reusable-workflow call may have no steps.
    writeFileSync(
      join(dir, "observer.yaml"),
      "jobs:\n  call:\n    uses: ./.github/workflows/x.yml\n  bare:\n    runs-on: x\n  empty:\n    steps:\n",
    );
    expect(rawBunTestProblems(dir, [])).toEqual([
      "observer.yaml job bare: no steps list, or defaults.run.shell is not text",
      "observer.yaml job empty: no steps list, or defaults.run.shell is not text",
    ]);
    // A shell declared on the step, its job or its workflow can run more
    // than the pinned command, so it leaves the exemption stale.
    const step =
      '      - name: Self-test\n        run: "bun test ./observer/"\n';
    for (const text of [
      `jobs:\n  observe:\n    steps:\n${step}        shell: "bash -c 'bun test ./elsewhere/; bash {0}'"\n`,
      `jobs:\n  observe:\n    defaults:\n      run:\n        shell: sh\n    steps:\n${step}`,
      `defaults:\n  run:\n    shell: sh\njobs:\n  observe:\n    steps:\n${step}`,
    ]) {
      writeFileSync(join(dir, "observer.yaml"), text);
      expect(rawBunTestProblems(dir, [exemption])).toEqual([
        stale,
        observerRaw,
      ]);
      expect(
        rawBunTestProblems(dir, [{ ...exemption, shell: "nothing" }]),
      ).toEqual([
        'stale exemption: observer.yaml job observe step "Self-test" is not one step running its pinned command',
        observerRaw,
      ]);
    }
    writeFileSync(
      join(dir, "observer.yaml"),
      `defaults:\n  run:\n    shell: sh\njobs:\n  observe:\n    steps:\n${step}`,
    );
    expect(rawBunTestProblems(dir, [{ ...exemption, shell: "sh" }])).toEqual(
      [],
    );
    // A file that cannot be read is reported once, not also as stale.
    writeFileSync(join(dir, "observer.yaml"), "jobs: [\n");
    const unreadable = rawBunTestProblems(dir, [exemption]);
    expect(unreadable).toHaveLength(1);
    expect(unreadable[0]).toStartWith("cannot parse");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the suite-runner contract rejects raw Bun spellings", () => {
  for (const command of [
    "bun test scripts/gates.test.ts",
    "bun  test scripts/gates.test.ts",
    "bun --no-env-file test scripts/gates.test.ts",
    "bun --cwd . test scripts/gates.test.ts",
    "if true; then bun test scripts/gates.test.ts; fi",
    "env CI=1 bun test scripts/gates.test.ts",
    "bun --preload ./setup.ts test scripts/gates.test.ts",
    "bun -r ./setup.ts test scripts/gates.test.ts",
    "echo 'C:\\\\'\nbun test scripts/gates.test.ts",
    'bun --cwd "my repo" test scripts/gates.test.ts',
    "CI=1 bun test scripts/gates.test.ts",
    '"bun" test scripts/gates.test.ts',
    ["bun", "test scripts/gates.test.ts"].join(" \\\n"),
    "bun run check\nbun test scripts/gates.test.ts",
    "bun run check | bun test scripts/gates.test.ts",
    "while bun test ./website/; do break; done",
    "! bun test ./website/",
    "(bun test ./website/)",
    "command bun test ./website/",
    "/usr/local/bin/bun test ./website/",
    "env -u CI bun test ./website/",
    "env --unset CI bun test ./website/",
  ])
    expect(usesRawBunTest(command)).toBeTrue();
  for (const command of [
    "bun run test scripts/gates.test.ts",
    "bun --no-env-file run test scripts/gates.test.ts",
    "bun --cwd=. run test scripts/gates.test.ts",
    "# bun run test scripts/gates.test.ts\nbun run check",
    'echo "documentation; bun test scripts/gates.test.ts"',
    'echo "documentation & bun test scripts/gates.test.ts"',
    "# documentation; bun test scripts/gates.test.ts",
  ])
    expect(usesRawBunTest(command)).toBeFalse();
  // A backslash-escaped quote is only known to be one under a declared POSIX
  // shell; an undeclared shell is also read as PowerShell and flags it.
  const escapedQuote = 'echo "quoted \\"; bun test ./website/"; echo ok';
  expect(usesRawBunTest(escapedQuote, "bash")).toBeFalse();
  expect(usesRawBunTest(escapedQuote)).toBeTrue();
  for (const shell of [undefined, "pwsh", "powershell"]) {
    expect(
      usesRawBunTest("bun `\ntest scripts/gates.test.ts", shell),
    ).toBeTrue();
    expect(
      usesRawBunTest('Write-Output "C:\\"\nbun test ./website/', shell),
    ).toBeTrue();
    // Only a declared shell settles which escape character reads the quote.
    expect(
      usesRawBunTest('Write-Output "a`"; bun test ./website/"', shell),
    ).toBe(shell === undefined);
  }
});
