import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commandProblems } from "../../../../packages/harness/src/skills/audit/config-fit.ts";
import { cleanupRepos, repo } from "./config-fit-harness.ts";

afterAll(cleanupRepos);

describe("command lines", () => {
  test("a placeholder, a missing script, file or make target is an error", () => {
    const dir = repo({
      "package.json": '{"scripts":{"gates":"true"}}',
      Makefile: "check:\n\ttrue\n",
      "tools/run.ts": "",
    });
    expect(commandProblems("<your plan command>", dir)[0]?.message).toContain(
      "placeholder",
    );
    expect(commandProblems("bun run gates", dir)).toEqual([]);
    expect(commandProblems("bun run missing", dir)[0]?.message).toContain(
      'no "missing" script',
    );
    expect(commandProblems("bun tools/run.ts --x", dir)).toEqual([]);
    expect(commandProblems("bun tools/nope.ts", dir)[0]?.message).toContain(
      "does not exist",
    );
    expect(commandProblems("make check && make lint", dir)).toEqual([
      { severity: "error", message: 'Makefile has no "lint" target' },
    ]);
    expect(commandProblems("./scripts/gates.sh", dir)[0]?.severity).toBe(
      "error",
    );
    expect(commandProblems("no-such-program-xyz --all", dir)[0]).toEqual({
      severity: "warning",
      message: "no-such-program-xyz is not installed on this machine",
    });
    // A flag's value is not a script or target; another folder's targets are reported unchecked.
    for (const other of [
      "bun run --filter '*' gates",
      "npm run -w web build",
      "make -C sub check",
    ])
      expect(commandProblems(other, dir).map((p) => p.severity)).toEqual([
        "info",
      ]);
    expect(commandProblems("make -j 4 check", dir)).toEqual([]);
  });

  test("every make target, bare runner scripts and exec are checked", () => {
    const dir = repo({
      "package.json": '{"scripts":{"gates":"true"}}',
      Makefile: "check:\n\ttrue\n",
    });
    expect(commandProblems("make check missing", dir)).toEqual([
      { severity: "error", message: 'Makefile has no "missing" target' },
    ]);
    expect(commandProblems("make V=1 check", dir)).toEqual([]);
    for (const runner of ["yarn", "pnpm", "bun"]) {
      expect(
        commandProblems(`${runner} gates`, dir).every((p) =>
          p.message.endsWith("is not installed on this machine"),
        ),
      ).toBe(true);
      expect(
        commandProblems(`${runner} missing`, dir).some((p) =>
          p.message.includes('"missing" is neither'),
        ),
      ).toBe(true);
    }
    expect(commandProblems("bun test", dir)).toEqual([]);
    expect(commandProblems("npm test", dir)[0]?.message).toContain(
      'no "test" script',
    );
    expect(commandProblems("exec ./missing.sh", dir)[0]?.message).toContain(
      "does not exist",
    );
  });

  test("a command line a shell refuses is an error, and what follows cd is unchecked", () => {
    const dir = repo({ "package.json": '{"scripts":{}}' });
    for (const bad of [
      "&&",
      "bun run gates &&",
      "echo 'open",
      "&& true",
      'echo "unterminated $HOME',
      "bun src/*.ts &&",
      "echo $HOME $? &&",
      "echo $ &&",
      "bun src/*.ts '${' &&",
      "echo '$(' '`' '\\' &&",
      'echo "$" "$\'" &&',
      'echo $"b" &&',
      "echo 'a\nb' &&",
    ])
      expect(commandProblems(bad, dir)[0]?.severity).toBe("error");
    expect(commandProblems("true; ", dir)).toEqual([]);
    expect(commandProblems("cd web && bun run gates", dir)).toEqual([
      {
        severity: "info",
        message:
          "changes directory (cd web), so what runs after it is unchecked",
      },
    ]);
  });

  test("shell syntax beyond words, quotes and separators is unchecked, not guessed at", () => {
    const dir = repo({ "package.json": '{"scripts":{}}' });
    for (const line of [
      "true\nbun run missing",
      'printf "a\\"b"',
      "bun run missing # note",
      "true & bun run missing",
      "bun run missing > out.txt",
      "bun $(echo x)",
      'echo "$HOME" && bun run missing',
      "(bun run missing)",
      "bun src/*.ts",
      "bun tools/[ab].ts",
      "bun ~/gate.ts",
      "! bun run missing",
      "bun run missing # it's",
      'echo \\" && bun run missing',
      "bun $(echo ')')",
      "bun `echo '`'`",
      `echo $\{MESSAGE:-a;|b}`,
      `echo $\{MESSAGE:-a || || b}`,
      `echo "$\{MESSAGE:-" ;| "}"`,
      "echo $((1 || || 2))",
      'echo $"a ;| b"',
      "echo $[1 || || 2]",
      "echo $'it\\'s ;|'",
      'echo "$(echo "a ;| b")"',
    ])
      expect(commandProblems(line, dir).map((p) => p.severity)).toEqual([
        "info",
      ]);
    for (const line of ["env -i bun run missing", "exec -a gate bun run x"])
      expect(commandProblems(line, dir)).toEqual([
        {
          severity: "info",
          message: `runs its command through \`${line.split(" ").slice(0, 2).join(" ")}\`, so that command is unchecked`,
        },
      ]);
    expect(
      commandProblems("env FOO=1 bun run missing", dir)[0]?.message,
    ).toContain('no "missing" script');
  });

  test("an explicit run names a package script before a file", () => {
    const dir = repo({
      "package.json": '{"scripts":{"lint.js":"true","check/all":"true"}}',
    });
    for (const runner of ["npm", "pnpm", "yarn", "bun"])
      for (const script of ["lint.js", "check/all"])
        expect(
          commandProblems(`${runner} run ${script}`, dir).filter(
            (p) => p.severity === "error",
          ),
        ).toEqual([]);
    expect(commandProblems("npm run other.js", dir)[0]?.message).toContain(
      'no "other.js" script',
    );
    expect(commandProblems("bun run other.js", dir)[0]?.message).toContain(
      "does not exist",
    );
  });

  test("a program path must be a tracked, executable file", () => {
    const dir = repo({ "scripts/gate.sh": "#!/bin/sh\n", "tools/x.ts": "" });
    expect(commandProblems("./scripts", dir)[0]?.message).toContain(
      "is not a file",
    );
    if (process.platform !== "win32")
      expect(commandProblems("./scripts/gate.sh", dir)[0]?.message).toContain(
        "is not executable",
      );
    chmodSync(join(dir, "scripts/gate.sh"), 0o755);
    expect(commandProblems("./scripts/gate.sh", dir)).toEqual([]);
    writeFileSync(join(dir, "scripts/new.sh"), "");
    chmodSync(join(dir, "scripts/new.sh"), 0o755);
    expect(commandProblems("./scripts/new.sh", dir)[0]).toEqual({
      severity: "warning",
      message: "./scripts/new.sh is not tracked, so a fresh clone lacks it",
    });
  });

  test("make targets on one rule line, and targets an include may hold", () => {
    const multi = repo({ Makefile: "lint test: deps\n\ttrue\nVAR := x\n" });
    expect(commandProblems("make test && make lint", multi)).toEqual([]);
    expect(commandProblems("make VAR", multi)[0]?.severity).toBe("error");
    const included = repo({ Makefile: "include rules.mk\n" });
    expect(commandProblems("make check", included)[0]?.severity).toBe(
      "warning",
    );
  });
});
