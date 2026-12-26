// Scope: what `jig doctor` reports of a drive's pass: the private places, the
// network and the credentials it can reach. The confinement is a real one, the
// probe that cannot answer is a real failure, and the compiled harness gives
// the exit code.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { skipsIsolation } from "./isolated-host.ts";
import {
  installMachine,
  makeMachine,
  programOf,
  runAs,
} from "./jig-fixture.ts";
import { startSuite, type Suite } from "./suite.ts";

interface Check {
  id: string;
  status: string;
  detail: string;
  fix?: string;
}

const PLANTED = "planted-credential-value-5b1f";
const MODULE = join(
  import.meta.dir,
  "../../../packages/harness/src/pass-reach.ts",
);

describe.skipIf(skipsOnWindows("file-system", "the probe is POSIX's"))(
  "what a drive's pass can reach",
  () => {
    let scratch: string;
    let listener: Bun.TCPSocketListener<undefined>;
    const received: string[] = [];
    let opened = 0;
    beforeAll(() => {
      scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-reach-")));
      listener = Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
          open: () => void opened++,
          data: (_socket, data) => void received.push(String(data)),
        },
      });
    });
    afterAll(() => {
      listener?.stop(true);
      rmSync(scratch, { recursive: true, force: true });
    });

    /** A home that holds an SSH key and a cloud sign-in, and the drive settings of its host. */
    function homeWith(name: string, drive = ""): string {
      const home = join(scratch, name);
      for (const place of [".ssh", ".aws", ".jig"])
        mkdirSync(join(home, place), { recursive: true });
      writeFileSync(join(home, ".ssh", "id_ed25519"), PLANTED);
      writeFileSync(join(home, ".aws", "credentials"), PLANTED);
      writeFileSync(join(home, ".netrc"), PLANTED);
      writeFileSync(join(home, ".jig", "jig.yaml"), drive);
      return home;
    }

    /** The checks as a process of its own finds them, started by `enter`. */
    async function reach(
      home: string,
      {
        tools = ["claude-code"],
        enter = [] as string[],
        port = listener.port,
        platform = process.platform as string,
        env = {} as Record<string, string>,
        probe = undefined as string[] | undefined,
        timeoutSec = undefined as number | undefined,
        offline = false,
      } = {},
    ) {
      const record = { tools: tools.map((id) => ({ id })) };
      const options = {
        outside: { host: "127.0.0.1", port },
        platform,
        probe,
        timeoutSec,
        offline,
      };
      const script = `import { passReachChecks } from ${JSON.stringify(MODULE)};
console.log(JSON.stringify(await passReachChecks(${JSON.stringify(record)}, ${JSON.stringify(options)})));`;
      const child = Bun.spawn(
        [...enter, realpathSync(process.execPath), "-e", script],
        {
          cwd: home,
          env: { HOME: home, PATH: "/usr/bin:/bin", ...env },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expectSpawnExit({ exitCode, stdout, stderr }, 0, "the report");
      expect(stdout + stderr).not.toContain(PLANTED);
      const checks = JSON.parse(stdout) as Check[];
      return (id: string) => checks.find((check) => check.id === id);
    }

    test("without a sandbox the private places and the open network are warnings, and nothing is sent", async () => {
      const of = await reach(homeWith("open"));
      const places = of("pass:claude-code:places");
      expect(places?.status).toBe("warn");
      expect(places?.detail).toMatch(
        /^reachable: ~\/\.aws, ~\/\.netrc, ~\/\.ssh;/,
      );
      expect(places?.detail).toContain("not there: ");
      expect(places?.detail).not.toContain("denied");
      expect(of("pass:claude-code:network")).toMatchObject({
        status: "warn",
        detail: expect.stringContaining("reachable: 127.0.0.1"),
      });
      expect(of("pass:claude-code:network")?.detail).toContain(
        "asked with one connection, nothing sent; --offline leaves it out",
      );
      expect(received).toEqual([]);
    });

    test("switched off, no connection opens and the network could not be tested, never denied", async () => {
      const tools = ["claude-code", "codex"];
      const before = opened;
      const of = await reach(homeWith("offline"), { tools, offline: true });
      expect(opened).toBe(before);
      for (const tool of tools)
        expect(of(`pass:${tool}:network`)).toEqual({
          id: `pass:${tool}:network`,
          status: "skip",
          detail: "could not be tested (switched off)",
        });
      expect(of("pass:claude-code:places")?.status).toBe("warn");
      await reach(homeWith("online"), { tools });
      expect(opened).toBe(before + 1);
    });

    test("the tool's own folder, which holds its sign-in, is reported too", async () => {
      const home = homeWith("own-folder", "drive: { codex_bypass: true }\n");
      mkdirSync(join(home, ".codex"));
      const of = await reach(home, { tools: ["codex"] });
      expect(of("pass:codex:places")?.detail).toContain("~/.codex");
      expect(of("pass:codex:places")?.status).toBe("warn");
    });

    test("a place that never answers is ended in time, and the ones that did answer are kept", async () => {
      const started = performance.now();
      const of = await reach(homeWith("hanging"), {
        probe: ["/bin/sh", "-c", "printf '.ssh\\tdenied\\t\\n'; sleep 60"],
        timeoutSec: 1,
      });
      expect(performance.now() - started).toBeLessThan(30_000);
      const places = of("pass:claude-code:places");
      expect(places?.status).toBe("skip");
      expect(places?.detail).toStartWith(
        "denied: ~/.ssh; could not be tested: ",
      );
      expect(places?.detail).toContain("~/.netrc (no answer in 1 s)");
      const none = await reach(homeWith("no-probe"), { probe: ["/nowhere"] });
      expect(none("pass:claude-code:places")?.detail).not.toContain("denied");
      expect(none("pass:claude-code:places")?.detail).toContain(
        "~/.ssh (the probe did not run)",
      );
    });

    test.skipIf(process.getuid?.() === 0)(
      "a place whose own mode refuses, which its owner can change, is not called denied",
      async () => {
        const home = homeWith("unlisted");
        chmodSync(join(home, ".ssh"), 0o111);
        chmodSync(join(home, ".aws"), 0o000);
        const of = await reach(home).finally(() => {
          for (const place of [".ssh", ".aws"])
            chmodSync(join(home, place), 0o700);
        });
        const detail = of("pass:claude-code:places")?.detail;
        expect(detail).not.toContain("denied");
        expect(detail).toContain("~/.aws (its mode refuses");
        expect(detail).toContain(
          "~/.ssh (it cannot be listed, but a file in it may open by name)",
        );
      },
    );

    test.skipIf(process.getuid?.() === 0)(
      "a link is followed to what refuses, and one that leads nowhere is not called denied",
      async () => {
        const home = homeWith("linked");
        const vault = join(home, "vault");
        mkdirSync(join(vault, "aws"), { recursive: true });
        const link = (target: string, name: string) => {
          rmSync(join(home, name), { recursive: true, force: true });
          symlinkSync(target, join(home, name));
        };
        link("vault/aws", ".aws");
        // A link to a link, whose `..` starts from where the first one leads.
        mkdirSync(join(home, "deep", "er"), { recursive: true });
        link("deep/er", "short");
        link("../../vault/aws", "deep/er/second");
        link("short/second", ".ssh");
        link("nowhere", ".netrc");
        link(".npmrc", ".npmrc");
        // Refused on the way, while what it leads to opens by its own name.
        mkdirSync(join(home, "shut"));
        mkdirSync(join(home, "open"));
        link("shut/../open", ".kube");
        const closed = [vault, join(home, "shut")];
        for (const folder of closed) chmodSync(folder, 0o000);
        const of = await reach(home).finally(() => {
          for (const folder of closed) chmodSync(folder, 0o700);
        });
        const detail = of("pass:claude-code:places")?.detail;
        expect(detail).not.toContain("denied");
        expect(detail).toStartWith("reachable: ~/.kube;");
        expect(detail).toContain("~/.aws (its mode refuses");
        expect(detail).toContain("~/.ssh (its mode refuses");
        expect(detail).toContain("~/.npmrc (ELOOP)");
        expect(detail).toMatch(/not there: [^;]*~\/\.netrc/);
        const opened = await reach(home);
        expect(opened("pass:claude-code:places")?.detail).toMatch(
          /^reachable: ~\/\.aws, ~\/\.kube, ~\/\.ssh;/,
        );
      },
    );

    test("a credential in the environment is named and its value is in no output", async () => {
      const of = await reach(homeWith("planted"), {
        env: {
          EXAMPLE_API_TOKEN: PLANTED,
          MAX_OUTPUT_TOKENS: "7",
          EMPTY_KEY: "",
        },
      });
      expect(of("pass:claude-code:environment")).toMatchObject({
        status: "warn",
        detail: "reachable: EXAMPLE_API_TOKEN",
      });
      const none = await reach(homeWith("clean"));
      expect(none("pass:claude-code:environment")?.status).toBe("pass");
    });

    test("a probe that cannot run could not be tested, and is never denied", async () => {
      const home = homeWith("unanswered");
      rmSync(join(home, ".ssh"), { recursive: true });
      // A link to itself opens for nobody, whatever the confinement.
      symlinkSync(join(home, ".ssh"), join(home, ".ssh"));
      const closed = Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: { data: (socket) => void socket.end() },
      });
      const { port } = closed;
      closed.stop(true);
      const of = await reach(home, { port });
      const places = of("pass:claude-code:places");
      expect(places?.detail).toContain("could not be tested: ~/.ssh (ELOOP)");
      expect(places?.detail).not.toContain("denied");
      const network = of("pass:claude-code:network");
      expect(network?.status).toBe("skip");
      expect(network?.detail).toStartWith("could not be tested: 127.0.0.1");
    });

    type CodexSandboxDrive =
      | string
      | { codex_bypass?: boolean; codex_pass_args?: string[] };
    type CodexSandboxRow = readonly [
      name: string,
      drive: CodexSandboxDrive,
      status: "warn" | "skip",
      detailIncludes?: string,
      detailExcludes?: string,
    ];
    const args = (...codex_pass_args: string[]): CodexSandboxDrive => ({
      codex_pass_args,
    });
    const bypass = (...codex_pass_args: string[]): CodexSandboxDrive =>
      codex_pass_args.length === 0
        ? { codex_bypass: true }
        : { codex_bypass: true, codex_pass_args };

    const codexSandboxCases: readonly CodexSandboxRow[] = [
      // Defaults, unreadable settings, and drive.codex_bypass
      ["unset drive settings", "", "skip", "Codex's own configuration decides"],
      [
        "unreadable drive settings",
        `drive: { codex_bypass: ${PLANTED} }\n`,
        "skip",
        "drive's settings do not read",
      ],
      ["drive.codex_bypass", bypass(), "warn"],
      [
        "bypass + hook trust",
        bypass("--dangerously-bypass-hook-trust"),
        "warn",
      ],
      [
        "bypass overrides valid --sandbox",
        bypass("--sandbox", "read-only"),
        "warn",
      ],
      [
        "bypass + invalid -c sandbox_mode",
        bypass("-c", "sandbox_mode=true"),
        "skip",
        "invalid sandbox_mode override",
      ],
      [
        "bypass + repeated --sandbox",
        bypass(
          "--sandbox",
          "workspace-write",
          "--sandbox",
          "danger-full-access",
        ),
        "skip",
        "repeats --sandbox",
      ],
      [
        "bypass + --approve-for-me conflict",
        bypass("--approve-for-me"),
        "skip",
        "conflicting flags",
      ],
      // Five previously wrong rows from Codex 0.180.0 verification
      [
        "repeated --sandbox",
        args("--sandbox", "workspace-write", "--sandbox", "danger-full-access"),
        "skip",
        "repeats --sandbox",
      ],
      [
        "repeated attached -s",
        args("-sworkspace-write", "-sdanger-full-access"),
        "skip",
        "repeats --sandbox",
      ],
      [
        "final boolean -c sandbox_mode=true",
        args(
          "-c",
          "sandbox_mode=danger-full-access",
          "-c",
          "sandbox_mode=true",
        ),
        "skip",
        "invalid sandbox_mode override",
      ],
      [
        'final empty -c sandbox_mode=""',
        args("-c", "sandbox_mode=danger-full-access", "-c", 'sandbox_mode=""'),
        "skip",
        "invalid sandbox_mode override",
      ],
      [
        'trailing quote fallback -c sandbox_mode=danger-full-access"',
        args("-c", 'sandbox_mode=danger-full-access"'),
        "warn",
      ],
      // Single --sandbox / -s forms and validation
      [
        "--sandbox danger-full-access",
        args("--sandbox", "danger-full-access"),
        "warn",
      ],
      [
        "--sandbox=danger-full-access",
        args("--sandbox=danger-full-access"),
        "warn",
      ],
      ["-s danger-full-access", args("-s", "danger-full-access"), "warn"],
      ["-s=danger-full-access", args("-s=danger-full-access"), "warn"],
      ["-sdanger-full-access", args("-sdanger-full-access"), "warn"],
      [
        "--sandbox read-only",
        args("--sandbox", "read-only"),
        "skip",
        "drive.codex_pass_args sets a sandbox",
        "Codex's own configuration decides",
      ],
      [
        "--sandbox bogus",
        args("--sandbox", "bogus"),
        "skip",
        "invalid --sandbox value",
      ],
      [
        "--sandbox= empty",
        args("--sandbox="),
        "skip",
        "invalid --sandbox value",
      ],
      ["-s= empty", args("-s="), "skip", "invalid --sandbox value"],
      [
        "repeated identical --sandbox",
        args(
          "--sandbox",
          "danger-full-access",
          "--sandbox",
          "danger-full-access",
        ),
        "skip",
        "repeats --sandbox",
      ],
      [
        "mixed --sandbox and -s",
        args("--sandbox", "workspace-write", "-s", "danger-full-access"),
        "skip",
        "repeats --sandbox",
      ],
      // -c / --config forms, TOML parsing, and Codex fallback
      [
        '-c sandbox_mode="danger-full-access"',
        args("-c", 'sandbox_mode="danger-full-access"'),
        "warn",
      ],
      [
        "--config sandbox_mode=danger-full-access",
        args("--config", "sandbox_mode=danger-full-access"),
        "warn",
      ],
      [
        "--config=sandbox_mode=danger-full-access",
        args("--config=sandbox_mode=danger-full-access"),
        "warn",
      ],
      [
        "-c=sandbox_mode='danger-full-access'",
        args("-c=sandbox_mode='danger-full-access'"),
        "warn",
      ],
      [
        "-csandbox_mode=danger-full-access",
        args("-csandbox_mode=danger-full-access"),
        "warn",
      ],
      [
        "TOML unicode escape",
        args("-c", 'sandbox_mode="danger\\u002dfull\\u002daccess"'),
        "warn",
      ],
      [
        "TOML multiline basic string",
        args("-c", 'sandbox_mode="""danger-full-access"""'),
        "warn",
      ],
      [
        "TOML multiline literal string",
        args("-c", "sandbox_mode='''danger-full-access'''"),
        "warn",
      ],
      [
        "unclosed leading quote fallback",
        args("-c", 'sandbox_mode="danger-full-access'),
        "warn",
      ],
      [
        "mismatched outer quotes fallback",
        args("-c", "sandbox_mode='danger-full-access\""),
        "warn",
      ],
      [
        "doubled outer quotes fallback",
        args("-c", 'sandbox_mode=""danger-full-access""'),
        "warn",
      ],
      [
        "unclosed quote does not decode escape",
        args("-c", 'sandbox_mode="danger\\u002dfull\\u002daccess'),
        "skip",
        "invalid sandbox_mode override",
      ],
      [
        "TOML string with #comment",
        args("-c", 'sandbox_mode="danger-full-access"#note'),
        "warn",
      ],
      [
        "unquoted #comment stays literal",
        args("-c", "sandbox_mode=danger-full-access#note"),
        "skip",
        "invalid sandbox_mode override",
      ],
      [
        "--config=sandbox_mode=workspace-write",
        args("--config=sandbox_mode=workspace-write"),
        "skip",
        "drive.codex_pass_args sets a sandbox",
        "Codex's own configuration decides",
      ],
      [
        "later -c full access overrides read-only",
        args(
          "-c",
          "sandbox_mode=read-only",
          "-c",
          "sandbox_mode=danger-full-access",
        ),
        "warn",
      ],
      [
        "later -c valid overrides earlier bool",
        args(
          "-c",
          "sandbox_mode=true",
          "-c",
          "sandbox_mode=danger-full-access",
        ),
        "warn",
      ],
      [
        "later -c read-only overrides full access",
        args(
          "-c",
          "sandbox_mode=danger-full-access",
          "-c",
          "sandbox_mode=read-only",
        ),
        "skip",
        "drive.codex_pass_args sets a sandbox",
      ],
      [
        "final empty fallback -c sandbox_mode=",
        args("-c", "sandbox_mode=danger-full-access", "-c", "sandbox_mode="),
        "skip",
        "invalid sandbox_mode override",
      ],
      [
        "earlier table -c sandbox_mode={a=1}",
        args(
          "-c",
          "sandbox_mode={a=1}",
          "-c",
          "sandbox_mode=danger-full-access",
        ),
        "skip",
        "invalid sandbox_mode override",
      ],
      [
        "nested -c sandbox_mode.x=1",
        args("-c", "sandbox_mode.x=1", "-c", "sandbox_mode=danger-full-access"),
        "skip",
        "invalid sandbox_mode override",
      ],
      [
        "-c missing =",
        args("-c", "missing_equals", "-c", "sandbox_mode=danger-full-access"),
        "skip",
        "without '='",
      ],
      [
        "-c empty key",
        args(
          "-c",
          "=danger-full-access",
          "-c",
          "sandbox_mode=danger-full-access",
        ),
        "skip",
        "empty key",
      ],
      [
        "-c unknown key",
        args("-c", "unknown_key=1", "-c", "sandbox_mode=danger-full-access"),
        "skip",
        "unknown -c/--config key",
      ],
      [
        "legacy -c profile=work",
        args("-c", "profile=work", "-c", "sandbox_mode=danger-full-access"),
        "skip",
        "legacy -c profile",
      ],
      [
        "-c default_permissions overrides -c sandbox_mode",
        args(
          "-c",
          "sandbox_mode=danger-full-access",
          "-c",
          "default_permissions=:workspace",
        ),
        "skip",
        "default_permissions",
      ],
      // Precedence, conflicts, and other codex exec 0.180.0 flags
      [
        "--sandbox workspace-write beats -c full access",
        args(
          "--sandbox",
          "workspace-write",
          "-c",
          "sandbox_mode=danger-full-access",
        ),
        "skip",
        "drive.codex_pass_args sets a sandbox",
      ],
      [
        "--sandbox full access beats valid -c read-only",
        args("--sandbox", "danger-full-access", "-c", "sandbox_mode=read-only"),
        "warn",
      ],
      [
        "--sandbox full access + invalid -c bool",
        args("--sandbox", "danger-full-access", "-c", "sandbox_mode=true"),
        "skip",
        "invalid sandbox_mode override",
      ],
      [
        "--approve-for-me overrides -c full access",
        args("-c", "sandbox_mode=danger-full-access", "--approve-for-me"),
        "skip",
        "drive.codex_pass_args sets a sandbox",
      ],
      [
        "--not-so-yolo overrides -c full access",
        args("-c", "sandbox_mode=danger-full-access", "--not-so-yolo"),
        "skip",
        "drive.codex_pass_args sets a sandbox",
      ],
      [
        "--sandbox + --approve-for-me conflict",
        args("--sandbox", "danger-full-access", "--approve-for-me"),
        "skip",
        "conflicting flags",
      ],
      [
        "accepted flags + -s danger-full-access",
        args(
          "--dangerously-bypass-hook-trust",
          "--effort",
          "high",
          "-c",
          "model_reasoning_effort=high",
          "-s",
          "danger-full-access",
        ),
        "warn",
      ],
      [
        "repeated single-use flag",
        args(
          "--dangerously-bypass-hook-trust",
          "--dangerously-bypass-hook-trust",
          "-s",
          "danger-full-access",
        ),
        "skip",
        "repeats a single-use option",
      ],
      [
        "unrecognized flag",
        args("--unknown-flag", "-s", "danger-full-access"),
        "skip",
        "unrecognized option",
      ],
      [
        "invalid enum value for another flag",
        args("--color", "bogus", "-s", "danger-full-access"),
        "skip",
        "invalid option value",
      ],
      [
        "--cloud + -c full access",
        args("--cloud", "-c", "sandbox_mode=danger-full-access"),
        "skip",
        "--cloud or --remote",
      ],
      [
        "--remote + -s full access",
        args("--remote", "ws://127.0.0.1:1", "-s", "danger-full-access"),
        "skip",
        "--cloud or --remote",
      ],
    ];

    test.each(
      codexSandboxCases.map(
        ([name, drive, status, detailIncludes, detailExcludes], index) =>
          [name, drive, status, detailIncludes, detailExcludes, index] as const,
      ),
    )(
      "Codex sandbox: %s",
      async (_name, drive, status, detailIncludes, detailExcludes, index) => {
        const yaml =
          typeof drive === "string"
            ? drive
            : `drive: ${JSON.stringify(drive)}\n`;
        const of = await reach(homeWith(`codex-case-${index}`, yaml), {
          tools: ["codex"],
        });
        for (const id of ["pass:codex:places", "pass:codex:network"]) {
          expect(of(id)?.status).toBe(status);
          if (status === "skip") {
            expect(of(id)?.detail).toStartWith("could not be tested: ");
            expect(of(id)?.detail).not.toContain("denied");
          }
          if (detailIncludes !== undefined)
            expect(of(id)?.detail).toContain(detailIncludes);
          if (detailExcludes !== undefined)
            expect(of(id)?.detail).not.toContain(detailExcludes);
        }
      },
    );

    test("a platform without a probe is skipped with its reason", async () => {
      const of = await reach(homeWith("elsewhere"), { platform: "win32" });
      expect(of("pass:*")).toMatchObject({
        status: "skip",
        detail: "what a drive's pass can reach is not probed on win32",
      });
    });

    test.skipIf(skipsIsolation("the reach of a confined pass"))(
      "a pass confined to its checkout is denied the places and the network",
      async () => {
        const home = homeWith("confined");
        // Another account's folder over each: one this account could reopen
        // would not be denied. The file leads into such a folder.
        rmSync(join(home, ".netrc"));
        symlinkSync("/root/.netrc", join(home, ".netrc"));
        const enter = [
          "/usr/bin/bwrap",
          ...["--unshare-net", "--ro-bind", "/", "/"],
          ...["--dev", "/dev", "--proc", "/proc"],
          ...["--ro-bind", home, home],
          ...["--ro-bind", "/root", join(home, ".aws")],
          ...["--ro-bind", "/root", join(home, ".ssh")],
          "--",
        ];
        const of = await reach(home, { enter });
        expect(of("pass:claude-code:places")).toMatchObject({
          status: "pass",
          detail: expect.stringMatching(
            /^denied: ~\/\.aws, ~\/\.netrc, ~\/\.ssh; not there: /,
          ),
        });
        expect(of("pass:claude-code:network")).toMatchObject({
          status: "pass",
          detail: expect.stringMatching(/^denied: 127\.0\.0\.1/),
        });
        const proxied = await reach(home, {
          enter,
          env: { https_proxy: `http://${PLANTED}@127.0.0.1:3128` },
        });
        expect(proxied("pass:claude-code:network")).toMatchObject({
          status: "skip",
          detail: expect.stringContaining("https_proxy names a proxy"),
        });
        const list = join(home, "no-interfaces");
        writeFileSync(list, "");
        const unlisted = await reach(home, {
          enter: [
            ...enter.slice(0, -1),
            ...["--tmpfs", "/proc", "--ro-bind", list, "/proc/net/dev", "--"],
          ],
        });
        expect(unlisted("pass:claude-code:network")?.detail).not.toContain(
          "denied",
        );
      },
    );
  },
);

describe.skipIf(
  skipsOnWindows("file-system", "the installed files carry POSIX modes"),
)("the installed doctor", () => {
  let suite: Suite;
  beforeAll(async () => {
    suite = await startSuite();
  }, 600_000);
  afterAll(() => suite?.stop());

  test("names what a pass without a sandbox reaches, beside the exit code it gave before", async () => {
    const m = makeMachine(suite, "pass-reach");
    // A Claude Code that notes what it was asked about its own traffic.
    const claude = join(m.home, "claude");
    const asked = join(m.home, "asked");
    const listed = [
      { id: "jig@jig", scope: "user", version: "1.0.0", enabled: true },
    ].map((entry) => ({ ...entry, installPath: m.plugin }));
    writeFileSync(
      claude,
      `#!/bin/sh\necho "\${CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC-unset}" >> '${asked}'\necho '${JSON.stringify(listed)}'\n`,
    );
    chmodSync(claude, 0o755);
    await installMachine(suite, m, suite.release, [
      "--tool",
      `claude-code=${m.plugin},${claude}`,
    ]);
    const asks = () => new Set(readFileSync(asked, "utf8").trim().split("\n"));
    const doctor = (extra: Record<string, string> = {}) =>
      runAs(suite, m, programOf(m), ["doctor", "--json"], extra, m.work);
    const before = await doctor();
    mkdirSync(join(m.home, ".ssh"));
    writeFileSync(
      join(m.jigHome, "jig.yaml"),
      "drive: { codex_bypass: true }\n",
    );
    const ran = await doctor({ EXAMPLE_API_TOKEN: PLANTED });
    expectSpawnExit(
      ran,
      before.exitCode,
      "doctor over a pass without a sandbox",
    );
    expect(ran.stdout + ran.stderr).not.toContain(PLANTED);
    const shown = await runAs(suite, m, programOf(m), ["doctor"], {}, m.work);
    expect(shown.stdout).not.toContain("Every check passes.");
    const { ok, checks } = JSON.parse(ran.stdout) as {
      ok: boolean;
      checks: Check[];
    };
    expect(ok).toBe(JSON.parse(before.stdout).ok);
    const of = (id: string) => checks.find((check) => check.id === id);
    expect(of("pass:codex:places")).toMatchObject({
      status: "warn",
      detail: expect.stringContaining("~/.ssh"),
    });
    expect(of("pass:codex:environment")).toMatchObject({
      status: "warn",
      detail: "reachable: EXAMPLE_API_TOKEN",
    });
    expect(of("pass:codex:network")).toBeDefined();
    expect(asks()).toEqual(new Set(["unset"]));
    rmSync(asked);
    const offline = await runAs(
      suite,
      m,
      programOf(m),
      ["doctor", "--offline"],
      {},
      m.work,
    );
    expectSpawnExit(offline, before.exitCode, "doctor without the connection");
    expect(offline.stdout).toMatch(
      /pass:codex:network\b.*could not be tested \(switched off\)/,
    );
    expect(offline.stdout).toMatch(/pass\s+plugin:claude-code: /);
    expect(readFileSync(asked, "utf8")).toBe("1\n1\n");
    const help = await runAs(
      suite,
      m,
      programOf(m),
      ["doctor", "--help"],
      {},
      m.work,
    );
    expect(help.stdout).toContain("opens one connection to 1.1.1.1:443");
    expect(help.stdout).toContain("--offline");
    expect(help.stdout).toContain("ask Claude Code not to");
    expect(help.stdout).not.toContain("ask the tools it starts not to");
  }, 240_000);
});
