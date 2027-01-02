// Scope: the `jig` command line of the compiled harness, installed outside
// this checkout, against what the last captured release printed (its record)
// and what the archived frozen plugin prints now: help, completion and an
// unknown command or option are equal after the declared differences
// (`jig-differences.ts`); a difference that is not declared fails, and so
// does a declared one that no longer applies.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { UNKNOWN_ARGUMENT } from "../../design/hub-parity/release.ts";
import { archiveFrozenPlugin, type FrozenPlugin } from "./frozen-plugin.ts";
import {
  type Difference,
  declared,
  JIG_DIFFERENCES,
  REPLACED_HELP,
} from "./jig-differences.ts";
import {
  installMachine,
  type Machine,
  makeMachine,
  programOf,
  runAs,
} from "./jig-fixture.ts";
import { type Ran, startSuite, type Suite } from "./suite.ts";

/** The commands the verbs and the command frame own. */
const CAPTURED = [
  "doctor",
  "upgrade",
  "status",
  "receipts",
  "help",
  "completion",
] as const;

describe.skipIf(
  skipsOnWindows(
    "file-system",
    "the frozen release and the fixtures are POSIX",
  ),
)(
  "the jig command line equals the captured release but for the declared differences",
  () => {
    let suite: Suite;
    let frozen: FrozenPlugin;
    let installed: Machine;
    let bare: Machine;
    let runWrapper: (args: string[]) => Promise<Ran>;
    let scratch: string;
    let run: (args: string[]) => Promise<Ran>;
    const used = new Set<Difference>();

    beforeAll(async () => {
      suite = await startSuite();
      const m = makeMachine(suite, "parity");
      installed = m;
      bare = makeMachine(suite, "parity-bare");
      await installMachine(suite, m);
      runWrapper = (args) => runAs(suite, m, m.command, args, {}, m.work);
      run = (args) => runAs(suite, m, programOf(m), args, {}, m.work);
      scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-parity-")));
      frozen = archiveFrozenPlugin(scratch);
    }, 600_000);
    afterAll(() => {
      suite?.stop();
      if (scratch !== undefined)
        rmSync(scratch, { recursive: true, force: true });
    });

    /** What the frozen plugin's `jig` prints for `args`, run from a directory of no repository. */
    const frozenRun = (args: string[]): Ran =>
      frozen.run(args, scratch, {
        PATH: process.env.PATH ?? "",
        HOME: scratch,
      });

    for (const name of CAPTURED)
      test(`jig ${name} --help and an unknown argument equal the captured record`, async () => {
        const want = frozen.record.workflows.find(
          (w) => w.id === `cli:${name}`,
        );
        if (want === undefined)
          throw new Error(`${frozen.record.tag} captured no ${name}`);
        const help = await run([name, "--help"]);
        expectSpawnExit(help, want.result.exit as number);
        expect(help.stdout).toBe(declared(want.result.output, used));
        const refusal = await run([name, UNKNOWN_ARGUMENT]);
        expectSpawnExit(refusal, want.refusal?.exit as number);
        expect(refusal.stderr || refusal.stdout).toBe(
          declared(want.refusal?.output ?? "", used),
        );
      });

    for (const [name, { help, refusal }] of Object.entries(REPLACED_HELP))
      test(`jig ${name} --help is the declared replacement of the captured one, and an unknown argument is still refused`, async () => {
        const want = frozen.record.workflows.find(
          (w) => w.id === `cli:${name}`,
        );
        if (want === undefined)
          throw new Error(`${frozen.record.tag} captured no ${name}`);
        const printed = await run([name, "--help"]);
        expectSpawnExit(printed, want.result.exit as number);
        expect(printed.stdout).toBe(help);
        expect(want.result.output).not.toBe(help);
        const refused = await run([name, UNKNOWN_ARGUMENT]);
        expectSpawnExit(refused, want.refusal?.exit as number);
        expect(refused.stdout).toBe(refusal.stdout);
        expect(refused.stderr).toBe(refusal.stderr);
      });

    for (const args of [
      ["--help"],
      ["help"],
      ["help", "doctor"],
      ["help", "status"],
      ["help", "receipts"],
      ["help", "upgrade"],
      ["completion", "bash"],
      ["completion", "zsh"],
      ["bogus"],
      ["--bogus"],
    ])
      test(`jig ${args.join(" ")} prints what the frozen plugin prints, but for the declared differences`, async () => {
        const before = frozenRun(args);
        const after = await run(args);
        expectSpawnExit(after, before.exitCode);
        expect(after.stdout).toBe(declared(before.stdout, used));
        expect(after.stderr).toBe(declared(before.stderr, used));
      });

    test("bare jig prints the identity the package checks read", async () => {
      const ran = await runWrapper([]);
      expectSpawnExit(ran, 0);
      expect(JSON.parse(ran.stdout)).toMatchObject({ package: "@jig/harness" });
    });

    test("--help of a command that reads its own arguments prints its help", async () => {
      for (const name of ["install", "verify", "version", "run", "stdio"]) {
        const ran = await run([name, "--help"]);
        expectSpawnExit(ran, 0, `jig ${name} --help`);
        expect(ran.stdout).toContain(`Usage: jig ${name}`);
      }
    });

    test.each(["stdio", "version"])(
      "%s refuses extra arguments",
      async (name) => {
        const ran = await run([name, UNKNOWN_ARGUMENT]);
        expectSpawnExit(ran, 2);
        expect(ran.stderr).toContain(`usage: jig ${name}`);
      },
    );

    test("--version answers as version does, without an installation too, and only alone", async () => {
      const version = await run(["version"]);
      expectSpawnExit(version, 0, "jig version");
      expect(version.stdout).toMatch(/^jig .*commit .*\n$/);
      for (const [name, ran] of [
        ["installed", await run(["--version"])],
        [
          "without an installation",
          await runAs(
            suite,
            bare,
            programOf(installed),
            ["--version"],
            {},
            bare.work,
          ),
        ],
      ] as const) {
        expectSpawnExit(ran, 0, name);
        expect([name, ran.stdout, ran.stderr]).toEqual([
          name,
          version.stdout,
          "",
        ]);
      }
      const extra = await run(["--version", "extra"]);
      expectSpawnExit(extra, 2, "jig --version extra");
      expect(extra.stderr).toContain("usage: jig --version");
      // A script that mistypes a command must still see it fail.
      for (const args of [
        ["bogus", "--version"],
        ["--bogus", "--version"],
      ]) {
        const refused = await run(args);
        expectSpawnExit(refused, 2, args.join(" "));
        expect(refused.stdout).toBe("");
      }
      const help = await run(["--help"]);
      expect(help.stdout.replace(/\s+/g, " ")).toContain("jig --version");
    });

    test("an option the verbs retired is an unknown option", async () => {
      for (const option of [
        "--channel",
        "--source",
        "--claude",
        "--codex",
        "--scheduled",
        "--claude-program",
        "--codex-program",
        "--jobs-only",
      ]) {
        const ran = await run(["upgrade", "--release", "unused", option]);
        expectSpawnExit(ran, 2, `jig upgrade ${option}`);
        expect(ran.stderr).toContain(
          `Unexpected option or subcommand: \`${option}\``,
        );
      }
      for (const retired of [
        ["run", "gc"],
        ["install", "--no-upgrade"],
      ])
        expectSpawnExit(await run(retired), 2, `jig ${retired.join(" ")}`);
    });

    test("every declared difference applied to something the release printed", () => {
      expect(
        JIG_DIFFERENCES.filter((difference) => !used.has(difference)).map(
          (difference) => difference.edit,
        ),
      ).toEqual([]);
    });
  },
);
