import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { readYaml, workflowFiles } from "../lib/workflows.ts";

const root = resolve(import.meta.dir, "..");

/** A step allowed to run `bun test` directly, named by workflow file, job and
 * step name, with the reason it cannot go through the reporting runner. */
type Exemption = {
  workflow: string;
  job: string;
  step: string;
  reason: string;
};

const rawBunTestExemptions: readonly Exemption[] = [
  {
    workflow: "external-preconditions.yml",
    job: "observe",
    step: "Test the observer before it maintains an issue",
    reason:
      "a scheduled observer that installs nothing and runs no `bun run generate`, " +
      "so the reporting runner cannot start there; it tests itself before it " +
      "writes an issue, and the gates' whole suite runs the same files " +
      "through the runner on every change to them (#4569)",
  },
];

type Step = { name?: string; run?: string; shell?: string };
type Workflow = { jobs?: Record<string, { steps?: Step[] } | null> } | null;
type RawStep = {
  workflow: string;
  job: string;
  step: string | undefined;
  at: number;
};

/** The steps of one workflow file that run `bun test` directly. */
function rawBunTestSteps(workflow: string, doc: Workflow): RawStep[] {
  return Object.entries(doc?.jobs ?? {}).flatMap(([job, body]) =>
    (body?.steps ?? []).flatMap((step, index) =>
      usesRawBunTest(step.run ?? "", step.shell)
        ? [{ workflow, job, step: step.name, at: index + 1 }]
        : [],
    ),
  );
}

/** Every step in `dir`'s workflow files that runs `bun test` directly and no
 * exemption names, then every exemption whose step runs no such command any
 * more, so an exemption cannot outlive its step. */
function rawBunTestProblems(
  dir: string,
  exemptions: readonly Exemption[],
): string[] {
  const listing = workflowFiles(dir);
  if (!("files" in listing))
    return ["error" in listing ? listing.error : `no workflow folder: ${dir}`];
  const problems: string[] = [];
  const raw: RawStep[] = [];
  for (const path of listing.files) {
    const file = readYaml(path);
    if ("error" in file) problems.push(file.error);
    else raw.push(...rawBunTestSteps(basename(path), file.doc as Workflow));
  }
  const names = (s: RawStep | Exemption) => (e: RawStep | Exemption) =>
    e.workflow === s.workflow && e.job === s.job && e.step === s.step;
  for (const s of raw)
    if (!exemptions.some(names(s)))
      problems.push(
        `${s.workflow} job ${s.job} step "${s.step ?? s.at}" runs bun test directly`,
      );
  for (const e of exemptions)
    if (!raw.some(names(e)))
      problems.push(
        `stale exemption: ${e.workflow} job ${e.job} step "${e.step}" runs no bun test directly`,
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
    const workflow = (job: string, step: string, run: string) =>
      `jobs:\n  ${job}:\n    steps:\n      - name: ${step}\n        run: ${run}\n`;
    const exemption: Exemption = {
      workflow: "observer.yaml",
      job: "observe",
      step: "Self-test",
      reason: "fixture",
    };
    writeFileSync(
      join(dir, "website.yml"),
      workflow("build", "Test", "bun test ./website/"),
    );
    writeFileSync(
      join(dir, "observer.yaml"),
      workflow("observe", "Self-test", "bun test ./observer/"),
    );
    expect(rawBunTestProblems(dir, [exemption])).toEqual([
      'website.yml job build step "Test" runs bun test directly',
    ]);
    // The exemption holds its own job only.
    writeFileSync(
      join(dir, "website.yml"),
      workflow("build", "Self-test", "bun test ./website/"),
    );
    expect(
      rawBunTestProblems(dir, [{ ...exemption, workflow: "website.yml" }]),
    ).toEqual([
      'observer.yaml job observe step "Self-test" runs bun test directly',
      'website.yml job build step "Self-test" runs bun test directly',
      'stale exemption: website.yml job observe step "Self-test" runs no bun test directly',
    ]);
    // A renamed step, or one that goes through the runner, leaves its
    // exemption stale.
    writeFileSync(
      join(dir, "website.yml"),
      workflow("build", "Test", "bun run test ./website/"),
    );
    writeFileSync(
      join(dir, "observer.yaml"),
      workflow("observe", "Self-test of the observer", "bun test ./observer/"),
    );
    expect(rawBunTestProblems(dir, [exemption])).toEqual([
      'observer.yaml job observe step "Self-test of the observer" runs bun test directly',
      'stale exemption: observer.yaml job observe step "Self-test" runs no bun test directly',
    ]);
    writeFileSync(
      join(dir, "observer.yaml"),
      workflow("observe", "Self-test", "bun run test ./observer/"),
    );
    expect(rawBunTestProblems(dir, [exemption])).toEqual([
      'stale exemption: observer.yaml job observe step "Self-test" runs no bun test directly',
    ]);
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
