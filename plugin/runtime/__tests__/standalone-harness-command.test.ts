// The standalone harness's launcher as a command: how it reads its line, and
// what a caller sees on each stream and in the exit code.
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { parseLaunch } from "../standalone-harness.ts";
import {
  type Installation,
  install,
  ON_WINDOWS,
  READY,
  removeInstallations,
  sha256,
} from "./standalone-harness-fixture.ts";

/**
 * A harness that answers the handshake without a Bun start, then runs until
 * it is told to stop and ends with 9.
 */
const WAITING = `#!/bin/sh
if [ "$1" = stdio ]; then
  IFS= read -r line
  ${READY}
  while IFS= read -r line; do :; done
  exit 0
fi
exec ${process.execPath} -e 'process.on("SIGTERM", () => process.exit(9)); setInterval(() => {}, 60_000); console.log("waiting");'
`;

afterEach(removeInstallations);

describe("the command line", () => {
  const digest = sha256("x");
  const named = [
    ["--harness", "/h"],
    ["--digest", digest],
    ["--manifest", "/m"],
    ["--key", "k"],
  ];

  test.each<[string, string[], string[], string[]]>([
    [
      "the launcher's options from the harness's arguments",
      [
        "--operation",
        "a.b,c.d",
        "--operation=e.f",
        "--",
        "run",
        "--",
        "--harness",
      ],
      ["a.b", "c.d", "e.f"],
      ["run", "--", "--harness"],
    ],
    ["the wrapper with no arguments", ["--"], [], []],
    ["a line of harness arguments alone", ["--", "run"], [], ["run"]],
    [
      "a line whose separator Bun kept",
      ["run", "--", "--operation"],
      [],
      ["run", "--", "--operation"],
    ],
  ])("reads %s", (_what, argv, required, args) => {
    expect(parseLaunch(argv)).toEqual({ ok: true, value: { required, args } });
  });

  test("names a harness with all four of its parts", () => {
    expect(parseLaunch([...named.flat(), "--", "run"])).toEqual({
      ok: true,
      value: {
        named: { path: "/h", digest, manifestPath: "/m", trustedKey: "k" },
        required: [],
        args: ["run"],
      },
    });
  });

  test.each([
    ["nothing", []],
    ["no harness arguments", ["--operation", "a.b", "--"]],
    ["options and no --", ["--operation", "a.b"]],
    ["an option the launcher does not have", ["--shell", "sh", "--", "run"]],
    ["an argument among its options", ["--operation", "a.b", "x", "--", "run"]],
    ["a harness without its digest", [...named.slice(2).flat(), "--", "run"]],
    ["two harnesses", [...named.flat(), "--harness", "/i", "--", "run"]],
    [
      "a digest that is none",
      [...named.flat().map((v) => (v === digest ? "x" : v)), "--", "run"],
    ],
    ["an empty operation", ["--operation", "a.b,,c.d", "--", "run"]],
    ["an operation that is none", ["--operation", "RUN", "--", "run"]],
  ])("with %s is malformed", (_what, argv) => {
    expect(parseLaunch(argv)).toMatchObject({
      ok: false,
      failure: { code: "invalid-request" },
    });
  });
});

describe.skipIf(ON_WINDOWS)("the command", () => {
  const runtime = resolve(import.meta.dir, "..");
  /** The launcher as a skill runs it. */
  const commandLine = (args: string[]): string[] => [
    process.execPath,
    "--no-env-file",
    `--config=${join(runtime, "bunfig.toml")}`,
    join(runtime, "standalone-harness.ts"),
    ...args,
  ];
  const command = (home: Installation, args: string[]) =>
    Bun.spawnSync(commandLine(args), {
      cwd: home.place.cwd,
      env: home.place.env,
      stdout: "pipe",
      stderr: "pipe",
    });

  test("gives the harness's output, diagnostics and exit code apart", () => {
    const home = install();
    const result = command(home, [
      "--operation",
      "harness.handshake",
      "--",
      "run",
      "say",
    ]);
    expectSpawnExit(result, 7);
    expect(result.stdout.toString()).toBe("the answer\n");
    expect(result.stderr.toString()).toBe("a diagnostic\n");
  });

  test("names the channel stable and the way to it when a skill of the plugin on main finds no harness", () => {
    const home = install();
    rmSync(home.recordPath);
    const result = command(home, [
      "--",
      "skill",
      "do-item",
      "tracker",
      "labels",
    ]);
    expectSpawnExit(result, 4);
    expect(result.stdout.toString()).toBe("");
    const lines = result.stderr.toString().trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("on the channel stable");
    expect(lines[0]).toContain("jig.git#stable");
    // There is no release folder to reinstall from.
    expect(lines[0]).not.toContain("--release");
    expect(home.starts).toEqual([]);
  });

  test("exits 4 with the reason and how to reinstall when a file of the installation is gone", () => {
    const home = install();
    rmSync(home.manifestPath);
    const result = command(home, ["--", "run", "say"]);
    expectSpawnExit(result, 4);
    expect(result.stdout.toString()).toBe("");
    const [reason, repair, ...rest] = result.stderr.toString().split("\n");
    expect(reason).toMatch(
      /^jig: version-incompatible: the release manifest .* does not exist$/,
    );
    expect(repair).toMatch(/^jig: .*reinstall the tested set/);
    expect(repair).toContain(
      "standalone-harness.ts --release <release folder> --trust-key <key file> -- install --release <release folder> --trust-key ",
    );
    expect(rest).toEqual([""]);
    expect(home.starts).toEqual([]);
  });

  test("says why a harness could not be started", () => {
    const home = install();
    chmodSync(home.binary, 0o600);
    const result = command(home, ["--", "run", "say"]);
    expectSpawnExit(result, 4);
    expect(result.stderr.toString()).toMatch(
      /^jig: version-incompatible: the harness could not be started \(EACCES\)\njig: .*reinstall/,
    );
  });

  test.each([
    ["version-incompatible", 1],
    ["invalid-request", 2],
  ])(
    "leaves the repair to a harness that refuses with %s only when it gave one",
    (code, lines) => {
      const said =
        code === "version-incompatible"
          ? "jig: install the tested set again"
          : "";
      const home = install({
        reply: `printf '%s\\n' 'jig: ${code}: why' '${said}' >&2
printf '{"kind":"error","v":1,"id":"e","payload":{"code":"${code}","reason":"why"}}\\n'; exit 4`,
      });
      const result = command(home, ["--", "run", "say"]);
      expectSpawnExit(result, 4);
      const own = result.stderr.toString().split("\n").slice(2, -1);
      expect(own[0]).toBe(
        `jig: version-incompatible: the harness refused the handshake (${code}): why`,
      );
      expect(own).toHaveLength(lines);
      expect(home.starts).toEqual(["stdio"]);
    },
  );

  test("exits 11 with where its own fault is and not what it read", () => {
    const home = install();
    const faulty = join(home.root, "faulty.ts");
    writeFileSync(
      faulty,
      `process.cwd = function broken() { throw new TypeError("token=s3cret"); };`,
    );
    const [bun, ...rest] = commandLine(["--", "run"]);
    const result = Bun.spawnSync(
      [bun as string, "--preload", faulty, ...rest],
      {
        cwd: home.place.cwd,
        env: home.place.env,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expectSpawnExit(result, 11);
    const printed = result.stderr.toString();
    expect(printed).toMatch(
      /^jig: internal-defect: TypeError\n\s+at broken .*faulty\.ts/,
    );
    expect(printed).not.toContain("s3cret");
  });

  test("exits 2 with its usage for a malformed command line", () => {
    const home = install();
    const result = command(home, ["--operation", "harness.handshake"]);
    expectSpawnExit(result, 2);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toMatch(
      /^jig: invalid-request: .*\nusage: /,
    );
    expect(home.starts).toEqual([]);
  });

  test("passes a stop signal on and waits for the harness to end", async () => {
    const home = install({ program: WAITING });
    const launcher = Bun.spawn(commandLine(["--", "run"]), {
      cwd: home.place.cwd,
      env: home.place.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = launcher.stdout.getReader();
    const first = await output.read();
    expect(Buffer.from(first.value ?? []).toString()).toBe("waiting\n");
    launcher.kill("SIGTERM");
    expectSpawnExit(
      {
        exitCode: await launcher.exited,
        stdout: null,
        stderr: await new Response(launcher.stderr).text(),
      },
      9,
    );
  }, 60_000);

  test("passes a stop signal on during the handshake without starting the command", async () => {
    const home = install({
      reply: `${READY}
exec "${process.execPath}" --no-env-file --config="${join(runtime, "bunfig.toml")}" -e '
const deadline = setTimeout(() => process.exit(1), 10_000);
process.on("SIGTERM", () => {
  clearTimeout(deadline);
  console.error("handshake stopped");
});
console.error("handshake waiting");
'`,
    });
    const launcher = Bun.spawn(commandLine(["--", "run"]), {
      cwd: home.place.cwd,
      env: home.place.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const error = launcher.stderr.getReader();
    try {
      const first = await error.read();
      expect(Buffer.from(first.value ?? []).toString()).toBe(
        "handshake waiting\n",
      );
      launcher.kill("SIGTERM");
      let diagnostics = "";
      for (;;) {
        const next = await error.read();
        if (next.done) break;
        diagnostics += Buffer.from(next.value).toString();
      }
      expect(diagnostics).toBe("handshake stopped\n");
      expectSpawnExit(
        { exitCode: await launcher.exited, stdout: null, stderr: diagnostics },
        143,
      );
      expect(home.starts).toEqual(["stdio"]);
    } finally {
      launcher.kill("SIGKILL");
      await launcher.exited;
      error.releaseLock();
    }
  }, 60_000);

  test("works from a copy of the plugin's runtime and shared helpers alone", () => {
    const home = install();
    const copy = mkdtempSync(join(tmpdir(), "jig-launcher-copy-"));
    try {
      const files = [
        "runtime/standalone-harness.ts",
        "runtime/standalone-harness-files.ts",
        "runtime/standalone-harness-list.ts",
        "runtime/standalone-harness-release.ts",
        "runtime/standalone-harness-session.ts",
        "runtime/standalone-harness-upgrade.ts",
        "shared/agent-harness/port.ts",
        "shared/jig-home.ts",
        "shared/outcome.ts",
        "shared/skill-plugin-root.ts",
        "shared/shapes.ts",
      ];
      for (const file of files) {
        mkdirSync(dirname(join(copy, file)), { recursive: true });
        copyFileSync(resolve(runtime, "..", file), join(copy, file));
      }
      const result = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          "--no-install",
          join(copy, files[0] as string),
          "--",
          "run",
          "say",
        ],
        {
          cwd: home.place.cwd,
          env: home.place.env,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expectSpawnExit(result, 7);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});
