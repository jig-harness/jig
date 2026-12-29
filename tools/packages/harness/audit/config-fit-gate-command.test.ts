import { afterAll, describe, expect, test } from "bun:test";
import { cleanupRepos, fit, ids } from "./config-fit-harness.ts";

afterAll(cleanupRepos);

describe("the repository around the configuration", () => {
  describe("the gate command against CI", () => {
    const gateFit = (
      command: string,
      scripts: Record<string, string>,
      workflow: string,
      extra = "",
    ) =>
      fit({
        ".config/jig.yaml": `gates:\n  command: "${command}"\n${extra}`,
        "package.json": JSON.stringify({ scripts }),
        ".github/workflows/ci.yml": workflow,
      }).report.findings.find((f) => f.id === "suggestion:gates.command:ci");
    const workflow = `on:
  pull_request:
jobs:
  check:
    name: Checks
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: bun install --frozen-lockfile
      - run: |
          bun run lint
          bun run lint:licenses \\
            --strict
          ./scripts/check-analytics.sh
      - run: echo "\${{ github.sha }}" && bun run never-compared
`;

    test("what CI runs and the gate does not is a suggestion", () => {
      const finding = gateFit(
        "bun run gates",
        {
          gates: "bun run lint && bun test",
          lint: "true",
          "lint:licenses": "true",
        },
        workflow,
      );
      expect(finding?.severity).toBe("suggestion");
      expect(finding?.message).toContain(
        "`bun run lint:licenses --strict` (.github/workflows/ci.yml, job check)",
      );
      expect(finding?.message).toContain("`./scripts/check-analytics.sh`");
      // Covered through the gates script, setup, and templated lines are not listed.
      expect(finding?.message).not.toContain("`bun run lint`");
      expect(finding?.message).not.toContain("bun install");
      expect(finding?.message).not.toContain("never-compared");
      expect(finding?.message).toContain("may be listed");
    });

    test("a gate that runs what CI runs, directly or through a script, has no finding", () => {
      expect(
        gateFit(
          "bun run gates",
          {
            gates:
              "bun run lint && bun run lint:licenses --strict && ./scripts/check-analytics.sh",
            lint: "true",
            "lint:licenses": "true",
          },
          workflow,
        ),
      ).toBeUndefined();
      // Flags are not compared, and a step in another folder or shell is left out.
      expect(
        gateFit(
          "bun test",
          {},
          "on: pull_request\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bun test --coverage\n      - run: npm run e2e\n        working-directory: web\n      - run: print('x')\n        shell: python\n",
        ),
      ).toBeUndefined();
      // A file CI runs that the gate's own runner or makefile names is covered.
      for (const [command, runner] of [
        ["bash scripts/gates.sh", "scripts/gates.sh"],
        ["make check", "Makefile"],
      ] as const) {
        const covered = fit({
          ".config/jig.yaml": `gates:\n  command: "${command}"\n`,
          [runner]: "check:\n\t./scripts/check-analytics.sh\n",
          "scripts/check-analytics.sh": "",
          ".github/workflows/ci.yml":
            "on: pull_request\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ./scripts/check-analytics.sh\n",
        }).report;
        expect(ids(covered)).not.toContain("suggestion:gates.command:ci");
      }
      // CI running a script whose every command the gate runs is covered too.
      expect(
        gateFit(
          "bun run lint && bun test",
          { lint: "true", check: "bun run lint && bun test" },
          "on: pull_request\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm ci\n      - run: bun run check\n",
        ),
      ).toBeUndefined();
    });

    test("a CI step the comparison does not read is reported unchecked, not as covered", () => {
      const unchecked = (run: string) =>
        fit({
          ".config/jig.yaml": 'gates:\n  command: "bun test"\n',
          "package.json": "{}",
          ".github/workflows/ci.yml": `on: pull_request\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${JSON.stringify(run)}\n`,
        }).report.findings.filter((f) => f.id.endsWith("gates.command:ci"));
      for (const run of [
        "bun run lint\necho 'usage: <<EOF'",
        "bun run lint\necho ready # <<EOF",
        "cd web && bun run lint",
        "if true; then\n  bun run lint\nfi",
        "bun run lint > lint.log",
        // A workflow expression, written apart so it does not read as a template.
        `bun run lint --filter ${"$"}{{ matrix.pkg }}`,
      ])
        expect(unchecked(run)).toMatchObject([
          {
            id: "unchecked:gates.command:ci",
            severity: "info",
            message: expect.stringContaining(
              ".github/workflows/ci.yml, job ci has `run` steps this comparison does not read",
            ),
          },
        ]);
      // A block it reads is compared as before, and is not reported.
      expect(unchecked("bun test\nbun run lint").map((f) => f.id)).toEqual([
        "suggestion:gates.command:ci",
      ]);
    });

    /** The suggestion's message when the gate runs one runner file, by its language. */
    const runnerFit = (file: string, text: string) =>
      fit({
        ".config/jig.yaml": `gates:\n  command: "${file.endsWith(".sh") ? "bash" : file.endsWith(".py") ? "python3" : "bun"} ${file}"\n`,
        [file]: text,
        "scripts/check-analytics.sh": "",
        ".github/workflows/ci.yml":
          "on: pull_request\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ./scripts/check-analytics.sh\n",
      }).report.findings.find((f) => f.id === "suggestion:gates.command:ci")
        ?.message;

    test.each([
      [
        "scripts/gates.ts",
        "// TODO: run scripts/check-analytics.sh\nconsole.log('ok');\n",
      ],
      ["scripts/gates.sh", "# ./scripts/check-analytics.sh is not run yet\n"],
      ["scripts/gates.ts", "await $`./tools/check-analytics.sh`;\n"],
      ["scripts/gates.ts", "console.log('scripts/check-analytics.sh');\n"],
      ["scripts/gates.sh", "make test # TODO: scripts/check-analytics.sh\n"],
      [
        "scripts/gates.ts",
        "await run(['bun', 'test']); // then ./scripts/check-analytics.sh\n",
      ],
      ["scripts/gates.sh", "echo scripts/check-analytics.sh\n"],
      // A command or call shaped string is still only a string.
      [
        "scripts/gates.ts",
        "console.log('spawnSync(\"./scripts/check-analytics.sh\")');\n",
      ],
      ["scripts/gates.sh", 'echo "done; ./scripts/check-analytics.sh"\n'],
      ["scripts/gates.ts", "console.log(`./scripts/check-analytics.sh`);\n"],
      [
        "scripts/gates.ts",
        'log("say \\"hi\\"; bash scripts/check-analytics.sh");\n',
      ],
      // An escaped quote, a string over several lines, an inline block comment.
      [
        "scripts/gates.ts",
        "console.log('don\\'t; ./scripts/check-analytics.sh');\n",
      ],
      [
        "scripts/gates.ts",
        "console.log(`checks:\n./scripts/check-analytics.sh\n`);\n",
      ],
      [
        "scripts/gates.ts",
        'const x = 1; /* spawnSync("./scripts/check-analytics.sh"); */\n',
      ],
      ["scripts/gates.sh", "echo 'first line\n./scripts/check-analytics.sh'\n"],
      [
        "scripts/gates.py",
        '"""Runs:\n./scripts/check-analytics.sh\n"""\nprint("ok")  # spawnSync("./scripts/check-analytics.sh")\n',
      ],
      // A here-document's body, quoted, tab-indented or piped on.
      ["scripts/gates.sh", "cat <<'EOF'\n./scripts/check-analytics.sh\nEOF\n"],
      [
        "scripts/gates.sh",
        "cat <<-EOF\n\t./scripts/check-analytics.sh\n\tEOF\necho ok\n",
      ],
      [
        "scripts/gates.sh",
        'cat <<"EOF" | tee notes.txt\n./scripts/check-analytics.sh\nEOF\n',
      ],
      ["scripts/gates.sh", "cat <<EOF\n./scripts/check-analytics.sh\nEOF\n"],
      [
        "scripts/gates.sh",
        "cat <<END-TEXT\nEND\n./scripts/check-analytics.sh\nEND-TEXT\n",
      ],
      // A quoted empty delimiter, closed by an empty line.
      [
        "scripts/gates.sh",
        "cat <<''\n./scripts/check-analytics.sh\n\necho ok\n",
      ],
      // A double-quoted delimiter with an escaped quote in it.
      [
        "scripts/gates.sh",
        'cat <<"E\\"OF"\n./scripts/check-analytics.sh\nE"OF\n',
      ],
      // An unquoted body's backslash-newline joins the next line to it.
      [
        "scripts/gates.sh",
        "cat <<EOF\ntext \\\nEOF\n./scripts/check-analytics.sh\nEOF\n",
      ],
      // A quoted delimiter, or part of one, leaves the body's substitutions text.
      [
        "scripts/gates.sh",
        "cat <<'EOF'\n$(./scripts/check-analytics.sh)\nEOF\n",
      ],
      [
        "scripts/gates.sh",
        'cat <<E"OF"\n$(./scripts/check-analytics.sh)\nEOF\n',
      ],
      [
        "scripts/gates.sh",
        "cat <<EOF\n\\$(./scripts/check-analytics.sh)\nEOF\n",
      ],
      // An escaped separator is a literal argument.
      ["scripts/gates.sh", "echo \\; ./scripts/check-analytics.sh\n"],
      ["scripts/gates.sh", "echo \\| ./scripts/check-analytics.sh\n"],
      ["scripts/gates.sh", "echo \\& ./scripts/check-analytics.sh\n"],
      // An argument list no call runs.
      [
        "scripts/gates.ts",
        'const examples = ["bash", "scripts/check-analytics.sh"]; console.log("ok");\n',
      ],
      [
        "scripts/gates.ts",
        'console.log(["bash", "scripts/check-analytics.sh"]);\n',
      ],
    ] as const)(
      "a runner that only mentions a file CI runs, or names another file of that name, does not cover it [case %# %s]",
      (file, text) => {
        expect(runnerFit(file, text)).toContain(
          "`./scripts/check-analytics.sh`",
        );
      },
    );

    test.each([
      [
        "scripts/gates.sh",
        "set -e\nbun test && ./scripts/check-analytics.sh\n",
      ],
      [
        "scripts/gates.sh",
        "if true; then bash scripts/check-analytics.sh; fi\n",
      ],
      ["scripts/gates.ts", "await $`./scripts/check-analytics.sh`;\n"],
      [
        "scripts/gates.ts",
        "spawnSync('./scripts/check-analytics.sh', { stdio: 'inherit' });\n",
      ],
      ["scripts/gates.ts", 'run(["bash", "scripts/check-analytics.sh"]);\n'],
      [
        "scripts/gates.py",
        'subprocess.run(["bash", "scripts/check-analytics.sh"])\n',
      ],
      // A command substitution runs its command, inside double quotes too.
      ["scripts/gates.sh", 'echo "$(./scripts/check-analytics.sh)"\n'],
      ["scripts/gates.sh", "result=`./scripts/check-analytics.sh`\n"],
      // After a here-document, and on the line that opens one.
      [
        "scripts/gates.sh",
        "cat <<EOF\nnotes\nEOF\n./scripts/check-analytics.sh\n",
      ],
      [
        "scripts/gates.sh",
        "cat <<'EOF' && ./scripts/check-analytics.sh\nbody\nEOF\n",
      ],
      // A substitution in an unquoted body runs.
      ["scripts/gates.sh", "cat <<EOF\n$(./scripts/check-analytics.sh)\nEOF\n"],
      ["scripts/gates.sh", "cat <<EOF\n`./scripts/check-analytics.sh`\nEOF\n"],
      // A delimiter is a whole shell word, with its quotes removed.
      [
        "scripts/gates.sh",
        "cat <<END-TEXT\nbody\nEND-TEXT\n./scripts/check-analytics.sh\n",
      ],
      [
        "scripts/gates.sh",
        'cat <<E"OF"\nbody\nEOF\n./scripts/check-analytics.sh\n',
      ],
      [
        "scripts/gates.sh",
        'cat <<"E\\"OF"\nbody\nE"OF\n./scripts/check-analytics.sh\n',
      ],
      ["scripts/gates.sh", "cat <<''\nbody\n\n./scripts/check-analytics.sh\n"],
      // An unquoted body's closing line is a logical line; an escaped backslash continues nothing.
      [
        "scripts/gates.sh",
        "cat <<EOF\nbody\nEO\\\nF\n./scripts/check-analytics.sh\n",
      ],
      [
        "scripts/gates.sh",
        "cat <<EOF\ntext \\\\\nEOF\n./scripts/check-analytics.sh\nEOF\n",
      ],
      // A here-string, or a shift, opens no here-document.
      [
        "scripts/gates.sh",
        "cat <<<notes\n./scripts/check-analytics.sh\nnotes\n",
      ],
      ["scripts/gates.sh", "echo $((1<<2))\n./scripts/check-analytics.sh\n"],
      ["scripts/gates.sh", "(( n = 1<<2 ))\n./scripts/check-analytics.sh\n"],
      [
        "scripts/gates.ts",
        'spawnSync("bash", ["scripts/check-analytics.sh"]);\n',
      ],
    ] as const)(
      "a runner that runs a file CI runs, as a command or through a shell or spawn call, covers it [case %# %s]",
      (file, text) => {
        expect(runnerFit(file, text)).toBeUndefined();
      },
    );

    test("a yarn command other than an install is compared, not taken for setup", () => {
      const finding = gateFit(
        "bun test",
        { lint: "true" },
        "on: pull_request\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - run: yarn\n      - run: yarn install --frozen-lockfile\n      - run: yarn --immutable\n      - run: yarn lint\n      - run: yarn run check\n",
      );
      expect(finding?.message).toContain("`yarn lint`");
      expect(finding?.message).toContain("`yarn run check`");
      expect(finding?.message).not.toContain("`yarn`");
      expect(finding?.message).not.toContain("yarn install");
      expect(finding?.message).not.toContain("--immutable");
    });

    test("jobs pull requests do not run, or the required checks do not name, are not compared", () => {
      const push = workflow.replace("on:\n  pull_request:", "on:\n  push:");
      expect(gateFit("bun run lint", { lint: "true" }, push)).toBeUndefined();
      const twoJobs = `${workflow}  docs:
    runs-on: ubuntu-latest
    steps:
      - run: bun run docs
`;
      const required = gateFit(
        "bun run lint",
        { lint: "true", docs: "true", "lint:licenses": "true" },
        twoJobs,
        "ci:\n  required_checks: [Checks]\n",
      );
      expect(required?.message).toContain("lint:licenses");
      expect(required?.message).not.toContain("bun run docs");
      expect(required?.message).toContain(
        "the jobs behind the required checks",
      );
      // A required job that gathers others' results stands for the jobs it needs.
      const gathered = gateFit(
        "bun run lint",
        { lint: "true", docs: "true", "lint:licenses": "true" },
        `on: pull_request
jobs:
  all:
    name: Checks
    needs: [licenses]
    runs-on: ubuntu-latest
    steps:
      - run: echo done
  licenses:
    runs-on: ubuntu-latest
    steps:
      - run: bun run lint:licenses
  docs:
    runs-on: ubuntu-latest
    steps:
      - run: bun run docs
`,
        "ci:\n  required_checks: [Checks]\n",
      );
      expect(gathered?.message).toContain("job licenses");
      expect(gathered?.message).not.toContain("bun run docs");
    });
  });
});
