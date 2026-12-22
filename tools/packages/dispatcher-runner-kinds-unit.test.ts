// Configuration validation and sign-in isolation unit tests for the runner
// kinds added beyond Claude/Codex: antigravity, opencode (#4121), and claude
// with a custom baseUrl (#4122).
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  parseHostConfig,
  type Runner,
} from "../../packages/dispatcher/src/host/config.ts";
import { holdAlone } from "../../packages/dispatcher/src/host/process.ts";
import {
  reportLimit,
  storedLimits,
} from "../../packages/dispatcher/src/host/quotas.ts";
import {
  CLAUDE_SIGN_IN,
  openRunners,
  type Skip,
} from "../../packages/dispatcher/src/host/runners.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "jig-kinds-unit-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function script(name: string, body: string): string {
  const file = join(scratch, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

const RUNNER: Runner = {
  name: "claude",
  kind: "claude",
  model: "claude-sonnet-5-5",
  procedure: "do-item",
  minutes: 60,
  slots: 2,
};

const DIGEST = `sha256:${"a".repeat(64)}`;
const BASE_CONFIG = {
  instance: "hub",
  state: "/srv/jig",
  harness: {
    program: "/opt/jig",
    manifestDigest: DIGEST,
    packageDigest: DIGEST,
  },
  repositories: { "acme/app": "/srv/app" },
  git: "/usr/bin/git",
  gh: "/usr/bin/gh",
};
const EXECUTION = { model: "m", procedure: "do-item", minutes: 60 };

describe("runner kinds sign-in isolation and skip recovery", () => {
  const harness = (said: string) => ({
    program: script(`limits-${crypto.randomUUID()}`, said),
    manifestDigest: "",
    packageDigest: "",
  });
  const limits = (state: string, resetsAtMs: number | null) =>
    `echo '${JSON.stringify({ schema: "jig-runner-limits/v1", state, resetsAtMs, reason: "Said so" })}'`;
  const { signal } = new AbortController();
  const nowMs = 1_000_000;
  const clock = { now: () => nowMs, sleep: () => Promise.resolve() };
  const codexHome = join(scratch, "codex");
  mkdirSync(codexHome, { recursive: true });
  const codex: Runner = {
    ...RUNNER,
    name: "codex",
    kind: "codex",
    model: "gpt-6.2-sol",
    signIn: codexHome,
  };
  const claude: Runner = { ...RUNNER, name: "claude", kind: "claude" };

  test.each(["codex", "claude", "antigravity", "opencode"] as const)(
    "reconciles a learned %s refusal only with a fresh complete usage reading",
    async (kind) => {
      const group = kind === "antigravity" ? "gemini" : undefined;
      const state = mkdtempSync(join(scratch, "early-reset-"));
      const runner: Runner = {
        ...(kind === "codex" ? codex : claude),
        kind,
        model: kind === "antigravity" ? "gemini-4-neon-high" : codex.model,
      };
      const complete =
        kind === "opencode"
          ? (["short", "weekly", "monthly"] as const)
          : (["short", "weekly"] as const);
      const answer = join(state, "usage.json");
      let time = nowMs;
      const resetsAtMs = time + 7 * 86_400_000;
      const readings = (
        names: readonly ("short" | "weekly" | "monthly")[],
        usedPercent: number,
        fields: object = {},
      ) =>
        writeFileSync(
          answer,
          JSON.stringify({
            schema: "jig-runner-limits/v1",
            state: "ok",
            resetsAtMs: null,
            reason: "Usage reading",
            windows: names.map((name) => ({
              name,
              group,
              usedPercent,
              resetsAtMs,
            })),
            ...fields,
          }),
        );
      const options = {
        config: {
          harness: harness(`cat "${answer}"`),
          runners: [runner],
          state,
          instance: "test",
        },
        unitSignIn: {
          [CLAUDE_SIGN_IN]: "fixture",
          JIG_ANTIGRAVITY_HOME: scratch,
          JIG_OPENCODE_KEY_FILE: join(state, "fixture.key"),
          JIG_OPENCODE_BASE_URL: "https://example.invalid/zen/go",
        },
        clock: { ...clock, now: () => time },
        log: () => undefined,
        changed: () => undefined,
      };
      const refuse = (runners: ReturnType<typeof openRunners>) =>
        runners.learn(runner, {
          kind: "refused",
          code: "budget-exhausted",
          reason: "Account is spent",
          retryAtMs: resetsAtMs,
        });
      const first = openRunners(options);
      refuse(first);
      const restarted = openRunners(options);
      expect(restarted.canLaunch(runner)).toBe(false);

      time += 240_001;
      readings(complete, 0, { readAtMs: nowMs - 1 });
      await restarted.refreshBudgets(signal);
      expect(restarted.canLaunch(runner)).toBe(false);

      time += 240_001;
      readings(["short"], 0);
      await restarted.refreshBudgets(signal);
      expect(restarted.canLaunch(runner)).toBe(false);

      time += 240_001;
      readings(complete, 0, { state: "unknown" });
      await restarted.refreshBudgets(signal);
      expect(restarted.canLaunch(runner)).toBe(false);

      time += 240_001;
      readings(complete, 100);
      await restarted.refreshBudgets(signal);
      expect(restarted.canLaunch(runner)).toBe(false);

      time += 240_001;
      if (kind === "claude")
        readings(["weekly"], 0, {
          idleWindows: [{ name: "short", usedPercent: 0 }],
        });
      else readings(complete, 0);
      await restarted.refreshBudgets(signal);
      expect(restarted.canLaunch(runner)).toBe(true);
      expect(openRunners(options).canLaunch(runner)).toBe(true);

      refuse(restarted);
      time += 2_000;
      await restarted.refreshBudgets(signal);
      expect(restarted.canLaunch(runner)).toBe(false);
      if (kind === "opencode") {
        const path = storedLimits(options.config).fileOf(
          runner,
          options.unitSignIn.JIG_OPENCODE_KEY_FILE,
        );
        expect(existsSync(path)).toBe(true);
        reportLimit(options.config, runner, time, resetsAtMs + 1);
        expect(restarted.canLaunch(runner)).toBe(false);
        time += 240_001;
        await restarted.refreshBudgets(signal);
        expect(existsSync(path)).toBe(false);
        expect(restarted.canLaunch(runner)).toBe(false);
      }
    },
  );

  test("a recovered refusal keeps the minimum retry interval after a past provider reset", () => {
    let time = nowMs;
    const options = {
      config: { harness: harness("exit 1"), runners: [codex] },
      unitSignIn: {},
      clock: { ...clock, now: () => time },
      log: () => undefined,
      changed: () => undefined,
    };
    const saved = openRunners(options).savedRefusal(codex)({
      kind: "refused",
      code: "budget-exhausted",
      reason: "Account is spent",
      retryAtMs: nowMs - 1,
    });
    const restarted = openRunners(options);
    time += 1_000;
    restarted.learnSaved(saved);
    expect(restarted.canLaunch(codex)).toBe(false);
    time = nowMs + 60_001;
    expect(restarted.canLaunch(codex)).toBe(true);
  });

  test("clear-limit clears only the named account with the dispatcher stopped", () => {
    const state = mkdtempSync(join(scratch, "clear-limit-"));
    const other = { ...codex, name: "other", signIn: join(state, "other") };
    const config = {
      ...BASE_CONFIG,
      state,
      runners: [codex, other],
    };
    const file = join(state, "host.json");
    writeFileSync(file, JSON.stringify(config));
    const reset = { untilMs: nowMs + 86_400_000, refusedAtMs: nowMs };
    const stored = storedLimits(config);
    const credential = join(codexHome, "auth.json");
    const otherCredential = join(other.signIn, "auth.json");
    stored.remember(codex, credential, "stamp", reset);
    stored.remember(other, otherCredential, "stamp", reset);
    const clear = () =>
      Bun.spawnSync([
        process.execPath,
        join(import.meta.dir, "../../packages/dispatcher/src/main.ts"),
        "clear-limit",
        "--config",
        file,
        "--runner",
        codex.name,
      ]);
    {
      using _lock = holdAlone(join(state, `${config.instance}.lock`));
      const held = clear();
      expectSpawnExit(held, 1);
      expect(held.stderr.toString()).toContain("already runs");
    }
    expect(stored.learned(codex, credential, "stamp")).toEqual(reset);
    expectSpawnExit(clear(), 0);
    expect(stored.learned(codex, credential, "stamp")).toBeUndefined();
    expect(stored.learned(other, otherCredential, "stamp")).toEqual(reset);
  });

  test.each([
    [
      "echo 'jig: version-incompatible: the installation record is inside the current working directory' >&2; exit 4",
      "version-incompatible",
    ],
    [
      "echo 'Usage: jig --help' >&2; echo 'Error: Unexpected option or subcommand: `limits`.' >&2; exit 2",
      null,
    ],
    ["echo '{'", "invalid JSON"],
  ])(
    "logs a failed limits look once per runner and leaves it usable (%s)",
    async (said, reason) => {
      const events: { event: string; details: object | undefined }[] = [];
      const runners = openRunners({
        config: { harness: harness(said), runners: [codex, claude] },
        unitSignIn: {},
        clock,
        log: (event, details) => events.push({ event, details }),
        changed: () => undefined,
      });
      expect(await runners.ready(codex, signal)).toEqual({
        CODEX_HOME: codexHome,
      });
      expect(await runners.ready(codex, signal)).toBeDefined();
      expect(await runners.ready(claude, signal)).toBeDefined();
      expect(
        events.map(({ event, details }) => ({ event, ...details })),
      ).toEqual(
        reason === null
          ? []
          : ["codex", "claude"].map((runner) => ({
              event: "runner-limits-unavailable",
              runner,
              reason: expect.stringContaining(reason),
            })),
      );
    },
  );

  test("goes on without a limits look when no temporary directory can be made", async () => {
    const module = join(
      import.meta.dir,
      "../../packages/dispatcher/src/host/runners.ts",
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { openRunners } = await import(${JSON.stringify(module)});
        const runner = ${JSON.stringify(codex)};
        const runners = openRunners({
          config: { harness: { program: "/bin/true" }, runners: [runner] },
          unitSignIn: {},
          clock: { now: () => 0 },
          log: (event, details) => console.log(event, details.reason),
          changed: () => undefined,
        });
        for (let look = 0; look < 2; look += 1)
          if (!(await runners.ready(runner, new AbortController().signal)))
            throw new Error("passed over");`,
      ],
      {
        env: { ...process.env, TMPDIR: join(scratch, "no-such-directory") },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expectSpawnExit({ exitCode, stdout, stderr }, 0, "two looks");
    expect(stdout.trim().split("\n")).toEqual([
      expect.stringMatching(/^runner-limits-unavailable .*ENOENT/),
    ]);
  });

  test("logs a failed limits look again after one that answered", async () => {
    const events: string[] = [];
    const works = join(scratch, "limits-work");
    const runners = openRunners({
      config: {
        harness: harness(`[ -e '${works}' ] || exit 4; ${limits("ok", null)}`),
        runners: [codex],
      },
      unitSignIn: {},
      clock,
      log: (event) => events.push(event),
      changed: () => undefined,
    });
    const look = () => runners.ready(codex, signal);
    expect(await look()).toBeDefined();
    writeFileSync(works, "");
    expect(await look()).toBeDefined();
    expect(events).toEqual(["runner-limits-unavailable"]);
    rmSync(works);
    expect(await look()).toBeDefined();
    expect(await look()).toBeDefined();
    expect(events).toEqual([
      "runner-limits-unavailable",
      "runner-limits-unavailable",
    ]);
  });

  describe("a refusal saved before a restart", () => {
    const HOUR_MS = 3_600_000;
    const keyFile = join(scratch, "saved-refusal.key");
    const provider: Runner = {
      ...RUNNER,
      name: "provider",
      model: "vendor/model-v1",
      baseUrl: "https://provider.example/anthropic",
      signIn: keyFile,
    };
    const unit: Runner = { ...RUNNER, name: "unit" };
    let atMs = nowMs;
    const open = (token = "first") => {
      let skipped: readonly Skip[] = [];
      const runners = openRunners({
        config: {
          state: mkdtempSync(join(scratch, "saved-refusal-")),
          instance: "hub",
          harness: harness("exit 2"),
          runners: [provider, unit],
        },
        unitSignIn: { [CLAUDE_SIGN_IN]: token },
        clock: { ...clock, now: () => atMs },
        log: () => undefined,
        changed: (now) => {
          skipped = now;
        },
      });
      return { runners, skipped: () => skipped };
    };
    /** What the next process reads from the slot. */
    const refuse = (runner: Runner, code: string, retryAtMs?: number) => {
      atMs = nowMs;
      writeFileSync(keyFile, "first-key\n");
      const said = { kind: "refused" as const, code, reason: "Refused" };
      return JSON.parse(
        JSON.stringify(
          open().runners.savedRefusal(runner)({
            ...said,
            ...(retryAtMs === undefined ? {} : { retryAtMs }),
          }),
        ),
      );
    };

    test.each([
      ["budget-exhausted", "limit"],
      ["credential-revoked", "sign-in"],
    ] as const)("without a time counts from the refusal (%s)", (code, why) => {
      const saved = refuse(provider, code);
      const untilMs = nowMs + HOUR_MS;
      atMs = untilMs - 600_000;
      const early = open();
      early.runners.learnSaved(saved);
      expect(early.skipped()).toEqual([{ runner: "provider", why, untilMs }]);
      atMs = untilMs;
      const late = open();
      late.runners.learnSaved(saved);
      expect(late.skipped()).toEqual([]);
      expect(late.runners.canLaunch(provider)).toBe(true);
    });

    test("says nothing of a sign-in that replaced the refused one", () => {
      const untilMs = nowMs + 2 * HOUR_MS;
      const ofFile = refuse(provider, "budget-exhausted", untilMs);
      const ofUnit = refuse(unit, "budget-exhausted", untilMs);
      const next = `${keyFile}.next`;
      writeFileSync(next, "second-key\n");
      renameSync(next, keyFile);
      const replaced = open("second");
      replaced.runners.learnSaved(ofFile);
      replaced.runners.learnSaved(ofUnit);
      expect(replaced.skipped()).toEqual([]);
      expect(replaced.runners.canLaunch(provider)).toBe(true);
      const kept = open("first");
      kept.runners.learnSaved(ofUnit);
      expect(kept.skipped()).toEqual([
        { runner: "unit", why: "limit", untilMs },
      ]);
    });

    test("keeps nothing of the runner when its account is not the reason", () => {
      expect(refuse(provider, "dependency-unavailable")).toEqual({
        code: "dependency-unavailable",
        reason: "Refused",
      });
    });
  });

  test("isolates Antigravity sign-in, accepts unknown limits, and recovers when its token file changes", async () => {
    const agyHome = join(scratch, "agy-home");
    const tokenDir = join(agyHome, ".gemini", "antigravity-cli");
    mkdirSync(tokenDir, { recursive: true });
    const tokenFile = join(tokenDir, "antigravity-oauth-token");
    writeFileSync(tokenFile, "token-1");
    const antigravity: Runner = {
      ...RUNNER,
      name: "agy",
      kind: "antigravity",
      model: "gemini-4-neon-high",
      signIn: agyHome,
    };
    const told: (readonly Skip[])[] = [];
    const makeRunners = (said: string) =>
      openRunners({
        config: {
          harness: harness(said),
          runners: [antigravity, codex, claude],
        },
        unitSignIn: {
          [CLAUDE_SIGN_IN]: "of-the-unit",
          CODEX_HOME: codexHome,
          JIG_ANTIGRAVITY_HOME: join(scratch, "unit-agy"),
        },
        clock,
        log: () => undefined,
        changed: (skipped) => told.push(skipped),
      });

    const okRunners = makeRunners(limits("unknown", null));
    expect(await okRunners.ready(antigravity, signal)).toEqual({
      JIG_ANTIGRAVITY_HOME: agyHome,
    });
    expect(await okRunners.ready(claude, signal)).toEqual({
      [CLAUDE_SIGN_IN]: "of-the-unit",
    });
    expect(await okRunners.ready(codex, signal)).toEqual({
      CODEX_HOME: codexHome,
    });

    const revoked = makeRunners(limits("credential-revoked", null));
    expect(await revoked.ready(antigravity, signal)).toBeUndefined();
    expect(revoked.isUsable(antigravity)).toBe(false);
    utimesSync(tokenFile, 2, 2);
    expect(revoked.isUsable(antigravity)).toBe(true);

    revoked.learn(antigravity, {
      kind: "refused",
      code: "budget-exhausted",
      reason: "limit",
      retryAtMs: nowMs + 600_000,
    });
    expect(revoked.isUsable(antigravity)).toBe(false);
    utimesSync(tokenFile, 3, 3);
    expect(revoked.isUsable(antigravity)).toBe(true);
  });

  test("isolates OpenCode key file and baseUrl, skips on limit or revoked key, and recovers when key changes", async () => {
    const keyFile = join(scratch, "opencode.key");
    writeFileSync(keyFile, "test-opencode-key\n");
    const opencode: Runner = {
      ...RUNNER,
      name: "oc",
      kind: "opencode",
      model: "example-provider/model-1",
      baseUrl: "https://provider.example/v1",
      signIn: keyFile,
    };
    const makeRunners = (said: string) =>
      openRunners({
        config: { harness: harness(said), runners: [opencode, codex, claude] },
        unitSignIn: {
          [CLAUDE_SIGN_IN]: "of-the-unit",
          CODEX_HOME: codexHome,
          JIG_OPENCODE_KEY_FILE: join(scratch, "unit-oc.key"),
          JIG_OPENCODE_BASE_URL: "https://unit.example/v1",
        },
        clock,
        log: () => undefined,
        changed: () => undefined,
      });

    const okRunners = makeRunners(limits("ok", null));
    expect(await okRunners.ready(opencode, signal)).toEqual({
      JIG_OPENCODE_KEY_FILE: keyFile,
      JIG_OPENCODE_BASE_URL: "https://provider.example/v1",
    });
    expect(await okRunners.ready(claude, signal)).toEqual({
      [CLAUDE_SIGN_IN]: "of-the-unit",
    });

    expect(
      await makeRunners(limits("unknown", null)).ready(opencode, signal),
    ).toEqual({
      JIG_OPENCODE_KEY_FILE: keyFile,
      JIG_OPENCODE_BASE_URL: "https://provider.example/v1",
    });

    const limited = makeRunners(limits("rate-limited", nowMs + 600_000));
    expect(await limited.ready(opencode, signal)).toBeUndefined();
    utimesSync(keyFile, 2, 2);
    expect(limited.isUsable(opencode)).toBe(false);

    const revoked = makeRunners(limits("credential-revoked", null));
    expect(await revoked.ready(opencode, signal)).toBeUndefined();
    expect(revoked.isUsable(opencode)).toBe(false);
    utimesSync(keyFile, 3, 3);
    expect(revoked.isUsable(opencode)).toBe(true);
  });

  test("isolates Claude with baseUrl key, skips on missing/revoked/limited, and recovers when key changes", async () => {
    const keyFile = join(scratch, "provider.key");
    const custom: Runner = {
      ...RUNNER,
      name: "provider-claude",
      kind: "claude",
      model: "vendor/model-v1",
      baseUrl: "https://provider.example/anthropic",
      signIn: keyFile,
    };
    const makeRunners = (said: string) =>
      openRunners({
        config: { harness: harness(said), runners: [custom, claude, codex] },
        unitSignIn: {
          [CLAUDE_SIGN_IN]: "of-the-unit",
          CODEX_HOME: codexHome,
        },
        clock,
        log: () => undefined,
        changed: () => undefined,
      });

    const runners = makeRunners(limits("unknown", null));
    expect(await runners.ready(custom, signal)).toBeUndefined();
    expect(runners.isUsable(custom)).toBe(false);
    writeFileSync(keyFile, "provider-secret-key\n");
    expect(runners.isUsable(custom)).toBe(true);

    expect(await runners.ready(custom, signal)).toEqual({
      ANTHROPIC_AUTH_TOKEN: "provider-secret-key",
      ANTHROPIC_BASE_URL: "https://provider.example/anthropic",
      ANTHROPIC_API_KEY: "",
    });
    expect(await runners.ready(claude, signal)).toEqual({
      [CLAUDE_SIGN_IN]: "of-the-unit",
    });

    // Claude's own token never goes to another provider's address.
    writeFileSync(keyFile, `${CLAUDE_SIGN_IN}=of-its-own\n`);
    expect(await runners.ready(custom, signal)).toBeUndefined();
    writeFileSync(keyFile, "provider-secret-key-2==\n");
    utimesSync(keyFile, 1, 1);
    expect(await runners.ready(custom, signal)).toMatchObject({
      ANTHROPIC_AUTH_TOKEN: "provider-secret-key-2==",
    });
    writeFileSync(keyFile, "provider-secret-key\n");

    // A claude runner without signIn preserves unit ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN + ANTHROPIC_BASE_URL.
    const claudeFile = join(scratch, "claude-sign-in.env");
    writeFileSync(claudeFile, `${CLAUDE_SIGN_IN}=of-its-own\n`);
    const boundClaudeFile = join(scratch, "claude-bound.env");
    writeFileSync(
      boundClaudeFile,
      `${CLAUDE_SIGN_IN}=bound-token\nANTHROPIC_BASE_URL=https://bound.example/anthropic\n`,
    );
    const signedClaude: Runner = {
      ...claude,
      name: "claude-own",
      signIn: claudeFile,
    };
    const boundClaude: Runner = {
      ...claude,
      name: "claude-bound",
      signIn: boundClaudeFile,
    };
    const unitApiRunners = openRunners({
      config: {
        harness: harness(limits("unknown", null)),
        runners: [claude, signedClaude, boundClaude, custom, codex],
      },
      unitSignIn: {
        [CLAUDE_SIGN_IN]: "of-the-unit",
        ANTHROPIC_AUTH_TOKEN: "unit-auth",
        ANTHROPIC_BASE_URL: "https://unit-gateway.example/anthropic",
        CODEX_HOME: codexHome,
        JIG_ANTIGRAVITY_HOME: join(scratch, "unit-agy"),
      },
      clock,
      log: () => undefined,
      changed: () => undefined,
    });
    expect(await unitApiRunners.ready(claude, signal)).toEqual({
      [CLAUDE_SIGN_IN]: "of-the-unit",
      ANTHROPIC_AUTH_TOKEN: "unit-auth",
      ANTHROPIC_BASE_URL: "https://unit-gateway.example/anthropic",
    });
    // A claude runner with its own signIn file NEVER inherits unit ANTHROPIC_BASE_URL.
    expect(await unitApiRunners.ready(signedClaude, signal)).toEqual({
      [CLAUDE_SIGN_IN]: "of-its-own",
    });
    // A claude signIn file may explicitly bind an https ANTHROPIC_BASE_URL to that runner alone.
    expect(await unitApiRunners.ready(boundClaude, signal)).toEqual({
      [CLAUDE_SIGN_IN]: "bound-token",
      ANTHROPIC_BASE_URL: "https://bound.example/anthropic",
    });
    // A claude runner with baseUrl overrides unit ANTHROPIC_BASE_URL with its own.
    expect(await unitApiRunners.ready(custom, signal)).toEqual({
      ANTHROPIC_AUTH_TOKEN: "provider-secret-key",
      ANTHROPIC_BASE_URL: "https://provider.example/anthropic",
      ANTHROPIC_API_KEY: "",
    });
    // Non-Claude runners never inherit unit ANTHROPIC_BASE_URL.
    expect(await unitApiRunners.ready(codex, signal)).toEqual({
      CODEX_HOME: codexHome,
    });

    runners.learn(custom, {
      kind: "refused",
      code: "unauthorized",
      reason: "bad key",
    });
    expect(runners.isUsable(custom)).toBe(false);
    utimesSync(keyFile, 2, 2);
    expect(runners.isUsable(custom)).toBe(true);

    runners.learn(custom, {
      kind: "refused",
      code: "budget-exhausted",
      reason: "rate limit",
      retryAtMs: nowMs + 600_000,
    });
    expect(runners.isUsable(custom)).toBe(false);
    utimesSync(keyFile, 3, 3);
    expect(runners.isUsable(custom)).toBe(true);
  });
});

describe("runner kinds configuration validation", () => {
  test("reads antigravity, opencode, and claude-with-baseUrl runners and execution-only kinds", () => {
    const gemini = { ...EXECUTION, model: "gemini-4-neon-high" };
    expect(
      parseHostConfig({ ...BASE_CONFIG, execution: gemini }),
    ).toMatchObject({
      runners: [
        {
          name: "antigravity",
          kind: "antigravity",
          slots: 1,
          stages: ["pickup", "review"],
          ...gemini,
        },
      ],
      limit: 1,
    });

    const execOc = { ...EXECUTION, model: "example-provider/model-1" };
    expect(
      parseHostConfig({ ...BASE_CONFIG, execution: execOc }),
    ).toMatchObject({
      runners: [{ name: "opencode", kind: "opencode", slots: 1, ...execOc }],
      limit: 1,
    });

    const runners: readonly Runner[] = [
      {
        name: "agy",
        kind: "antigravity",
        model: "gemini-4-neon-high",
        procedure: "resolve-review-comments",
        minutes: 45,
        slots: 2,
        stages: ["pickup", "review"],
        signIn: "/srv/jig/antigravity",
      },
      {
        name: "oc-primary",
        kind: "opencode",
        model: "example-provider/vendor/model-1#high",
        baseUrl: "https://provider.example/v1",
        procedure: "do-item",
        minutes: 45,
        slots: 2,
        signIn: "/srv/jig/opencode/key",
      },
      {
        name: "provider-slash",
        kind: "claude",
        model: "vendor/model-v1",
        baseUrl: "https://provider.example/anthropic",
        procedure: "do-item",
        minutes: 180,
        slots: 4,
        signIn: "/srv/jig/provider/key",
      },
      {
        name: "provider-plain",
        kind: "claude",
        model: "custom-model-1",
        baseUrl: "https://provider.example/anthropic",
        procedure: "do-item",
        minutes: 60,
        slots: 2,
        signIn: "/srv/jig/provider/key",
      },
    ];
    expect(parseHostConfig({ ...BASE_CONFIG, runners }).runners).toEqual(
      runners,
    );
  });

  const antigravity: Runner = {
    ...RUNNER,
    kind: "antigravity",
    model: "gemini-4-neon-high",
    signIn: "/srv/jig/antigravity",
  };
  const opencode: Runner = {
    ...RUNNER,
    kind: "opencode",
    model: "example-provider/model-1",
    baseUrl: "https://provider.example/v1",
    signIn: "/srv/jig/opencode/key",
  };
  const provider: Runner = {
    ...RUNNER,
    model: "vendor/model-v1",
    baseUrl: "https://provider.example/anthropic",
    signIn: "/srv/jig/provider/key",
  };
  const home = homedir();
  const parse = (edit: object) => () =>
    parseHostConfig({ ...BASE_CONFIG, ...edit });

  test("reads the runners that the refused ones below differ from", () => {
    const { runners } = parse({
      runners: [antigravity, opencode, provider].map((runner, at) => ({
        ...runner,
        name: `runner-${at}`,
      })),
    })();
    expect(runners).toHaveLength(3);
  });

  test.each(["fix-ci", "resolve-conflicts"])(
    "admits an Antigravity runner explicitly configured for %s",
    (procedure) => {
      const { runners } = parse({
        runners: [
          {
            ...antigravity,
            procedure,
            stages: ["repair"],
            repositoryStages: { "acme/app": ["repair"] },
          },
        ],
      })();
      expect(runners[0]).toMatchObject({
        procedure,
        stages: ["repair"],
        repositoryStages: { "acme/app": ["repair"] },
      });
    },
  );

  type Edit = Readonly<Record<string, unknown>>;
  test.each<[string, Runner, Edit, string]>([
    ["wrong", antigravity, { model: "claude-sonnet-5-5" }, "model"],
    ["relative", antigravity, { signIn: "antigravity" }, "signIn"],
    ["missing", antigravity, { signIn: undefined }, "signIn"],
    ["person's own", antigravity, { signIn: home }, "signIn"],
    ["person's own", antigravity, { signIn: `${home}/.` }, "signIn"],
    ["person's own", antigravity, { signIn: `/${home}` }, "signIn"],
    ["foreign", antigravity, { baseUrl: opencode.baseUrl }, "baseUrl"],
    ["unsupported", antigravity, { procedure: "followup" }, "procedure"],
    ["unsupported", antigravity, { stages: ["followup"] }, "stages"],
    ["wrong", opencode, { model: "claude-sonnet-5-5" }, "model"],
    ["missing", opencode, { signIn: undefined }, "signIn"],
    ["relative", opencode, { signIn: "opencode/key" }, "signIn"],
    ["missing", opencode, { baseUrl: undefined }, "baseUrl"],
    ["http", opencode, { baseUrl: "http://provider.example/v1" }, "baseUrl"],
    ["query", opencode, { baseUrl: `${opencode.baseUrl}?x=1` }, "baseUrl"],
    ["credentials", opencode, { baseUrl: "https://u:p@x.example" }, "baseUrl"],
    ["local", opencode, { baseUrl: "https://localhost/v1" }, "baseUrl"],
    ["metadata", opencode, { baseUrl: "https://169.254.169.254" }, "baseUrl"],
    ["invalid", provider, { model: "--bad-flag" }, "model"],
    ["provider's own", RUNNER, { model: "vendor/model-v1" }, "model"],
    ["missing", provider, { signIn: undefined }, "signIn"],
    ["relative", provider, { signIn: "provider/key" }, "signIn"],
    ["http", provider, { baseUrl: "http://provider.example" }, "baseUrl"],
    ["loopback", provider, { baseUrl: "https://127.0.0.1/a" }, "baseUrl"],
    ["private", provider, { baseUrl: "https://10.0.0.1/a" }, "baseUrl"],
    ["loopback", provider, { baseUrl: "https://[::1]/a" }, "baseUrl"],
    ["link-local", provider, { baseUrl: "https://[fe90::1]/a" }, "baseUrl"],
  ])("refuses a %s setting (case %#)", (_what, runner, edit, setting) => {
    expect(parse({ runners: [{ ...runner, ...edit }] })).toThrow(
      new RegExp(`"${setting}"`),
    );
  });

  test("refuses a followup procedure on antigravity in execution-only form", () => {
    const execution = { ...EXECUTION, model: antigravity.model };
    expect(
      parse({ execution: { ...execution, procedure: "followup" } }),
    ).toThrow('"procedure"');
  });
});
