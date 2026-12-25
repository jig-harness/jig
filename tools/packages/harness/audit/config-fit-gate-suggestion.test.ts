import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { cleanupRepos, fit, fitIn, ids, repo } from "./config-fit-harness.ts";

afterAll(cleanupRepos);

describe("the configuration file", () => {
  test("no file is reported, and the repository's shape suggests a gate command", () => {
    const { code, report } = fit({
      "package.json": '{"scripts":{"check":"tsc"}}',
      "bun.lock": "",
    });
    expect(code).toBe(0);
    expect(report.configured).toBe(false);
    expect(ids(report)).toContain("missing-file");
    const gate = report.findings.find(
      (f) => f.id === "suggestion:gates.command",
    );
    expect(gate?.message).toContain("bun run check");
  });

  test("a gate script CI runs is the suggested gate command, ahead of a package script", () => {
    const dir = repo({
      "package.json": '{"scripts":{"test":"true"}}',
      "scripts/gates.sh": "#!/bin/sh\ntrue\n",
      "bin/check": "#!/bin/sh\ntrue\n",
      ".github/workflows/ci.yml":
        "on: pull_request\njobs:\n  gates:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ./scripts/gates.sh --all\n",
    });
    chmodSync(join(dir, "scripts/gates.sh"), 0o755);
    chmodSync(join(dir, "bin/check"), 0o755);
    const gate = fitIn(dir, ["--offline"]).suggestions.find(
      (s) => s.field === "gates.command",
    );
    // The arguments CI passes it are kept: the script's default may run less.
    expect(gate).toMatchObject({
      value: "./scripts/gates.sh --all",
      evidence:
        "scripts/gates.sh is an executable script named like the repository's check, and CI runs it (.github/workflows/ci.yml)",
    });
  });

  test("a gate script CI only mentions, or runs with arguments that cannot be kept, is suggested as such", () => {
    const suggestion = (run: string) => {
      const dir = repo({
        "package.json": '{"scripts":{"test":"true"}}',
        "scripts/gates.sh": "#!/bin/sh\ntrue\n",
        ".github/workflows/ci.yml": `on: pull_request\njobs:\n  gates:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${JSON.stringify(run)}\n`,
      });
      chmodSync(join(dir, "scripts/gates.sh"), 0o755);
      return fitIn(dir, ["--offline"]).suggestions.find(
        (s) => s.field === "gates.command",
      );
    };
    // A mention in an argument or a comment runs nothing: the package script wins.
    for (const run of [
      "echo ./scripts/gates.sh",
      "echo ready # ./scripts/gates.sh",
      "echo ready # && ./scripts/gates.sh --all",
    ])
      expect(suggestion(run)?.value).toBe("npm run test");
    // The interpreter CI names is kept: the shebang may not be the shell the script needs.
    expect(suggestion("make lint && bash scripts/gates.sh")?.value).toBe(
      "bash scripts/gates.sh",
    );
    expect(suggestion("sh scripts/gates.sh --all")?.value).toBe(
      "sh scripts/gates.sh --all",
    );
    expect(suggestion("./scripts/gates.sh --all # every suite")?.value).toBe(
      "./scripts/gates.sh --all",
    );
    // What CI sets or passes that a configuration value cannot repeat leaves the command unsettled.
    const unsettled: [string, string][] = [
      [
        "./scripts/gates.sh --only $SUITE",
        "`./scripts/gates.sh --only $SUITE`",
      ],
      [
        "CHECK_SCOPE=all ./scripts/gates.sh",
        "`CHECK_SCOPE=all ./scripts/gates.sh`",
      ],
      [
        "env CHECK_SCOPE=all ./scripts/gates.sh",
        "`env CHECK_SCOPE=all ./scripts/gates.sh`",
      ],
      [
        "./scripts/gates.sh --lint && ./scripts/gates.sh --test",
        "`./scripts/gates.sh --lint`, `./scripts/gates.sh --test`",
      ],
    ];
    for (const [run, as] of unsettled)
      expect(suggestion(run)).toMatchObject({
        value: "./scripts/gates.sh",
        evidence: expect.stringContaining(`; CI runs it as ${as}`),
        message: expect.stringContaining(
          "./scripts/gates.sh alone may run less",
        ),
      });
    // A block whose lines are not each a command run at the root shows no run:
    // a here-document's lines are input, and a `cd` moves what follows it.
    // Both are recognised by text in any form, so a mere mention counts too.
    for (const run of [
      "cat <<'EOF'\n./scripts/gates.sh --all\nEOF",
      "cat <<''\n./scripts/gates.sh --all\n\n",
      "cat <<\\EOF\n./scripts/gates.sh --all\nEOF",
      "cd tools && ./scripts/gates.sh --all",
      "cd tools\n./scripts/gates.sh --all",
      "command cd tools\n./scripts/gates.sh --all",
      "CHECK_SCOPE=all cd tools && ./scripts/gates.sh --all",
      "echo 'usage: <<EOF'\n./scripts/gates.sh --all",
      "c'd' tools\n./scripts/gates.sh --all",
      'c""d tools\n./scripts/gates.sh --all',
      "c\\d tools\n./scripts/gates.sh --all",
      "pu'sh'd tools\n./scripts/gates.sh --all",
    ])
      expect(suggestion(run)?.value).toBe("npm run test");
  });

  test("an environment the workflow, job or step sets leaves a CI-run gate script unsettled", () => {
    const suggestion = (workflow: string) => {
      const dir = repo({
        "package.json": '{"scripts":{"test":"true"}}',
        "scripts/gates.sh": "#!/bin/sh\ntrue\n",
        ".github/workflows/ci.yml": workflow,
      });
      chmodSync(join(dir, "scripts/gates.sh"), 0o755);
      return fitIn(dir, ["--offline"]).suggestions.find(
        (s) => s.field === "gates.command",
      );
    };
    const step = "      - run: ./scripts/gates.sh --all\n";
    for (const workflow of [
      `on: pull_request\nenv:\n  CHECK_SCOPE: all\njobs:\n  gates:\n    runs-on: ubuntu-latest\n    steps:\n${step}`,
      `on: pull_request\njobs:\n  gates:\n    runs-on: ubuntu-latest\n    env:\n      CHECK_SCOPE: all\n    steps:\n${step}`,
      `on: pull_request\njobs:\n  gates:\n    runs-on: ubuntu-latest\n    steps:\n${step}        env:\n          CHECK_SCOPE: all\n`,
    ])
      expect(suggestion(workflow)).toMatchObject({
        value: "./scripts/gates.sh",
        evidence: expect.stringContaining(
          "; CI runs it as `./scripts/gates.sh --all` with CHECK_SCOPE set",
        ),
      });
  });
});
