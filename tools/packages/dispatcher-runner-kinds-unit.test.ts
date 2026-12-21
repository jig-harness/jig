// Configuration validation and sign-in isolation unit tests for the runner
// kinds added beyond Claude/Codex: antigravity, opencode (#4121), and claude
// with a custom baseUrl (#4122).
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseHostConfig,
  type Runner,
} from "../../packages/dispatcher/src/host/config.ts";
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
    expect(revoked.isUsable(antigravity)).toBe(false);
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
    expect(runners.isUsable(custom)).toBe(false);
  });
});

describe("runner kinds configuration validation", () => {
  test("reads antigravity, opencode, and claude-with-baseUrl runners and execution-only kinds", () => {
    const gemini = { ...EXECUTION, model: "gemini-4-neon-high" };
    expect(
      parseHostConfig({ ...BASE_CONFIG, execution: gemini }),
    ).toMatchObject({
      runners: [
        { name: "antigravity", kind: "antigravity", slots: 1, ...gemini },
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

  test.each<[string, object, string]>([
    [
      "a wrong model on antigravity",
      {
        runners: [
          {
            ...RUNNER,
            name: "agy",
            kind: "antigravity",
            model: "claude-sonnet-5-5",
          },
        ],
      },
      "model",
    ],
    [
      "a relative signIn on antigravity",
      {
        runners: [
          {
            ...RUNNER,
            name: "agy",
            kind: "antigravity",
            model: "gemini-4-neon-high",
            signIn: "antigravity",
          },
        ],
      },
      "signIn",
    ],
    [
      "the person's own home as antigravity signIn",
      {
        runners: [
          {
            ...RUNNER,
            name: "agy",
            kind: "antigravity",
            model: "gemini-4-neon-high",
            signIn: homedir(),
          },
        ],
      },
      "signIn",
    ],
    [
      "a baseUrl on antigravity",
      {
        runners: [
          {
            ...RUNNER,
            name: "agy",
            kind: "antigravity",
            model: "gemini-4-neon-high",
            baseUrl: "https://provider.example/v1",
          },
        ],
      },
      "baseUrl",
    ],
    [
      "an unsupported procedure on antigravity",
      {
        runners: [
          {
            ...RUNNER,
            name: "agy",
            kind: "antigravity",
            model: "gemini-4-neon-high",
            procedure: "fix-ci",
          },
        ],
      },
      "procedure",
    ],
    [
      "followup procedure on antigravity in execution-only form",
      {
        execution: {
          model: "gemini-4-neon-high",
          procedure: "followup",
          minutes: 30,
        },
      },
      "procedure",
    ],
    [
      "a model without provider on opencode",
      {
        runners: [
          {
            ...RUNNER,
            name: "oc",
            kind: "opencode",
            model: "claude-sonnet-5-5",
            baseUrl: "https://provider.example/v1",
            signIn: "/srv/jig/opencode/key",
          },
        ],
      },
      "model",
    ],
    [
      "missing baseUrl on opencode",
      {
        runners: [
          {
            ...RUNNER,
            name: "oc",
            kind: "opencode",
            model: "example-provider/model-1",
            signIn: "/srv/jig/opencode/key",
          },
        ],
      },
      "baseUrl",
    ],
    [
      "an http baseUrl on opencode",
      {
        runners: [
          {
            ...RUNNER,
            name: "oc",
            kind: "opencode",
            model: "example-provider/model-1",
            baseUrl: "http://provider.example/v1",
            signIn: "/srv/jig/opencode/key",
          },
        ],
      },
      "baseUrl",
    ],
    [
      "a baseUrl with query on opencode",
      {
        runners: [
          {
            ...RUNNER,
            name: "oc",
            kind: "opencode",
            model: "example-provider/model-1",
            baseUrl: "https://provider.example/v1?x=1",
            signIn: "/srv/jig/opencode/key",
          },
        ],
      },
      "baseUrl",
    ],
    [
      "a baseUrl with credentials on opencode",
      {
        runners: [
          {
            ...RUNNER,
            name: "oc",
            kind: "opencode",
            model: "example-provider/model-1",
            baseUrl: "https://user:pass@provider.example/v1",
            signIn: "/srv/jig/opencode/key",
          },
        ],
      },
      "baseUrl",
    ],
    [
      "missing signIn on opencode",
      {
        runners: [
          {
            ...RUNNER,
            name: "oc",
            kind: "opencode",
            model: "example-provider/model-1",
            baseUrl: "https://provider.example/v1",
          },
        ],
      },
      "signIn",
    ],
    [
      "relative signIn on opencode",
      {
        runners: [
          {
            ...RUNNER,
            name: "oc",
            kind: "opencode",
            model: "example-provider/model-1",
            baseUrl: "https://provider.example/v1",
            signIn: "opencode/key",
          },
        ],
      },
      "signIn",
    ],
    [
      "an http baseUrl on claude",
      {
        runners: [
          {
            ...RUNNER,
            model: "vendor/model-v1",
            baseUrl: "http://provider.example/anthropic",
            signIn: "/srv/jig/provider/key",
          },
        ],
      },
      "baseUrl",
    ],
    [
      "a baseUrl without signIn on claude",
      {
        runners: [
          {
            ...RUNNER,
            model: "vendor/model-v1",
            baseUrl: "https://provider.example/anthropic",
          },
        ],
      },
      "signIn",
    ],
    [
      "a relative signIn with baseUrl on claude",
      {
        runners: [
          {
            ...RUNNER,
            model: "vendor/model-v1",
            baseUrl: "https://provider.example/anthropic",
            signIn: "provider/key",
          },
        ],
      },
      "signIn",
    ],
    [
      "an invalid model with baseUrl on claude",
      {
        runners: [
          {
            ...RUNNER,
            model: "--bad-flag",
            baseUrl: "https://provider.example/anthropic",
            signIn: "/srv/jig/provider/key",
          },
        ],
      },
      "model",
    ],
    [
      "a non-Claude model without baseUrl on claude",
      {
        runners: [{ ...RUNNER, model: "vendor/model-v1" }],
      },
      "model",
    ],
    [
      "a loopback baseUrl on claude",
      {
        runners: [
          {
            ...RUNNER,
            model: "vendor/model-v1",
            baseUrl: "https://127.0.0.1/anthropic",
            signIn: "/srv/jig/provider/key",
          },
        ],
      },
      "baseUrl",
    ],
    [
      "localhost baseUrl on opencode",
      {
        runners: [
          {
            ...RUNNER,
            name: "oc",
            kind: "opencode",
            model: "example-provider/model-1",
            baseUrl: "https://localhost/v1",
            signIn: "/srv/jig/opencode/key",
          },
        ],
      },
      "baseUrl",
    ],
    [
      "a metadata-service baseUrl on opencode",
      {
        runners: [
          {
            ...RUNNER,
            name: "oc",
            kind: "opencode",
            model: "example-provider/model-1",
            baseUrl: "https://169.254.169.254/latest",
            signIn: "/srv/jig/opencode/key",
          },
        ],
      },
      "baseUrl",
    ],
    [
      "a private IPv4 baseUrl on claude",
      {
        runners: [
          {
            ...RUNNER,
            model: "vendor/model-v1",
            baseUrl: "https://10.0.0.1/anthropic",
            signIn: "/srv/jig/provider/key",
          },
        ],
      },
      "baseUrl",
    ],
    [
      "an IPv6 loopback baseUrl on claude",
      {
        runners: [
          {
            ...RUNNER,
            model: "vendor/model-v1",
            baseUrl: "https://[::1]/anthropic",
            signIn: "/srv/jig/provider/key",
          },
        ],
      },
      "baseUrl",
    ],
    [
      "an IPv6 link-local baseUrl on claude",
      {
        runners: [
          {
            ...RUNNER,
            model: "vendor/model-v1",
            baseUrl: "https://[fe90::1]/anthropic",
            signIn: "/srv/jig/provider/key",
          },
        ],
      },
      "baseUrl",
    ],
  ])("refuses %s naming the setting", (_what, edit, setting) => {
    expect(() => parseHostConfig({ ...BASE_CONFIG, ...edit })).toThrow(
      new RegExp(`\\b${setting}\\b`, "i"),
    );
  });
});
