/**
 * The agent-harness interface's contract (ADR-0026): every registered
 * harness, and a third one registered only here, answers each operation in
 * the shape its callers rely on; the registry finds each by what callers
 * hold; and Claude Code's and Codex's commands are the ones the dispatcher
 * and the drive have always run.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import {
  CLAUDE_MODEL_ID_MIN_VERSION,
  claudeCode,
  claudeModelIds,
  claudeProviderRouted,
} from "../agent-harness/claude-code.ts";
import { CODEX_BYPASS, codex } from "../agent-harness/codex.ts";
import {
  type AgentHarness,
  credentialVariables,
  defaultHarness,
  directoryVariables,
  harnessFor,
  harnessNamed,
  harnessOfProgram,
  harnessOfRuntime,
  harnesses,
  isHarnessName,
  isSessionMarker,
  registerHarness,
} from "../agent-harness/index.ts";
import { Defect } from "../outcome.ts";
import { FAKE_NAME, fakeHarness } from "./fake-harness.ts";

const unregister: Array<() => void> = [];
afterEach(() => {
  for (const undo of unregister.splice(0)) undo();
});

/** The harness under contract, registered for the test when it is not already. */
function registered(harness: AgentHarness): AgentHarness {
  if (harnessNamed(harness.name) === null)
    unregister.push(registerHarness(harness));
  return harness;
}

const UNDER_CONTRACT: readonly AgentHarness[] = [...harnesses(), fakeHarness];

describe("every harness keeps the interface's contract", () => {
  for (const candidate of UNDER_CONTRACT) {
    describe(candidate.name, () => {
      it("identifies itself by the names callers find it by", () => {
        const harness = registered(candidate);
        expect(harness.identify()).toMatchObject({
          name: harness.name,
          label: harness.label,
          program: harness.program,
          runtime: harness.runtime,
        });
        expect(harnessNamed(harness.name)).toBe(harness);
        expect(harnessFor(harness.name)).toBe(harness);
        expect(isHarnessName(harness.name)).toBe(true);
        expect(harnessOfRuntime(harness.runtime)).toBe(harness);
        expect(harnessOfProgram(`/opt/bin/${harness.program}`)).toBe(harness);
        expect(harnessOfProgram(`${harness.program}.exe`)).toBe(harness);
      });

      it("builds a pass that starts its program and ends on the prompt", () => {
        const harness = registered(candidate);
        const bare = harness.passCommand({ prompt: "do the round" });
        expect(harnessOfProgram(bare[0])).toBe(harness);
        expect(bare.at(-1)).toBe("do the round");
        const routed = harness.passCommand({
          prompt: "do the round",
          model: "m-1",
          effort: "high",
          hostArgs: ["--extra"],
          sessionId: "00000000-0000-4000-8000-000000000000",
          programVersion: null,
        });
        expect(routed.at(-1)).toBe("do the round");
        expect(routed.join(" ")).toContain(harness.model("m-1").join(" "));
        expect(routed.join(" ")).toContain(harness.effort("high").join(" "));
        expect(routed).toContain("--extra");
        const interactive = harness.interactiveCommand({
          prompt: "pick it up",
          model: "m-1",
        });
        expect(harnessOfProgram(interactive[0])).toBe(harness);
        expect(interactive.at(-1)).toBe("pick it up");
        expect(interactive.join(" ")).toContain(harness.model("m-1").join(" "));
        const resume = harness.resumeCommand("s-1");
        expect(harnessOfProgram(resume[0])).toBe(harness);
        expect(resume).toContain("s-1");
      });

      it("carries a skill's invocation in its prompt", () => {
        const harness = registered(candidate);
        // OpenCode discovers a skill by its frontmatter name, without the
        // plugin prefix.
        expect(harness.skillPrompt("/jig:steward")).toContain(
          harness.name === "opencode" ? "/steward" : "/jig:steward",
        );
      });

      it("names its model once, where its own words take it", () => {
        const harness = registered(candidate);
        const argv = harness.withModel(
          harness.passCommand({ prompt: "p" }),
          "m-2",
          null,
        );
        const words = harness.model("m-2");
        expect(argv.at(-1)).toBe("p");
        const starts = argv.filter((_, i) =>
          words.every((w, j) => argv[i + j] === w),
        );
        expect(starts.length).toBe(1);
        expect(harness.modelFlags).toContain(words[0] as string);
      });

      it("says what a launch carries and removes", () => {
        const harness = registered(candidate);
        const { environment } = harness;
        expect(environment.directoryVariable).toMatch(/^[A-Z][A-Z0-9_]*$/);
        expect(directoryVariables()).toContain(environment.directoryVariable);
        for (const name of environment.credentialVariables) {
          expect(credentialVariables()).toContain(name);
          expect(environment.isSessionMarker(name)).toBe(false);
        }
        for (const name of Object.keys(environment.sessionMarkers("/acct"))) {
          expect(environment.isSessionMarker(name)).toBe(true);
          expect(isSessionMarker(name)).toBe(true);
        }
      });

      it("reads no account from a directory that holds no login", () => {
        const harness = registered(candidate);
        const empty = mkdtempSync(join(tmpdir(), "jig-harness-contract-"));
        try {
          const identity = harness.accountIdentity({
            HOME: empty,
            [harness.environment.directoryVariable]: empty,
          });
          expect(identity.vendor).toBe(harness.name);
          if (identity.account === null)
            expect(identity.reason).toEqual(expect.any(String));
          else expect(identity.reason).toBeNull();
          expect(identity.provenance).not.toBe("");
        } finally {
          rmSync(empty, { recursive: true, force: true });
        }
      });

      it("finds no session or transcript where there is none", () => {
        const harness = registered(candidate);
        const walked: string[] = [];
        expect(
          harness.transcript({
            configDir: "/nowhere",
            session: "01234567-89ab-cdef-0123-456789abcdef",
            startedMs: 0,
            walk: (dir) => {
              walked.push(dir);
              return true;
            },
          }),
        ).toBeNull();
      });

      it("answers an operation it does not supply as not supplied", () => {
        const harness = registered(candidate);
        const usage = harness.usage("");
        const stop = harness.classifyStop(1, "");
        if (!harness.capabilities.usage)
          expect(usage).toMatchObject({
            ok: false,
            failure: { code: "not-supplied" },
          });
        if (!harness.capabilities.classifyStop)
          expect(stop).toMatchObject({
            ok: false,
            failure: { code: "not-supplied" },
          });
      });
    });
  }
});

describe("the registry", () => {
  it("lists Claude Code first, then Codex, each name, program and runtime once", () => {
    expect(harnesses().slice(0, 2)).toEqual([claudeCode, codex]);
    expect(defaultHarness()).toBe(claudeCode);
    for (const key of ["name", "program", "runtime"] as const) {
      const values = harnesses().map((h) => h[key]);
      expect(new Set(values).size).toBe(values.length);
    }
  });

  it("adds a harness until its registration is undone, and refuses a second of one name", () => {
    expect(isHarnessName(FAKE_NAME)).toBe(false);
    const undo = registerHarness(fakeHarness);
    try {
      expect(harnesses().at(-1)).toBe(fakeHarness);
      expect(() => registerHarness(fakeHarness)).toThrow(Defect);
    } finally {
      undo();
    }
    expect(harnessNamed(FAKE_NAME)).toBeNull();
    expect(() => harnessFor(FAKE_NAME)).toThrow(Defect);
  });

  it("finds nothing for a program, runtime or name no harness has", () => {
    expect(harnessOfProgram("my-wrapper.sh")).toBeNull();
    expect(harnessOfProgram("")).toBeNull();
    expect(harnessOfProgram(undefined)).toBeNull();
    expect(harnessOfRuntime(null)).toBeNull();
    expect(isHarnessName(7)).toBe(false);
  });
});

describe("Claude Code's and Codex's commands", () => {
  it("are the documented pass commands", () => {
    expect(
      claudeCode.passCommand({
        prompt: "p",
        sessionId: "s",
        model: "opus",
        effort: "high",
        hostArgs: ["--permission-mode", "auto"],
      }),
    ).toEqual([
      "claude",
      "--session-id",
      "s",
      "--model",
      "opus",
      "--effort",
      "high",
      "--permission-mode",
      "auto",
      "-p",
      "p",
    ]);
    expect(
      codex.passCommand({
        prompt: "p",
        sessionId: "s",
        model: "gpt-x",
        effort: "high",
        bypass: true,
        hostArgs: ["--dangerously-bypass-hook-trust"],
        programVersion: null,
      }),
    ).toEqual([
      "codex",
      "exec",
      CODEX_BYPASS,
      "--dangerously-bypass-hook-trust",
      "-m",
      "gpt-x",
      "-c",
      'model_reasoning_effort="high"',
      "p",
    ]);
    expect(claudeCode.passCommand({ prompt: "p", bypass: true })).toEqual([
      "claude",
      "-p",
      "p",
    ]);
  });

  it("give Codex its effort as its version takes it (#4915)", () => {
    const request = (programVersion: string | null) => ({
      prompt: "p",
      model: "gpt-x",
      effort: "high",
      programVersion,
    });
    for (const version of [
      "0.180.0",
      "0.180.0+build.1",
      "codex-cli 0.180.0",
      "0.181.0",
    ])
      expect(codex.passCommand(request(version))).toEqual([
        "codex",
        "exec",
        "-m",
        "gpt-x",
        "--effort",
        "high",
        "p",
      ]);
    for (const version of ["0.159.0", "0.179.0", "0.180.0-alpha.1", null])
      expect(codex.passCommand(request(version))).toEqual([
        "codex",
        "exec",
        "-m",
        "gpt-x",
        "-c",
        'model_reasoning_effort="high"',
        "p",
      ]);
    expect(
      codex.passCommand({ prompt: "p", programVersion: "0.180.0" }),
    ).toEqual(["codex", "exec", "p"]);
  });

  it("reads Codex's effort spelling from the program when the caller gives no version, for a headless pass only (#4915)", () => {
    const bin = mkdtempSync(join(tmpdir(), "jig-codex-bin-"));
    const ran = join(bin, "ran");
    const codexUrl = new URL("../agent-harness/codex.ts", import.meta.url).href;
    const child = (command: "passCommand" | "interactiveCommand") => `
      const { codex } = await import(${JSON.stringify(codexUrl)});
      const request = { prompt: "p", model: "gpt-x", effort: "high" };
      process.stdout.write(JSON.stringify(codex.${command}(request)));
    `;
    const command = (which: "passCommand" | "interactiveCommand") => {
      const done = Bun.spawnSync([process.execPath, "-e", child(which)], {
        env: {
          ...process.env,
          PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expectSpawnExit(done, 0, "codex command child");
      return JSON.parse(done.stdout.toString()) as string[];
    };
    const says = (version: string) =>
      writeFakeProgram(
        join(bin, "codex"),
        `#!/bin/sh\n: > '${ran}'\nif [ "$1" = --version ]; then echo "codex-cli ${version}"; exit 0; fi\nexit 1\n`,
      );
    const override = ["-c", 'model_reasoning_effort="high"'];
    // Windows asks the program nothing (`codexProgramVersion`), so a pass
    // there keeps the override whatever the program would say.
    const flag = process.platform === "win32" ? override : ["--effort", "high"];
    try {
      says("0.180.0");
      expect(command("passCommand")).toEqual([
        "codex",
        "exec",
        "-m",
        "gpt-x",
        ...flag,
        "p",
      ]);
      says("0.179.0");
      expect(command("passCommand")).toEqual([
        "codex",
        "exec",
        "-m",
        "gpt-x",
        ...override,
        "p",
      ]);
      // A Codex that fails says nothing about its version, also when it
      // printed one first.
      for (const script of ["exit 2", 'echo "codex-cli 0.180.0"; exit 2']) {
        writeFakeProgram(join(bin, "codex"), `#!/bin/sh\n${script}\n`);
        expect(command("passCommand")).toEqual([
          "codex",
          "exec",
          "-m",
          "gpt-x",
          ...override,
          "p",
        ]);
      }
      // The interactive `codex` of 0.180.0 refuses `--effort` ("unexpected
      // argument"): only `codex exec` takes it, so a session keeps the
      // override on every version and asks the program nothing.
      says("0.180.0");
      rmSync(ran, { force: true });
      expect(command("interactiveCommand")).toEqual([
        "codex",
        "-m",
        "gpt-x",
        ...override,
        "p",
      ]);
      expect(existsSync(ran)).toBe(false);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("run a skill as each takes it, and resume a session", () => {
    expect(claudeCode.skillPrompt("/jig:do-item 7")).toBe("/jig:do-item 7");
    expect(codex.skillPrompt("/jig:do-item 7")).toBe(
      "Use the jig:do-item skill: /jig:do-item 7",
    );
    expect(claudeCode.resumeCommand("s")).toEqual(["claude", "--resume", "s"]);
    expect(codex.resumeCommand("s")).toEqual(["codex", "resume", "s"]);
  });

  it("place a model where each takes it", () => {
    expect(claudeCode.withModel(["claude", "-p", "x"], "opus", null)).toEqual([
      "claude",
      "--model",
      "opus",
      "-p",
      "x",
    ]);
    expect(codex.withModel(["codex", "exec", "x"], "gpt-x", 3)).toEqual([
      "codex",
      "exec",
      "-m",
      "gpt-x",
      "x",
    ]);
  });

  it("recognises a compatible subscription client by its version and keeps alias-only launchers", () => {
    const account = mkdtempSync(join(tmpdir(), "jig-claude-account-"));
    try {
      expect(CLAUDE_MODEL_ID_MIN_VERSION).toBe("2.1.285");
      expect(
        claudeModelIds("/opt/claude/versions/2.1.400/claude", {
          CLAUDE_CONFIG_DIR: account,
        }),
      ).toBe(true);
    } finally {
      rmSync(account, { recursive: true, force: true });
    }
    expect(claudeModelIds("/opt/claude/versions/2.1.200/claude")).toBe(false);
    expect(claudeModelIds(undefined)).toBe(false);
    const work = mkdtempSync(join(tmpdir(), "jig-claude-dir-"));
    try {
      const wrappedDir = join(work, "release-2.1.354", "bin");
      mkdirSync(wrappedDir, { recursive: true });
      const wrapped = writeFakeProgram(
        join(wrappedDir, "claude"),
        '#!/bin/sh\necho "2.1.200 (Claude Code)"\n',
      );
      expect(
        claudeModelIds(
          wrapped,
          { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: work },
          work,
        ),
      ).toBe(false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
    expect(
      claudeModelIds("/opt/claude/versions/2.1.354/claude", {
        ANTHROPIC_BASE_URL: "https://gateway.example.test",
      }),
    ).toBe(false);
    expect(
      claudeModelIds("/opt/claude/versions/2.1.354/claude", {
        JIG_PROVIDER_IDENTITY: "provider:example:0123456789ab",
      }),
    ).toBe(false);
    expect(
      claudeModelIds("/opt/claude/versions/2.1.354/claude", {
        CLAUDE_CODE_USE_BEDROCK: "1",
      }),
    ).toBe(false);
  });

  it("uses the launcher on PATH even when the parent reports a version", () => {
    const bin = mkdtempSync(join(tmpdir(), "jig-claude-bin-"));
    const account = join(bin, "account");
    mkdirSync(account);
    const writesLauncher = (body: string) =>
      writeFakeProgram(join(bin, "claude"), `#!/bin/sh\n${body}\n`);
    const reports = (version: string) =>
      writesLauncher(`[ "$1" = --version ] && echo '${version} (Claude Code)'`);
    const ids = (env: Record<string, string> = {}) =>
      claudeModelIds(
        "claude",
        { PATH: bin, CLAUDE_CONFIG_DIR: account, ...env },
        bin,
      );
    try {
      for (const script of ["exit 2", "echo unknown"]) {
        writesLauncher(script);
        expect(
          ids({
            CLAUDE_CODE_EXECPATH: "/opt/claude/versions/2.1.354",
            CLAUDE_CODE_VERSION: "2.1.354",
          }),
        ).toBe(false);
      }
      reports("2.1.354");
      expect(ids()).toBe(true);
      reports("2.1.200");
      expect(ids()).toBe(false);
      expect(
        ids({ CLAUDE_CODE_EXECPATH: "/opt/claude/versions/2.1.354" }),
      ).toBe(false);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("bounds the time spent on a slow executable's version probe", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-claude-probe-"));
    try {
      const claude = writeFakeProgram(
        join(dir, "claude"),
        '#!/usr/bin/env bun\nawait Bun.sleep(3000); console.log("2.1.354");\n',
      );
      const started = performance.now();
      expect(
        claudeModelIds(
          claude,
          { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: dir },
          dir,
        ),
      ).toBe(false);
      expect(performance.now() - started).toBeLessThan(2500);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the alias when the checkout's settings route the client elsewhere or a model mapping applies", () => {
    const home = mkdtempSync(join(tmpdir(), "jig-claude-checkout-"));
    const account = join(home, "account");
    const checkout = join(home, "checkout");
    mkdirSync(account);
    mkdirSync(join(checkout, ".claude"), { recursive: true });
    const env = { CLAUDE_CONFIG_DIR: account };
    const ids = (extra: Record<string, string> = {}) =>
      claudeModelIds(
        "/opt/claude/versions/2.1.354/claude",
        { ...env, ...extra },
        checkout,
      );
    const checkoutSettings = (name: string, settings: unknown) =>
      writeFileSync(join(checkout, ".claude", name), JSON.stringify(settings));
    try {
      expect(ids()).toBe(true);
      expect(claudeProviderRouted(env, checkout)).toBe(false);
      expect(ids({ ANTHROPIC_DEFAULT_OPUS_MODEL: "marker" })).toBe(false);
      checkoutSettings("settings.json", {
        env: { ANTHROPIC_BASE_URL: "https://gateway.example.test" },
      });
      expect(ids()).toBe(false);
      expect(claudeProviderRouted(env, checkout)).toBe(true);
      checkoutSettings("settings.json", {});
      checkoutSettings("settings.local.json", {
        env: { CLAUDE_CODE_USE_BEDROCK: "1" },
      });
      expect(claudeProviderRouted(env, checkout)).toBe(true);
      checkoutSettings("settings.local.json", {});
      writeFileSync(
        join(account, "settings.json"),
        JSON.stringify({ env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "marker" } }),
      );
      expect(ids()).toBe(false);
      expect(claudeProviderRouted(env, checkout)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps the alias when the account's settings.json routes the client elsewhere or cannot be read", () => {
    const home = mkdtempSync(join(tmpdir(), "jig-claude-settings-"));
    const account = join(home, "account");
    mkdirSync(account);
    const settings = (text: string) =>
      writeFileSync(join(account, "settings.json"), text);
    const ids = () =>
      claudeModelIds("/opt/claude/versions/2.1.354/claude", {
        CLAUDE_CONFIG_DIR: account,
      });
    try {
      settings(JSON.stringify({ env: { DISABLE_TELEMETRY: "1" } }));
      expect(ids()).toBe(true);
      settings(
        JSON.stringify({
          env: { ANTHROPIC_BASE_URL: "https://gateway.example.test" },
        }),
      );
      expect(ids()).toBe(false);
      settings(JSON.stringify({ env: { CLAUDE_CODE_USE_VERTEX: "1" } }));
      expect(ids()).toBe(false);
      settings("{ not json");
      expect(ids()).toBe(false);
      mkdirSync(join(home, ".claude"));
      writeFileSync(
        join(home, ".claude", "settings.json"),
        JSON.stringify({ env: { CLAUDE_CODE_USE_FOUNDRY: "1" } }),
      );
      expect(
        claudeModelIds("/opt/claude/versions/2.1.354/claude", {
          HOME: home,
        }),
      ).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("omits live account credentials and config directory when probing --version", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-claude-probe-env-"));
    const account = join(dir, "account");
    const seen = join(dir, "seen.json");
    mkdirSync(account);
    try {
      const claude = writeFakeProgram(
        join(dir, "claude"),
        [
          "#!/usr/bin/env bun",
          "import { writeFileSync } from 'node:fs';",
          `writeFileSync(${JSON.stringify(seen)}, JSON.stringify({`,
          "  configDir: process.env.CLAUDE_CONFIG_DIR ?? null,",
          "  oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,",
          "  apiKey: process.env.ANTHROPIC_API_KEY ?? null,",
          "  driveVar: process.env.DRIVE_PR_TEST_PROJ_DIR ?? null,",
          "}));",
          'console.log("2.1.354 (Claude Code)");',
        ].join("\n"),
      );
      expect(
        claudeModelIds(
          claude,
          {
            PATH: process.env.PATH,
            CLAUDE_CONFIG_DIR: account,
            CLAUDE_CODE_OAUTH_TOKEN: "secret-oauth",
            ANTHROPIC_API_KEY: "secret-api-key",
            DRIVE_PR_TEST_PROJ_DIR: "/tmp/proj",
          },
          dir,
        ),
      ).toBe(true);
      const envSeen = JSON.parse(readFileSync(seen, "utf8")) as Record<
        string,
        string | null
      >;
      expect(envSeen.configDir).not.toBe(account);
      expect(envSeen.oauth).toBeNull();
      expect(envSeen.apiKey).toBeNull();
      expect(envSeen.driveVar).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accounts for explicit --settings files, inline JSON and unreadable paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-claude-arg-settings-"));
    const account = join(dir, "account");
    const gatewayFile = join(dir, "gateway.json");
    const mappingFile = join(dir, "mapping.json");
    const benignFile = join(dir, "benign.json");
    mkdirSync(account);
    writeFileSync(
      gatewayFile,
      JSON.stringify({
        env: { ANTHROPIC_BASE_URL: "https://gw.example.test" },
      }),
    );
    writeFileSync(
      mappingFile,
      JSON.stringify({ env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "marker" } }),
    );
    writeFileSync(
      benignFile,
      JSON.stringify({ env: { DISABLE_TELEMETRY: "1" } }),
    );
    const env = { CLAUDE_CONFIG_DIR: account };
    const program = "/opt/claude/versions/2.1.354/claude";
    const callIds = (argv: string[]) => claudeModelIds(program, env, dir, argv);
    const callRouted = (argv: string[]) => claudeProviderRouted(env, dir, argv);
    try {
      expect(callIds([program, "--settings", benignFile, "-p", "hi"])).toBe(
        true,
      );
      expect(callRouted([program, "--settings", benignFile, "-p", "hi"])).toBe(
        false,
      );
      expect(callIds([program, "--settings", gatewayFile, "-p", "hi"])).toBe(
        false,
      );
      expect(callRouted([program, "--settings", gatewayFile, "-p", "hi"])).toBe(
        true,
      );
      expect(callIds([program, `--settings=${gatewayFile}`, "-p", "hi"])).toBe(
        false,
      );
      expect(callIds([program, "--settings", "gateway.json", "-p", "hi"])).toBe(
        false,
      );
      expect(
        callIds([
          program,
          "--settings",
          '{"env":{"CLAUDE_CODE_USE_VERTEX":"1"}}',
          "-p",
          "hi",
        ]),
      ).toBe(false);
      expect(
        callRouted([
          program,
          "--settings",
          '{"env":{"CLAUDE_CODE_USE_VERTEX":"1"}}',
          "-p",
          "hi",
        ]),
      ).toBe(true);
      expect(callIds([program, "--settings", mappingFile, "-p", "hi"])).toBe(
        false,
      );
      expect(callRouted([program, "--settings", mappingFile, "-p", "hi"])).toBe(
        false,
      );
      expect(
        callIds([program, "--settings", join(dir, "missing.json"), "-p", "hi"]),
      ).toBe(false);
      expect(
        callRouted([
          program,
          "--settings",
          join(dir, "missing.json"),
          "-p",
          "hi",
        ]),
      ).toBe(true);
      expect(callIds([program, "--settings"])).toBe(false);
      expect(callRouted([program, "--settings"])).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
