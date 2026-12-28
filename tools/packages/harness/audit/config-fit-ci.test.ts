/**
 * Tests for CI workflow reading, run-block environment tracking, quote
 * preservation, and gate-to-CI comparison in `config-fit` and `detect`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  commandProblems,
  type FitReport,
} from "../../../../packages/harness/src/skills/audit/config-fit.ts";
import { cleanEnv, runScript, scratchRepo } from "./helpers.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const dir = scratchRepo(files);
  dirs.push(dir);
  return dir;
}

function fitIn(dir: string, args: string[] = ["--offline"]): FitReport {
  const { code, out, err } = runScript(
    "config-fit.ts",
    [...args, "--json"],
    dir,
    cleanEnv(),
  );
  if (code === 2) throw new Error(`config-fit exited 2: ${err}`);
  return JSON.parse(out) as FitReport;
}

function runFit(files: Record<string, string>): FitReport {
  return fitIn(repo(files));
}

function gateSuggestion(workflow: string, extra: Record<string, string> = {}) {
  const dir = repo({
    "package.json": '{"scripts":{"test":"true"}}',
    "scripts/gates.sh": "#!/bin/sh\ntrue\n",
    ".github/workflows/ci.yml": workflow,
    ...extra,
  });
  chmodSync(join(dir, "scripts/gates.sh"), 0o755);
  return fitIn(dir).suggestions.find((s) => s.field === "gates.command");
}

function runBlock(lines: string): string {
  return `on: pull_request\njobs:\n  gates:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n${lines}`;
}

describe("CI workflow structure and error sanitization", () => {
  test("read and parse failures omit checkout paths and raw YAML tags", () => {
    // Missing tracked workflow from working tree exercises the read-failure path.
    const dir = repo({
      ".config/jig.yaml": 'gates:\n  command: "bun test"\n',
      "package.json": "{}",
      ".github/workflows/broken.yml":
        "on: pull_request\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bun test\n",
    });
    rmSync(join(dir, ".github/workflows/broken.yml"));
    const readFindings = fitIn(dir).findings.filter((f) =>
      f.id.endsWith("gates.command:ci"),
    );
    expect(readFindings).toMatchObject([
      {
        id: "unchecked:gates.command:ci",
        severity: "info",
        message: expect.stringContaining(
          ".github/workflows/broken.yml could not be read (ENOENT)",
        ),
      },
    ]);
    expect(readFindings[0]?.message).not.toContain(dir);

    // Unknown YAML tag must not leak the tag name into public finding messages.
    const parseFindings = runFit({
      ".config/jig.yaml": 'gates:\n  command: "bun test"\n',
      "package.json": "{}",
      ".github/workflows/broken.yml":
        "on: pull_request\njobs: !secret-tag-leak {}\n",
    }).findings.filter((f) => f.id.endsWith("gates.command:ci"));
    expect(parseFindings).toMatchObject([
      {
        id: "unchecked:gates.command:ci",
        severity: "info",
        message: expect.stringContaining(
          ".github/workflows/broken.yml could not be parsed (line 2",
        ),
      },
    ]);
    expect(parseFindings[0]?.message).not.toContain("secret-tag-leak");
  });

  test("malformed YAML, empty jobs, missing or empty steps, and malformed steps are reported unchecked", () => {
    for (const workflow of [
      "on: [pull_request\njobs:\n",
      "on: pull_request\njobs: [not-a-mapping]\n",
      "on: pull_request\njobs: {}\n",
      "on: pull_request\njobs:\n  ci: not-a-mapping\n",
      "on: pull_request\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps: not-a-list\n",
      "on: pull_request\njobs:\n  ci:\n    runs-on: ubuntu-latest\n",
      "on: pull_request\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps: []\n",
      "on: pull_request\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - run: 123\n",
      "on: pull_request\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - run: null\n",
      "on: pull_request\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - name: neither-run-nor-uses\n",
      "on: pull_request\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ''\n",
    ]) {
      const findings = runFit({
        ".config/jig.yaml": 'gates:\n  command: "bun test"\n',
        "package.json": "{}",
        ".github/workflows/broken.yml": workflow,
      }).findings.filter((f) => f.id.endsWith("gates.command:ci"));
      expect(findings).toMatchObject([
        {
          id: "unchecked:gates.command:ci",
          severity: "info",
          message: expect.stringContaining(".github/workflows/broken.yml"),
        },
      ]);
    }
  });

  test("reusable workflow calls and valid action steps are not marked malformed", () => {
    const findings = runFit({
      ".config/jig.yaml": 'gates:\n  command: "bun test"\n',
      "package.json": "{}",
      ".github/workflows/ci.yml": `on: pull_request
jobs:
  reusable:
    uses: ./.github/workflows/shared.yml
  ci:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: bun test
`,
    }).findings.filter((f) => f.id.endsWith("gates.command:ci"));
    expect(findings).toEqual([]);
    // Matching inline assignment on gates.command covers the CI invocation.
    const matched = runFit({
      ".config/jig.yaml":
        'gates:\n  command: "CHECK_SCOPE=all ./scripts/gates.sh"\n',
      "scripts/gates.sh": "#!/bin/sh\ntrue\n",
      ".github/workflows/ci.yml":
        "on: pull_request\njobs:\n  gates:\n    runs-on: ubuntu-latest\n    steps:\n      - run: CHECK_SCOPE=all ./scripts/gates.sh\n",
    }).findings.filter((f) => f.id.endsWith("gates.command:ci"));
    expect(matched).toEqual([]);
  });
});

describe("shell run-block environment tracking and quote preservation", () => {
  test("same-line and multi-line export ordering decides whether gate is settled", () => {
    expect(
      gateSuggestion(
        runBlock(
          "          ./scripts/gates.sh --all; export CHECK_SCOPE=all\n",
        ),
      )?.value,
    ).toBe("./scripts/gates.sh --all");
    expect(
      gateSuggestion(
        runBlock(
          "          ./scripts/gates.sh --all\n          export CHECK_SCOPE=all\n",
        ),
      )?.value,
    ).toBe("./scripts/gates.sh --all");

    for (const lines of [
      "          export CHECK_SCOPE=all; ./scripts/gates.sh --all\n",
      "          export CHECK_SCOPE=all\n          ./scripts/gates.sh --all\n",
    ])
      expect(gateSuggestion(runBlock(lines))).toMatchObject({
        value: "./scripts/gates.sh",
        evidence: expect.stringContaining(
          "; CI runs it as `./scripts/gates.sh --all` with CHECK_SCOPE set",
        ),
      });
  });

  test("export inside a pipeline does not leak to following commands", () => {
    expect(
      gateSuggestion(
        runBlock(
          "          export CHECK_SCOPE=all | cat\n          ./scripts/gates.sh --all\n",
        ),
      )?.value,
    ).toBe("./scripts/gates.sh --all");
  });

  test("shell variables are tracked separately from exported variables", () => {
    // Unexported shell assignment does not affect child commands without expansion.
    expect(
      gateSuggestion(
        runBlock(
          "          CHECK_SCOPE=all\n          ./scripts/gates.sh --all\n",
        ),
      )?.value,
    ).toBe("./scripts/gates.sh --all");

    // Exporting a previously assigned shell variable makes it visible to child commands.
    expect(
      gateSuggestion(
        runBlock(
          "          CHECK_SCOPE=all\n          export CHECK_SCOPE\n          ./scripts/gates.sh --all\n",
        ),
      ),
    ).toMatchObject({
      value: "./scripts/gates.sh",
      evidence: expect.stringContaining(
        "; CI runs it as `./scripts/gates.sh --all` with CHECK_SCOPE set",
      ),
    });
  });

  test("unset and export -n clear previously exported variables", () => {
    for (const clear of ["unset CHECK_SCOPE", "export -n CHECK_SCOPE"]) {
      expect(
        gateSuggestion(
          runBlock(
            `          export CHECK_SCOPE=all\n          ${clear}\n          ./scripts/gates.sh --all\n`,
          ),
        )?.value,
      ).toBe("./scripts/gates.sh --all");
    }
  });

  test("command/builtin export dispatch and += append assignments are tracked", () => {
    for (const lines of [
      "          command export CHECK_SCOPE=all\n          ./scripts/gates.sh --all\n",
      "          builtin export CHECK_SCOPE=all\n          ./scripts/gates.sh --all\n",
      "          export CHECK_SCOPE+=all\n          ./scripts/gates.sh --all\n",
    ]) {
      expect(gateSuggestion(runBlock(lines))).toMatchObject({
        value: "./scripts/gates.sh",
        evidence: expect.stringContaining(
          "; CI runs it as `./scripts/gates.sh --all` with CHECK_SCOPE set",
        ),
      });
    }
    expect(
      gateSuggestion(
        runBlock("          CHECK_SCOPE+=all ./scripts/gates.sh --all\n"),
      ),
    ).toMatchObject({
      value: "./scripts/gates.sh",
      evidence: expect.stringContaining(
        "; CI runs it as `CHECK_SCOPE+=all ./scripts/gates.sh --all`",
      ),
    });
  });

  test("multiline quoted spans containing export-like lines are marked unread, not executed", () => {
    const workflow = runBlock(
      "          printf '%s\\n' '\n          export CHECK_SCOPE=all\n          '\n          ./scripts/gates.sh --all\n",
    );
    // Gate detection does not fabricate an export from quoted data; block is unread.
    expect(gateSuggestion(workflow)?.value).toBe("npm run test");
    const findings = runFit({
      ".config/jig.yaml": 'gates:\n  command: "./scripts/gates.sh --all"\n',
      "scripts/gates.sh": "#!/bin/sh\ntrue\n",
      ".github/workflows/ci.yml": workflow,
    }).findings.filter((f) => f.id.endsWith("gates.command:ci"));
    expect(findings).toMatchObject([
      {
        id: "unchecked:gates.command:ci",
        severity: "info",
      },
    ]);
  });

  test("original segment quoting is preserved in gate evidence and directory diagnostics", () => {
    expect(
      gateSuggestion(
        `on: pull_request\njobs:\n  gates:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "./scripts/gates.sh --scope ''"\n`,
      ),
    ).toMatchObject({
      value: "./scripts/gates.sh",
      evidence: expect.stringContaining(
        "; CI runs it as `./scripts/gates.sh --scope ''`",
      ),
    });
    expect(
      gateSuggestion(
        `on: pull_request\njobs:\n  gates:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "./scripts/gates.sh '$SCOPE' '*' '#literal'"\n`,
      ),
    ).toMatchObject({
      value: "./scripts/gates.sh",
      evidence: expect.stringContaining(
        "; CI runs it as `./scripts/gates.sh '$SCOPE' '*' '#literal'`",
      ),
    });
    expect(
      gateSuggestion(
        `on: pull_request\njobs:\n  gates:\n    runs-on: ubuntu-latest\n    steps:\n      - run: './scripts/gates.sh "$FOO bar"'\n`,
      ),
    ).toMatchObject({
      value: "./scripts/gates.sh",
      evidence: expect.stringContaining(
        '; CI runs it as `./scripts/gates.sh "$FOO bar"`',
      ),
    });
    const dir = repo({ "package.json": "{}" });
    expect(commandProblems("cd '$DIR' && bun test", dir)[0]?.message).toContain(
      "changes directory (cd '$DIR')",
    );
    expect(commandProblems("cd '#dir' && bun test", dir)[0]?.message).toContain(
      "changes directory (cd '#dir')",
    );
  });
});

describe("unread workflows and environment differences in gate comparison", () => {
  test("gate suggestion stays unsettled when another tracked workflow cannot be read", () => {
    const suggestion = gateSuggestion(
      "on: pull_request\njobs:\n  gates:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ./scripts/gates.sh --all\n",
      {
        ".github/workflows/broken.yml": "on: [pull_request\njobs:\n",
      },
    );
    expect(suggestion).toMatchObject({
      value: "./scripts/gates.sh",
      evidence: expect.stringContaining(".github/workflows/broken.yml"),
      message: expect.stringContaining(".github/workflows/broken.yml"),
    });
  });

  test("unread workflows prevent falling back to unrelated PR jobs when required checks are unresolved", () => {
    const findings = runFit({
      ".config/jig.yaml":
        'gates:\n  command: "bun test"\nci:\n  required_checks: [Required]\n',
      "package.json": '{"scripts":{"docs":"true"}}',
      ".github/workflows/broken.yml": "on: [pull_request\njobs:\n",
      ".github/workflows/docs.yml": `on: pull_request
jobs:
  docs:
    runs-on: ubuntu-latest
    steps:
      - run: bun run docs
`,
    }).findings.filter((f) => f.id.endsWith("gates.command:ci"));
    expect(findings.map((f) => f.id)).toEqual(["unchecked:gates.command:ci"]);
    expect(findings[0]?.message).toContain(".github/workflows/broken.yml");
    expect(findings[0]?.message).not.toContain("bun run docs");
  });

  test("covered CI invocations with extra environment variables are reported unchecked", () => {
    for (const workflow of [
      runBlock(
        "          export CHECK_SCOPE=all\n          ./scripts/gates.sh\n",
      ),
      "on: pull_request\nenv:\n  CHECK_SCOPE: all\njobs:\n  gates:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ./scripts/gates.sh\n",
      "on: pull_request\njobs:\n  gates:\n    runs-on: ubuntu-latest\n    steps:\n      - run: CHECK_SCOPE=all ./scripts/gates.sh\n",
    ]) {
      const findings = runFit({
        ".config/jig.yaml": 'gates:\n  command: "./scripts/gates.sh"\n',
        "scripts/gates.sh": "#!/bin/sh\ntrue\n",
        ".github/workflows/ci.yml": workflow,
      }).findings.filter((f) => f.id.endsWith("gates.command:ci"));
      expect(findings).toMatchObject([
        {
          id: "unchecked:gates.command:ci",
          severity: "info",
          message: expect.stringContaining("CHECK_SCOPE"),
        },
      ]);
    }
    // Matching inline assignment on gates.command covers the CI invocation.
    const matched = runFit({
      ".config/jig.yaml":
        'gates:\n  command: "CHECK_SCOPE=all ./scripts/gates.sh"\n',
      "scripts/gates.sh": "#!/bin/sh\ntrue\n",
      ".github/workflows/ci.yml":
        "on: pull_request\njobs:\n  gates:\n    runs-on: ubuntu-latest\n    steps:\n      - run: CHECK_SCOPE=all ./scripts/gates.sh\n",
    }).findings.filter((f) => f.id.endsWith("gates.command:ci"));
    expect(matched).toEqual([]);
  });
});
