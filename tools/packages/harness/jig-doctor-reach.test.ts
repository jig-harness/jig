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
      detailIncludes?: readonly string[],
      detailExcludes?: readonly string[],
    ];
    const args = (...codex_pass_args: string[]): CodexSandboxDrive => ({
      codex_pass_args,
    });
    const bypass = (...codex_pass_args: string[]): CodexSandboxDrive =>
      codex_pass_args.length === 0
        ? { codex_bypass: true }
        : { codex_bypass: true, codex_pass_args };
    const UNREAD = "your own arguments decide, Jig does not read them";
    const ASKED_PASS =
      "you asked for full access through drive.codex_pass_args";
    const ASKED_BYPASS = "you asked for full access through drive.codex_bypass";

    const codexSandboxCases: readonly CodexSandboxRow[] = [
      // (3) Nothing naming a sandbox, permission profile, or config override
      [
        "unset drive settings",
        "",
        "skip",
        ["Codex's own configuration decides"],
      ],
      [
        "unrelated flag (--dangerously-bypass-hook-trust)",
        args("--dangerously-bypass-hook-trust"),
        "skip",
        ["Codex's own configuration decides"],
      ],
      [
        "other option value looking like --sandbox",
        args("-o", "--sandbox=danger-full-access"),
        "skip",
        ["Codex's own configuration decides"],
      ],
      [
        "unreadable drive settings",
        `drive: { codex_bypass: ${PLANTED} }\n`,
        "skip",
        ["drive's settings do not read"],
      ],
      // (1) Exact full-access forms: drive.codex_bypass or one --sandbox/-s danger-full-access
      ["drive.codex_bypass", bypass(), "warn", [ASKED_BYPASS]],
      [
        "--sandbox danger-full-access",
        args("--sandbox", "danger-full-access"),
        "warn",
        [ASKED_PASS],
      ],
      [
        "--sandbox=danger-full-access",
        args("--sandbox=danger-full-access"),
        "warn",
        [ASKED_PASS],
      ],
      [
        "-s danger-full-access",
        args("-s", "danger-full-access"),
        "warn",
        [ASKED_PASS],
      ],
      [
        "-s=danger-full-access",
        args("-s=danger-full-access"),
        "warn",
        [ASKED_PASS],
      ],
      [
        "-sdanger-full-access",
        args("-sdanger-full-access"),
        "warn",
        [ASKED_PASS],
      ],
      // (2) Any other sandbox, permission profile, or config override (name only, never value)
      [
        "--sandbox read-only",
        args("--sandbox", "read-only"),
        "skip",
        ["--sandbox", UNREAD],
        ["read-only", "Codex's own configuration decides"],
      ],
      [
        "repeated identical --sandbox",
        args(
          "--sandbox",
          "danger-full-access",
          "--sandbox",
          "danger-full-access",
        ),
        "skip",
        ["--sandbox", UNREAD],
        ["danger-full-access"],
      ],
      [
        "--sandbox + --approve-for-me",
        args("--sandbox", "danger-full-access", "--approve-for-me"),
        "skip",
        ["--sandbox, --approve-for-me", UNREAD],
      ],
      [
        "--approve-for-me",
        args("--approve-for-me"),
        "skip",
        ["--approve-for-me", UNREAD],
      ],
      [
        "--not-so-yolo",
        args("--not-so-yolo"),
        "skip",
        ["--not-so-yolo", UNREAD],
      ],
      ["--full-auto", args("--full-auto"), "skip", ["--full-auto", UNREAD]],
      [
        "--profile hides value",
        args("--profile", PLANTED),
        "skip",
        ["--profile", UNREAD],
      ],
      ["-p hides value", args(`-p${PLANTED}`), "skip", ["-p", UNREAD]],
      [
        "--config hides key and value",
        args(`--config=sandbox_mode=${PLANTED}`),
        "skip",
        ["--config", UNREAD],
        ["sandbox_mode"],
      ],
      [
        "-c sandbox_mode=danger-full-access",
        args("-c", "sandbox_mode=danger-full-access"),
        "skip",
        ["-c", UNREAD],
        ["sandbox_mode", "danger-full-access"],
      ],
      [
        "--sandbox workspace-write + -c sandbox_mode=danger-full-access",
        args(
          "--sandbox",
          "workspace-write",
          "-c",
          "sandbox_mode=danger-full-access",
        ),
        "skip",
        ["--sandbox, -c", UNREAD],
        ["workspace-write", "sandbox_mode"],
      ],
      // Five wrong rows of the first independent check
      [
        "repeated --sandbox",
        args("--sandbox", "workspace-write", "--sandbox", "danger-full-access"),
        "skip",
        ["--sandbox", UNREAD],
        ["workspace-write", "danger-full-access"],
      ],
      [
        "repeated attached -s",
        args("-sworkspace-write", "-sdanger-full-access"),
        "skip",
        ["-s", UNREAD],
        ["workspace-write", "danger-full-access"],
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
        ["-c", UNREAD],
        ["sandbox_mode"],
      ],
      [
        'final empty -c sandbox_mode=""',
        args("-c", "sandbox_mode=danger-full-access", "-c", 'sandbox_mode=""'),
        "skip",
        ["-c", UNREAD],
        ["sandbox_mode"],
      ],
      [
        'trailing quote -c sandbox_mode=danger-full-access"',
        args("-c", 'sandbox_mode=danger-full-access"'),
        "skip",
        ["-c", UNREAD],
        ["sandbox_mode"],
      ],
      // Five wrong rows of the second independent check
      [
        "-s danger-full-access + -c default_permissions=:workspace",
        args(
          "-s",
          "danger-full-access",
          "-c",
          "default_permissions=:workspace",
        ),
        "warn",
        [ASKED_PASS],
        ["default_permissions"],
      ],
      [
        "bypass + -c default_permissions=:workspace",
        bypass("-c", "default_permissions=:workspace"),
        "warn",
        [ASKED_BYPASS],
        ["default_permissions"],
      ],
      [
        "-c default_permissions=:danger-full-access",
        args("-c", "default_permissions=:danger-full-access"),
        "skip",
        ["-c", UNREAD],
        ["default_permissions"],
      ],
      [
        "-s danger-full-access + invalid -c model_context_window=false",
        args("-s", "danger-full-access", "-c", "model_context_window=false"),
        "warn",
        [ASKED_PASS],
      ],
      [
        "-s danger-full-access + unknown --enable feature",
        args("-s", "danger-full-access", "--enable", "invalid_fixture_flag"),
        "warn",
        [ASKED_PASS],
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
          for (const text of detailIncludes ?? [])
            expect(of(id)?.detail).toContain(text);
          for (const text of detailExcludes ?? [])
            expect(of(id)?.detail).not.toContain(text);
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
