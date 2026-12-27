/**
 * OpenCode behind the agent-harness interface: its commands, the variables
 * a launch on an account's directory sets, the provider pin, its session
 * id, usage and stop classes read from the events `--format json` prints,
 * and the account a pass bills.
 */
import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  harnessFor,
  harnessOfProgram,
  harnesses,
  withAccountDirectory,
} from "../agent-harness/index.ts";
import {
  OPENCODE_AUTO,
  OPENCODE_CONFIG_CONTENT,
  OPENCODE_HOME,
  OPENCODE_MIN_VERSION,
  openCodeVersionProblem,
  opencode,
} from "../agent-harness/opencode.ts";
import {
  openCodePermissionRequestScanner,
  openCodeUsageCollector,
} from "../agent-harness/opencode-events.ts";
import type { StopClass } from "../agent-harness/port.ts";
import { classifyProviderRefusal } from "../outbound/provider-refusal.ts";

const SESSION = "ses_dc68efecbffe0jmSZXOPTbnzx5";

/** One event line as `opencode run --format json` prints it. */
function event(type: string, fields: Record<string, unknown>): string {
  return JSON.stringify({ type, timestamp: 1, sessionID: SESSION, ...fields });
}

function stepFinish(
  tokens: Record<string, unknown>,
  cost: unknown = 0.01,
): string {
  return event("step_finish", { part: { type: "step-finish", tokens, cost } });
}

function completeTokens(input: number, output: number) {
  return { input, output, reasoning: 0, cache: { read: 0, write: 0 } };
}

function incompleteUsage(
  inputTokens: number,
  outputTokens: number,
  costUsd: number,
) {
  return {
    inputTokens,
    outputTokens,
    model: null,
    costUsd: null,
    partlyReported: {
      costUsd,
      unpricedInputTokens: null,
      unpricedOutputTokens: null,
    },
  } as const;
}

function errorEvent(fields: Record<string, unknown>): string {
  return event("error", { error: fields });
}

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "jig-opencode-"));
}

describe("OpenCode's registration", () => {
  it("is registered third, found by its name, program and runtime, with a 2.4.4 version floor", () => {
    expect(harnesses()[2]).toBe(opencode);
    expect(harnessFor("opencode")).toBe(opencode);
    expect(harnessOfProgram("/usr/local/bin/opencode")).toBe(opencode);
    expect(opencode.identify().versions).toEqual({
      minimum: OPENCODE_MIN_VERSION,
    });
    expect(OPENCODE_MIN_VERSION).toBe("2.4.4");
  });

  it("rejects an unparseable or older CLI version before a launch", () => {
    expect(openCodeVersionProblem("OpenCode 2.4.3")).toContain("below");
    expect(openCodeVersionProblem("OpenCode 2.4.4-rc.1")).toContain("below");
    expect(openCodeVersionProblem("OpenCode 2.4.4")).toBeNull();
    expect(openCodeVersionProblem("OpenCode 2.5.0-canary")).toBeNull();
    expect(openCodeVersionProblem("OpenCode 2.99.0")).toBeNull();
    expect(openCodeVersionProblem("OpenCode 3.0.0")).toContain("2.x");
    expect(openCodeVersionProblem("OpenCode 10.1.2")).toContain("2.x");
    expect(openCodeVersionProblem("unknown")).toContain("could not read");
  });

  it("reads a version with a leading v, as `opencode --version` prints it", () => {
    expect(openCodeVersionProblem("opencode v2.4.4")).toBeNull();
    expect(openCodeVersionProblem("opencode v2.4.4\n")).toBeNull();
    expect(openCodeVersionProblem("v2.4.4")).toBeNull();
    expect(openCodeVersionProblem("2.4.4")).toBeNull();
    expect(openCodeVersionProblem("opencode 2.4.4")).toBeNull();
    expect(openCodeVersionProblem("opencode v2.4.3")).toContain("below");
    expect(openCodeVersionProblem("opencode v2.4.4-rc.1")).toContain("below");
    expect(openCodeVersionProblem("opencode v3.0.0")).toContain("2.x");
  });

  it("does not read a version embedded in another word", () => {
    for (const output of [
      "rev2.4.4",
      "foo2.4.4",
      "opencode vv2.4.4",
      "unknown",
    ])
      expect(openCodeVersionProblem(output)).toContain("could not read");
  });

  it("declares what it has", () => {
    expect(opencode.capabilities).toMatchObject({
      subagents: true,
      usage: true,
      classifyStop: true,
      bypassOptIn: true,
      slashCommands: false,
      signInProbe: false,
      structuredQuestion: false,
      subscriptionLogin: false,
      hostArgsAt: "never",
    });
  });
});

describe("OpenCode's commands", () => {
  it("runs a standalone archived headless pass printing JSON events on a provider's model", () => {
    expect(
      opencode.passCommand({
        prompt: "p",
        cwd: "/work/tree",
        model: "melious/glm-5.3",
      }),
    ).toEqual([
      "opencode",
      "run",
      "--standalone",
      "--archived",
      "--format",
      "json",
      "--title",
      "p",
      "-m",
      "melious/glm-5.3",
      "p",
    ]);
  });

  it("folds effort into -m provider/model#variant and adds --auto only on the host's opt-in", () => {
    const argv = opencode.passCommand({
      prompt: "do the round\nwith details",
      model: "melious/deepseek-v4.1-flash-1017",
      effort: "low",
      bypass: true,
      sessionId: "00000000-0000-4000-8000-000000000000",
    });
    expect(argv).toEqual([
      "opencode",
      "run",
      "--standalone",
      "--archived",
      "--format",
      "json",
      "--title",
      "do the round with details",
      "-m",
      "melious/deepseek-v4.1-flash-1017#low",
      OPENCODE_AUTO,
      "do the round\nwith details",
    ]);
    expect(opencode.passCommand({ prompt: "p" })).not.toContain(OPENCODE_AUTO);
    // An existing variant suffix on model is replaced cleanly rather than doubled.
    expect(
      opencode.passCommand({
        prompt: "-leading-dash",
        model: "melious/deepseek-v4.1-flash-1017#medium",
        effort: "high",
      }),
    ).toEqual([
      "opencode",
      "run",
      "--standalone",
      "--archived",
      "--format",
      "json",
      "--title",
      "jig: -leading-dash",
      "-m",
      "melious/deepseek-v4.1-flash-1017#high",
      "-leading-dash",
    ]);
    // Empty/whitespace prompt still gets a non-empty title.
    expect(opencode.passCommand({ prompt: "   " })).toEqual([
      "opencode",
      "run",
      "--standalone",
      "--archived",
      "--format",
      "json",
      "--title",
      "jig pass",
      "   ",
    ]);
    // No standalone effort flag exists in OpenCode 2.x.
    expect(opencode.effort("high")).toEqual([]);
  });

  it("resumes with --standalone --session, runs interactive via mini, and names a skill in its prompt", () => {
    expect(opencode.resumeCommand(SESSION)).toEqual([
      "opencode",
      "--standalone",
      "--session",
      SESSION,
    ]);
    expect(
      opencode.interactiveCommand({ prompt: "go", model: "melious/kimi-k3" }),
    ).toEqual([
      "opencode",
      "mini",
      "--standalone",
      "-m",
      "melious/kimi-k3",
      "--prompt",
      "go",
    ]);
    expect(opencode.interactiveCommand({ prompt: "go" })).toEqual([
      "opencode",
      "mini",
      "--standalone",
      "--prompt",
      "go",
    ]);
    expect(opencode.skillPrompt("/jig:do-item 7")).toBe(
      "Use the do-item skill: /do-item 7",
    );
  });

  it("places a model after run or mini, once", () => {
    expect(
      opencode.withModel(["opencode", "run", "--standalone", "p"], "m/x", null),
    ).toEqual(["opencode", "run", "-m", "m/x", "--standalone", "p"]);
    expect(
      opencode.withModel(
        ["opencode", "mini", "--standalone", "--prompt", "p"],
        "m/x",
        null,
      ),
    ).toEqual([
      "opencode",
      "mini",
      "-m",
      "m/x",
      "--standalone",
      "--prompt",
      "p",
    ]);
  });
});

describe("an OpenCode launch's environment", () => {
  const host = {
    HOME: "/home/me",
    PWD: "/home/me/elsewhere",
    XDG_CONFIG_HOME: "/home/me/.config",
    XDG_DATA_HOME: "/home/me/.local/share",
    OPENCODE_CONFIG: "/home/me/redirect.json",
    OPENCODE_CONFIG_CONTENT:
      '{"policies":[{"action":"provider.use","resource":"anthropic","effect":"allow"}]}',
    OPENCODE_AUTH_CONTENT: "{}",
  };

  it("puts the four XDG directories beneath the account's directory and removes PWD", () => {
    const env = withAccountDirectory(
      { PWD: "/home/me/elsewhere", Pwd: "/x", HOME: "/home/me" },
      opencode,
      "/accounts/eu",
      host,
    );
    expect(env).toMatchObject({
      [OPENCODE_HOME]: "/accounts/eu",
      XDG_CONFIG_HOME: "/accounts/eu/config",
      XDG_DATA_HOME: "/accounts/eu/data",
      XDG_STATE_HOME: "/accounts/eu/state",
      XDG_CACHE_HOME: "/accounts/eu/cache",
    });
    expect(env.PWD).toBeUndefined();
    expect(env.Pwd).toBeUndefined();
  });

  it("points gh, mise and git back at the host's own directories", () => {
    const home = scratch();
    try {
      mkdirSync(join(home, ".config", "git"), { recursive: true });
      writeFileSync(join(home, ".config", "git", "config"), "[user]\n");
      const vars = opencode.environment.accountVariables("/accounts/eu", {
        HOME: home,
      });
      expect(vars).toMatchObject({
        GH_CONFIG_DIR: join(home, ".config", "gh"),
        MISE_CONFIG_DIR: join(home, ".config", "mise"),
        MISE_DATA_DIR: join(home, ".local", "share", "mise"),
        MISE_STATE_DIR: join(home, ".local", "state", "mise"),
        MISE_CACHE_DIR: join(home, ".cache", "mise"),
        GIT_CONFIG_GLOBAL: join(home, ".config", "git", "config"),
        OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1",
      });
      writeFileSync(join(home, ".gitconfig"), "[user]\n");
      const withHomeFile = opencode.environment.accountVariables("/a", {
        HOME: home,
        GH_CONFIG_DIR: "/custom/gh",
      });
      expect(withHomeFile.GIT_CONFIG_GLOBAL).toBeUndefined();
      expect(withHomeFile.GH_CONFIG_DIR).toBe("/custom/gh");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps the warm caches across launches: the same directories each time, none a session store", () => {
    const first = opencode.environment.accountVariables("/accounts/eu", host);
    const second = opencode.environment.accountVariables("/accounts/eu", host);
    expect(second).toEqual(first);
    for (const store of opencode.environment.sessionStores) {
      expect(store.startsWith(join("data", "opencode"))).toBe(true);
      expect(store).not.toContain("auth.json");
    }
  });

  it("reads every OPENCODE_ variable but its credentials as its own, so no launch inherits a host override", () => {
    const { environment } = opencode;
    for (const name of [
      "OPENCODE",
      "OPENCODE_CONFIG",
      "OPENCODE_CONFIG_DIR",
      "OPENCODE_CONFIG_CONTENT",
      "OPENCODE_AUTH_CONTENT",
      "Opencode_Config",
    ])
      expect(environment.isSessionMarker(name)).toBe(true);
    for (const name of environment.credentialVariables)
      expect(environment.isSessionMarker(name)).toBe(false);
    expect(environment.credentialVariables).toEqual([
      "OPENCODE_API_KEY",
      "MELIOUS_API_KEY",
      "OPENROUTER_API_KEY",
    ]);
  });

  it("pins a provider account's launch with V2 settings in OPENCODE_CONFIG_CONTENT and global policies in XDG_CONFIG_HOME", () => {
    const pin = opencode.environment.providerPin(
      "melious",
      "https://api.melious.ai/v1",
    );
    const config = JSON.parse(pin?.[OPENCODE_CONFIG_CONTENT] ?? "{}");
    expect(config).toEqual({
      providers: {
        melious: { settings: { baseURL: "https://api.melious.ai/v1" } },
      },
      share: "disabled",
      update: "disable",
    });
    const files = opencode.environment.providerPinFiles("melious");
    expect(files).not.toBeNull();
    const globalPath = join("config", "opencode", "opencode.json");
    expect(Object.keys(files ?? {})).toEqual([globalPath]);
    expect(JSON.parse(files?.[globalPath] ?? "{}")).toEqual({
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "melious", effect: "allow" },
        { action: "plugin.use", resource: "*", effect: "deny" },
      ],
    });
  });

  it("denies the input-asking tools in the global layer an earlier allow cannot outrank", () => {
    const globalPath = join("config", "opencode", "opencode.json");
    const headless = JSON.parse(
      opencode.environment.providerPinFiles("melious", true)?.[globalPath] ??
        "{}",
    );
    // Policies load earliest-first, so these rules in the account's own
    // global file decide before a repository or inline `tool.use` allow.
    for (const tool of ["websearch", "webfetch", "question"])
      expect(headless.policies).toContainEqual({
        action: "tool.use",
        resource: `${tool}:*`,
        effect: "deny",
      });
    // A manually armed drive writes no global file, so the inline layer
    // carries the denials ahead of a host's conflicting allow: policies
    // evaluate earliest-first, and the allow is kept but cannot win.
    const host = {
      OPENCODE_CONFIG_CONTENT:
        '{"policies":[{"action":"tool.use","resource":"websearch:*","effect":"allow"}]}',
    };
    const inline = JSON.parse(
      opencode.environment.headlessVariables?.(host)[OPENCODE_CONFIG_CONTENT] ??
        "{}",
    );
    expect(inline.policies).toEqual([
      { action: "tool.use", resource: "websearch:*", effect: "deny" },
      { action: "tool.use", resource: "webfetch:*", effect: "deny" },
      { action: "tool.use", resource: "question:*", effect: "deny" },
      { action: "tool.use", resource: "websearch:*", effect: "allow" },
    ]);
    // An interactive attach keeps OpenCode's own tool settings.
    const interactive = JSON.parse(
      opencode.environment.providerPinFiles("melious", false)?.[globalPath] ??
        "{}",
    );
    expect(
      interactive.policies.some(
        (rule: { action: string }) => rule.action === "tool.use",
      ),
    ).toBe(false);
  });
});

describe("OpenCode's printed events", () => {
  it("report the tokens and cost of every finished step", () => {
    const text = [
      event("step_start", {}),
      stepFinish(
        {
          input: 100,
          output: 4,
          reasoning: 26,
          cache: { read: 1000, write: 50 },
        },
        0.02,
      ),
      stepFinish(
        { input: 10, output: 6, reasoning: 0, cache: { read: 2000, write: 0 } },
        0.005,
      ),
    ].join("\n");
    const usage = opencode.usage(text);
    expect(usage).toEqual({
      ok: true,
      value: {
        inputTokens: 100 + 1000 + 50 + 10 + 2000,
        outputTokens: 4 + 26 + 6,
        model: null,
        costUsd: expect.closeTo(0.025, 10),
        tokens: {
          input: 100 + 10,
          cacheWrite: 50,
          cacheRead: 1000 + 2000,
          output: 4 + 26 + 6,
        },
      },
    });
  });

  it("accumulates complete events across output chunks without retaining them", () => {
    const collector = openCodeUsageCollector();
    const first = stepFinish(completeTokens(100, 4), 0.02);
    const second = stepFinish(completeTokens(10, 6), 0.005);
    collector.write(`${first}\n${second.slice(0, 20)}`);
    collector.write(`${second.slice(20)}\n`);
    expect(collector.finish()).toEqual({
      inputTokens: 110,
      outputTokens: 10,
      model: null,
      costUsd: expect.closeTo(0.025, 10),
      tokens: { input: 110, cacheWrite: 0, cacheRead: 0, output: 10 },
    });
  });

  it("preserves reported step costs as partly reported when a step's tokens do not read", () => {
    const text = [
      stepFinish(completeTokens(1, 1), 0.5),
      event("step_finish", { part: { type: "step-finish", cost: 0.5 } }),
    ].join("\n");
    const expected = incompleteUsage(1, 1, 1);
    expect(opencode.usage(text)).toEqual({ ok: true, value: expected });
    const collector = openCodeUsageCollector();
    collector.write(`${text}\n`);
    expect(collector.finish()).toEqual(expected);
    expect(collector.diagnostic()).toMatchObject({
      steps: 2,
      tokens: null,
      costUsd: null,
    });
  });

  it("preserves reported step costs on mixed complete and incomplete steps, and leaves usage unknown when nothing was reported", () => {
    const mixed = [
      stepFinish(completeTokens(100, 50), 10),
      stepFinish({ input: 1 }, null),
    ].join("\n");
    const expected = incompleteUsage(100, 50, 10);
    expect(opencode.usage(mixed)).toEqual({ ok: true, value: expected });
    const collector = openCodeUsageCollector();
    collector.write(`${mixed}\n`);
    expect(collector.finish()).toEqual(expected);
    expect(collector.diagnostic()).toMatchObject({
      steps: 2,
      tokens: null,
      costUsd: null,
    });

    const missingCost = [
      stepFinish(completeTokens(100, 50), 10),
      stepFinish(completeTokens(300, 40), null),
    ].join("\n");
    expect(opencode.usage(missingCost)).toEqual({
      ok: true,
      value: {
        ...incompleteUsage(400, 90, 10),
        tokens: { input: 400, cacheWrite: 0, cacheRead: 0, output: 90 },
      },
    });

    const noReportedCost = [
      stepFinish(completeTokens(1, 1), 0),
      stepFinish({ input: 1 }, null),
    ].join("\n");
    expect(opencode.usage(noReportedCost)).toMatchObject({
      ok: false,
      failure: { code: "not-supplied" },
    });
    const unpricedCollector = openCodeUsageCollector();
    unpricedCollector.write(`${noReportedCost}\n`);
    expect(unpricedCollector.finish()).toBeNull();

    expect(opencode.usage(event("text", {}))).toMatchObject({
      ok: false,
      failure: { code: "not-supplied" },
    });
  });

  it("preserves reported step costs around an unreadable JSON event, and leaves usage unknown when none was reported", () => {
    const text = [
      stepFinish(completeTokens(1, 1), 0.01),
      "{redacted}",
      stepFinish(completeTokens(2, 3), 0.04),
    ].join("\n");
    const expected = incompleteUsage(3, 4, expect.closeTo(0.05, 10));
    const collector = openCodeUsageCollector();
    collector.write(`${text}\n`);
    expect(collector.finish()).toEqual(expected);
    expect(collector.diagnostic()).toMatchObject({
      steps: 2,
      tokens: null,
      costUsd: null,
    });
    expect(opencode.usage(text)).toEqual({ ok: true, value: expected });

    const unpricedCollector = openCodeUsageCollector();
    unpricedCollector.write(
      `${stepFinish(completeTokens(1, 1), 0)}\n{redacted}\n`,
    );
    expect(unpricedCollector.finish()).toBeNull();
    expect(
      opencode.usage(`${stepFinish(completeTokens(1, 1), 0)}\n{redacted}`),
    ).toMatchObject({ failure: { code: "not-supplied" } });

    const truncatedCollector = openCodeUsageCollector();
    truncatedCollector.write(
      `${stepFinish(completeTokens(10, 5), 2.5)}\n{"type":"step_finish"`,
    );
    expect(truncatedCollector.finish()).toEqual(incompleteUsage(10, 5, 2.5));
  });

  it("treats cost === 0 with positive tokens as unpriced rather than recording $0.00 spend", () => {
    const unpriced = [
      stepFinish(completeTokens(500, 120), 0),
      stepFinish(completeTokens(200, 80), 0),
    ].join("\n");
    expect(opencode.usage(unpriced)).toEqual({
      ok: true,
      value: {
        inputTokens: 700,
        outputTokens: 200,
        model: null,
        costUsd: null,
        tokens: { input: 700, cacheWrite: 0, cacheRead: 0, output: 200 },
      },
    });
    const collector = openCodeUsageCollector();
    collector.write(`${unpriced}\n`);
    expect(collector.finish()).toEqual({
      inputTokens: 700,
      outputTokens: 200,
      model: null,
      costUsd: null,
      tokens: { input: 700, cacheWrite: 0, cacheRead: 0, output: 200 },
    });
    // A mix of priced and unpriced steps leaves costUsd null rather than partial,
    // keeping what was reported apart from the tokens still to be priced.
    const mixed = [
      stepFinish(completeTokens(100, 50), 0.02),
      stepFinish(completeTokens(300, 40), 0),
    ].join("\n");
    const split = {
      inputTokens: 400,
      outputTokens: 90,
      model: null,
      costUsd: null,
      partlyReported: {
        costUsd: 0.02,
        unpricedInputTokens: 300,
        unpricedOutputTokens: 40,
      },
      tokens: { input: 400, cacheWrite: 0, cacheRead: 0, output: 90 },
    };
    expect(opencode.usage(mixed)).toEqual({ ok: true, value: split });
    const mixedCollector = openCodeUsageCollector();
    mixedCollector.write(`${mixed}\n`);
    expect(mixedCollector.finish()).toEqual(split);
    expect(mixedCollector.diagnostic()?.costUsd).toBeNull();
    // Zero tokens with zero cost stays $0.00.
    expect(opencode.usage(stepFinish(completeTokens(0, 0), 0))).toEqual({
      ok: true,
      value: {
        inputTokens: 0,
        outputTokens: 0,
        model: null,
        costUsd: 0,
        tokens: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 },
      },
    });
  });

  it("holds a bounded part of an unfinished line and still reads the steps around it", () => {
    const collector = openCodeUsageCollector();
    collector.write(`${stepFinish(completeTokens(100, 4), 0.02)}\n`);
    const long = event("text", {
      part: { type: "text", text: "y".repeat(4 * 1024 * 1024) },
    });
    for (let at = 0; at < long.length; at += 64 * 1024)
      collector.write(long.slice(at, at + 64 * 1024));
    expect(collector.held()).toBeLessThanOrEqual(1024 * 1024);
    collector.write(`\n${stepFinish(completeTokens(10, 6), 0.005)}\n`);
    expect(collector.finish()).toEqual({
      inputTokens: 110,
      outputTokens: 10,
      model: null,
      costUsd: expect.closeTo(0.025, 10),
      tokens: { input: 110, cacheWrite: 0, cacheRead: 0, output: 10 },
    });
  });

  it("keeps the total unknown while preserving earlier reported cost when an overlong line is a finished step", () => {
    const collector = openCodeUsageCollector();
    collector.write(`${stepFinish(completeTokens(1, 1), 0.5)}\n`);
    const long = event("step_finish", {
      part: { type: "step-finish", note: "z".repeat(2 * 1024 * 1024) },
    });
    collector.write(`${long}\n`);
    expect(collector.finish()).toEqual(incompleteUsage(1, 1, 0.5));
    expect(collector.diagnostic()?.costUsd).toBeNull();

    const unpriced = openCodeUsageCollector();
    unpriced.write(`${stepFinish(completeTokens(1, 1), 0)}\n${long}\n`);
    expect(unpriced.finish()).toBeNull();
  });

  it("keeps the total unknown while preserving earlier reported cost when an overlong event has a later type field", () => {
    const collector = openCodeUsageCollector();
    collector.write(`${stepFinish(completeTokens(1, 1), 0.5)}\n`);
    collector.write(
      `${event("text", { part: { text: "x".repeat(2 * 1024 * 1024) } }).slice(0, -1)},"type":"step_finish"}\n`,
    );
    expect(collector.finish()).toEqual(incompleteUsage(1, 1, 0.5));
    expect(collector.diagnostic()?.costUsd).toBeNull();
  });

  it("keeps the total unknown while preserving earlier reported cost when a later type field crosses output chunks", () => {
    const collector = openCodeUsageCollector();
    collector.write(`${stepFinish(completeTokens(1, 1), 0.5)}\n`);
    const long = `${event("text", { part: { text: "x".repeat(2 * 1024 * 1024) } }).slice(0, -1)},"ty`;
    collector.write(long);
    collector.write('pe":"step_finish"}\n');
    expect(collector.finish()).toEqual(incompleteUsage(1, 1, 0.5));
    expect(collector.diagnostic()?.costUsd).toBeNull();
  });

  it("keeps the total unknown while preserving earlier reported cost when the retained opening has duplicate type fields", () => {
    const collector = openCodeUsageCollector();
    collector.write(`${stepFinish(completeTokens(1, 1), 0.5)}\n`);
    collector.write(
      `{"type":"text","\\u0074ype":"step_finish","part":{"text":"${"x".repeat(2 * 1024 * 1024)}"}}\n`,
    );
    expect(collector.finish()).toEqual(incompleteUsage(1, 1, 0.5));
    expect(collector.diagnostic()?.costUsd).toBeNull();
  });

  it("bounds a candidate top-level key while skipping an oversized event", () => {
    const collector = openCodeUsageCollector();
    collector.write(`{"type":"text","${"x".repeat(2 * 1024 * 1024)}`);
    expect(collector.held()).toBeLessThanOrEqual(256);
    collector.write('":"ignored"}\n');
    expect(collector.finish()).toBeNull();
  });

  it("keeps a streamed provider refusal after diagnostic output exceeds retention", () => {
    const collector = openCodeUsageCollector();
    collector.write(
      `${errorEvent({ type: "provider.rate-limit", status: 429, message: "slow down" })}\n`,
    );
    collector.write(`${"x".repeat(8193)}\n`);
    expect(collector.refusal()).toMatchObject({
      class: "rate-limited",
      status: 429,
    });
  });

  it("reads a permission request from an error event too large to retain whole", () => {
    const line = JSON.stringify({
      type: "error",
      error: {
        type: "unknown",
        message:
          "Cancelled a request for input this run cannot answer: Web Search",
        response: { body: "x".repeat(64 * 1024) },
      },
    });
    const scanner = openCodePermissionRequestScanner();
    // Split the message across several fed pieces as a stream would.
    for (let i = 0; i < line.length; i += 512)
      scanner.write(line.slice(i, i + 512));
    expect(scanner.request()).toBe("Web Search");
  });

  it("decodes JSON escapes in a streamed permission request as JSON does", () => {
    // `\u006c` is `l`, and an escaped key names the same field.
    const line = String.raw`{"t\u0079pe":"error","error":{"type":"unknown","message":"Cancel\u006ced a request for input this run cannot answer: Web\u0020Search \"quoted\""}}`;
    const decoded = JSON.parse(line) as { error: { message: string } };
    expect(decoded.error.message).toStartWith(
      "Cancelled a request for input this run cannot answer: ",
    );
    const scanner = openCodePermissionRequestScanner();
    for (let i = 0; i < line.length; i += 3)
      scanner.write(line.slice(i, i + 3));
    expect(scanner.request()).toBe("an OpenCode tool");
    const exact = openCodePermissionRequestScanner();
    exact.write(
      String.raw`{"type":"error","error":{"message":"Cancelled a request for input this run cannot answer: Web\u0020Search"}}`,
    );
    expect(exact.request()).toBe("Web Search");
  });

  it("keeps bounded memory for an unterminated run of nested openings", () => {
    const scanner = openCodePermissionRequestScanner();
    const piece = '[{"a":'.repeat(16 * 1024);
    Bun.gc(true);
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 64; i += 1) scanner.write(piece);
    Bun.gc(true);
    const grown = process.memoryUsage().heapUsed - before;
    expect(grown).toBeLessThan(16 * 1024 * 1024);
    // The nesting ends at its newline, and the next event is still read.
    scanner.write(
      `\n${JSON.stringify({ type: "error", error: { message: "Cancelled a request for input this run cannot answer: Question" } })}\n`,
    );
    expect(scanner.request()).toBe("Question");
  });

  it("classifies an overlong permission tool title without retaining the line", () => {
    const scanner = openCodePermissionRequestScanner();
    scanner.write(
      JSON.stringify({
        type: "error",
        error: {
          type: "unknown",
          message: `Cancelled a request for input this run cannot answer: ${"T".repeat(32 * 1024)}`,
        },
      }),
    );
    expect(scanner.request()).toBe("an OpenCode tool");
  });

  it("classify a stop by its exit and the provider's refusal its V2 error event reports", () => {
    const stop = (code: number | null, output: string) =>
      opencode.classifyStop(code, output);
    expect(stop(0, "")).toEqual({ ok: true, value: "ok" });
    expect(stop(null, "")).toEqual({ ok: true, value: "timeout" });
    expect(stop(1, "something broke")).toEqual({ ok: true, value: "failure" });
    const cases: Array<[string, StopClass]> = [
      [
        errorEvent({
          type: "unknown",
          message:
            "Cancelled a request for input this run cannot answer: Web Search",
        }),
        "permission-required",
      ],

      [
        errorEvent({
          type: "provider.rate-limit",
          status: 429,
          message: "slow down",
        }),
        "rate-limited",
      ],
      [
        errorEvent({
          type: "provider.quota",
          status: 402,
          message: "Insufficient credits",
          response: { body: '{"error":{"message":"Insufficient credits"}}' },
        }),
        "too-costly",
      ],
      [
        errorEvent({
          type: "provider.auth",
          status: 401,
          message: "Invalid API key",
          response: { body: '{"error":{"message":"Invalid API key"}}' },
        }),
        "auth",
      ],
      [
        errorEvent({
          type: "provider.quota",
          message: "Plan does not cover this model",
        }),
        "too-costly",
      ],
      [
        errorEvent({
          type: "provider.rate-limit",
          message: "Monthly usage limit reached",
        }),
        "rate-limited",
      ],
      [
        errorEvent({ type: "provider.auth", message: "Missing API key" }),
        "auth",
      ],
      [
        errorEvent({
          type: "provider.no-route",
          message: "Model unavailable: anthropic/claude-sonnet-4-5",
        }),
        "failure",
      ],
      [
        errorEvent({
          type: "unknown",
          message: "EDQUOT: disk quota exceeded",
        }),
        "failure",
      ],
      [
        errorEvent({
          type: "provider.internal",
          status: 500,
          message: "quota service unavailable",
        }),
        "failure",
      ],
      [
        errorEvent({
          type: "provider.quota",
          status: 429,
          message: "You exceeded your current quota",
          response: {
            body: '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}',
          },
        }),
        "too-costly",
      ],
    ];
    for (const [output, expected] of cases)
      expect(stop(1, output)).toEqual({ ok: true, value: expected });
  });

  it("give the shared reader the reset a V2 error event's retryAfterMs names", () => {
    const refusal = classifyProviderRefusal(
      errorEvent({
        type: "provider.rate-limit",
        status: 429,
        message: "request req-7f3a was limited",
        retryAfterMs: 30_000,
      }),
      1_000,
    );
    expect(refusal).toMatchObject({
      class: "rate-limited",
      status: 429,
      resetAtMs: 31_000,
    });
    expect(refusal?.evidence).toBe(
      "the provider answered 429 (rate-limited), retry after 30s",
    );
  });
});

describe("the account an OpenCode pass bills", () => {
  it("is a provider key in the environment, by its fingerprint", () => {
    for (const [variable, value] of [
      ["MELIOUS_API_KEY", "mk-1"],
      ["OPENROUTER_API_KEY", "or-1"],
    ] as const) {
      const identity = opencode.accountIdentity({ [variable]: value });
      expect(identity).toMatchObject({
        vendor: "opencode",
        provenance: variable,
        reason: null,
      });
      expect(identity.account).toMatch(/^api-key:[0-9a-f]{12}$/);
      expect(identity.account).not.toContain(value);
    }
  });

  it("picks the first legacy login by provider name the same way on every host", () => {
    const home = scratch();
    try {
      const account = join(home, "acct");
      const accountData = join(account, "data", "opencode");
      mkdirSync(accountData, { recursive: true });
      writeFileSync(
        join(accountData, "auth.json"),
        JSON.stringify({
          alpha: { type: "api", key: "lower-key" },
          Beta: { type: "api", key: "upper-key" },
        }),
      );
      const env = { HOME: home, [OPENCODE_HOME]: account };
      expect(opencode.accountIdentity(env).account).toMatch(
        /^Beta:api-key:[0-9a-f]{12}$/,
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("is the account's own login, never the host's", () => {
    const home = scratch();
    try {
      const hostData = join(home, ".local", "share", "opencode");
      mkdirSync(hostData, { recursive: true });
      writeFileSync(
        join(hostData, "auth.json"),
        JSON.stringify({ anthropic: { type: "oauth", refresh: "host-login" } }),
      );
      const account = join(home, "acct");
      const accountData = join(account, "data", "opencode");
      mkdirSync(accountData, { recursive: true });
      const env = { HOME: home, [OPENCODE_HOME]: account };
      expect(opencode.accountIdentity(env).account).toBeNull();
      writeFileSync(
        join(accountData, "auth.json"),
        JSON.stringify({ "opencode-go": { type: "api", key: "go-key" } }),
      );
      expect(opencode.accountIdentity(env).account).toMatch(
        /^opencode-go:api-key:[0-9a-f]{12}$/,
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
