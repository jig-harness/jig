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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { accountWaits } from "../../packages/dispatcher/src/host/account-waits.ts";
import { claudeAccountRefusal } from "../../packages/harness/src/claude-refusal.ts";
import {
  parseHostConfig,
  type Runner,
} from "../../packages/dispatcher/src/host/config.ts";
import { holdAlone } from "../../packages/dispatcher/src/host/process.ts";
import {
  accountWaitKey,
  quotaWindows,
  reportLimit,
} from "../../packages/dispatcher/src/host/quotas.ts";
import {
  CLAUDE_SIGN_IN,
  openRunners,
} from "../../packages/dispatcher/src/host/runners.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "jig-account-wait-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const nowMs = 1_000_000;
const clock = { now: () => nowMs, sleep: () => Promise.resolve() };
const { signal } = new AbortController();
const codexHome = join(scratch, "codex");
mkdirSync(codexHome);
const codex: Runner = {
  name: "codex",
  kind: "codex",
  model: "gpt-6.2-sol",
  signIn: codexHome,
  procedure: "do-item",
  minutes: 60,
  slots: 2,
};
const claude: Runner = {
  name: "claude",
  kind: "claude",
  model: "claude-sonnet-5-5",
  procedure: "do-item",
  minutes: 60,
  slots: 2,
};
const digest = `sha256:${"a".repeat(64)}`;
const BASE_CONFIG = {
  instance: "hub",
  harness: {
    program: "/opt/jig",
    manifestDigest: digest,
    packageDigest: digest,
  },
  repositories: { "acme/app": "/srv/app" },
  git: "/usr/bin/git",
  gh: "/usr/bin/gh",
};

function harness(said: string) {
  const program = join(scratch, `limits-${crypto.randomUUID()}`);
  writeFileSync(program, `#!/bin/sh\n${said}\n`);
  chmodSync(program, 0o755);
  return { program, manifestDigest: "", packageDigest: "" };
}

describe("dispatcher account waits", () => {
  test("clears a combined OpenCode wait for addresses with and without a trailing slash", async () => {
    const state = mkdtempSync(join(scratch, "opencode-address-"));
    const signIn = join(state, "key");
    const baseUrl = "https://provider.example/zen/go";
    const first = {
      ...codex,
      name: "opencode",
      kind: "opencode",
      model: "example-provider/model-1",
      signIn,
      baseUrl,
    } as const;
    const second = { ...first, name: "opencode-peer", baseUrl: `${baseUrl}/` };
    const resetsAtMs = nowMs + 86_400_000;
    const readAtMs = nowMs + 30 * 60_000;
    const reading = {
      schema: "jig-runner-limits/v1",
      state: "ok",
      reason: "Available",
      readAtMs,
      resetsAtMs: null,
      windows: ["short", "weekly", "monthly"].map((name) => ({
        name,
        usedPercent: 0,
        resetsAtMs,
      })),
    };
    const config = parseHostConfig({
      ...BASE_CONFIG,
      harness: {
        ...BASE_CONFIG.harness,
        program: harness(`echo '${JSON.stringify(reading)}'`).program,
      },
      state,
      runners: [first, second],
    });
    let time = nowMs;
    const runners = openRunners({
      config,
      unitSignIn: {},
      clock: { ...clock, now: () => time },
      elapsed: () => time - nowMs,
      log: () => undefined,
      changed: () => undefined,
    });
    for (const runner of config.runners)
      expect(runners.start(runner, runner.name)).toBe(true);
    for (const runner of config.runners) {
      runners.learn(runner, {
        kind: "refused",
        code: "budget-exhausted",
        reason: "Spent",
        retryAtMs: resetsAtMs,
      });
      runners.ended(runner, runner.name);
      expect(runners.canLaunch(runner)).toBe(false);
    }
    time = readAtMs;
    expect(await runners.refreshBudgets(signal)).toBe(true);
    expect(runners.skippedRunners()).toEqual([]);
  });

  test("a spend cap holds back the runners that would get the same answer, and names itself", () => {
    const account = { name: "Cedar", provider: "anthropic", shared: false };
    const config = parseHostConfig({
      ...BASE_CONFIG,
      state: mkdtempSync(join(scratch, "spend-cap-")),
      runners: [
        { ...claude, account, metered: true },
        { ...claude, name: "peer", account },
        { ...claude, name: "other-model", model: "claude-opus-5-5", account },
        { ...claude, name: "spare" },
      ],
    });
    const [capped, peer, otherModel, spare] = config.runners;
    if (!capped || !peer || !otherModel || !spare)
      throw new Error("four runners");
    let time = nowMs;
    const runners = openRunners({
      config,
      unitSignIn: {},
      clock: { ...clock, now: () => time },
      log: () => undefined,
      changed: () => undefined,
    });
    runners.spendCapped(capped, "Spent for today", 600_000);
    expect(config.runners.map(runners.isUsable)).toEqual([
      false,
      false,
      true,
      true,
    ]);
    expect(runners.spendCapOn([capped, peer])).toBe("Spent for today");
    // The cap may have a price for the account's other model.
    expect(runners.spendCapOn([capped, otherModel])).toBeUndefined();
    expect(runners.capacityUntil([capped, peer])).toBe(nowMs + 600_000);
    time += 600_000;
    expect(runners.isUsable(capped)).toBe(true);
    expect(runners.spendCapOn([capped])).toBeUndefined();
  });

  test("a metered runner names the account it bills", () => {
    const read = (runner: object) => () =>
      parseHostConfig({
        ...BASE_CONFIG,
        state: scratch,
        runners: [{ ...claude, ...runner }],
      }).runners[0];
    const account = { name: "Cedar", provider: "anthropic" };
    expect(read({ account, metered: true })()).toMatchObject({ metered: true });
    expect(read({ account, metered: false })()).not.toHaveProperty("metered");
    expect(read({ metered: true })).toThrow("needs the public");
    expect(read({ account, metered: "yes" })).toThrow("true or false");
  });

  test("a cleared but unsettled refusal does not revive", async () => {
    const state = mkdtempSync(join(scratch, "independent-"));
    let time = nowMs;
    const reset = nowMs + 86_400_000;
    const refusal = {
      kind: "refused",
      code: "budget-exhausted",
      reason: "Spent",
      retryAtMs: reset,
    } as const;
    const reading = {
      schema: "jig-runner-limits/v1",
      state: "ok",
      reason: "Available",
      readAtMs: nowMs + 240_001,
      resetsAtMs: null,
      windows: ["short", "weekly"].map((name) => ({
        name,
        usedPercent: 0,
        resetsAtMs: reset,
      })),
    };
    const options = {
      config: {
        harness: harness(`echo '${JSON.stringify(reading)}'`),
        runners: [codex],
        state,
        instance: "probe",
      },
      unitSignIn: {},
      clock: { ...clock, now: () => time },
      elapsed: () => time - nowMs,
      log: () => undefined,
      changed: () => undefined,
    };
    const first = openRunners(options);
    const saved = first.savedRefusal(codex)(refusal);
    first.learn(codex, refusal);
    expect(first.canLaunch(codex)).toBe(false);
    time += 240_001;
    await first.refreshBudgets(signal);
    expect(first.canLaunch(codex)).toBe(true);
    const restarted = openRunners(options);
    restarted.learnSaved(saved);
    expect(restarted.canLaunch(codex)).toBe(true);
  });

  test("clear reports its full shared account scope", () => {
    const state = mkdtempSync(join(scratch, "independent-"));
    const peer = { ...codex, name: "codex-peer" };
    const config = { ...BASE_CONFIG, state, runners: [codex, peer] };
    const file = join(state, "host.json");
    writeFileSync(file, JSON.stringify(config));
    const key = accountWaitKey(codex, join(codexHome, "auth.json"));
    const stored = accountWaits(config);
    stored.learn(
      stored.refusal(
        key,
        Date.now(),
        Date.now() + 86_400_000,
        quotaWindows(codex),
      ),
    );
    const pending = stored.refusal(
      key,
      Date.now(),
      Date.now() + 86_400_000,
      quotaWindows(codex),
    );
    const cleared = Bun.spawnSync([
      process.execPath,
      join(import.meta.dir, "../../packages/dispatcher/src/main.ts"),
      "clear-limit",
      "--config",
      file,
      "--runner",
      codex.name,
    ]);
    expectSpawnExit(cleared, 0);
    const restarted = accountWaits(config);
    restarted.learn(pending);
    expect(restarted.get(key).wait).toBeUndefined();
    expect(JSON.parse(cleared.stdout.toString())).toMatchObject({
      runners: ["codex", "codex-peer"],
    });
  });

  test("shared-account peers agree on a learned refusal", async () => {
    const state = mkdtempSync(join(scratch, "independent-"));
    let time = nowMs;
    const reset = nowMs + 86_400_000;
    const peer: Runner = {
      ...codex,
      name: "codex-peer",
      reserve: { short: 10 },
    };
    const reading = {
      schema: "jig-runner-limits/v1",
      state: "ok",
      reason: "Available",
      readAtMs: nowMs + 240_001,
      resetsAtMs: null,
      windows: ["short", "weekly"].map((name) => ({
        name,
        usedPercent: 95,
        resetsAtMs: reset,
      })),
    };
    const options = {
      config: {
        harness: harness(`echo '${JSON.stringify(reading)}'`),
        runners: [codex, peer],
        state,
        instance: "probe",
      },
      unitSignIn: {},
      clock: { ...clock, now: () => time },
      elapsed: () => time - nowMs,
      log: () => undefined,
      changed: () => undefined,
    };
    const runners = openRunners(options);
    runners.learn(codex, {
      kind: "refused",
      code: "budget-exhausted",
      reason: "Spent",
      retryAtMs: reset,
    });
    expect(runners.canLaunch(peer)).toBe(false);
    time += 240_001;
    await runners.refreshBudgets(signal);
    expect(runners.canLaunch(codex)).toBe(true);
    expect(
      runners.skippedRunners().find((skip) => skip.runner === peer.name),
    ).toBeUndefined();
  });

  test("reading from a similarly named account leaves the refusal", async () => {
    const state = mkdtempSync(join(scratch, "independent-"));
    const other: Runner = {
      ...codex,
      name: "codex-other",
      signIn: join(state, "other-sign-in"),
    };
    const reset = nowMs + 86_400_000;
    let time = nowMs;
    const reading = {
      schema: "jig-runner-limits/v1",
      state: "ok",
      reason: "Available",
      readAtMs: nowMs + 240_001,
      resetsAtMs: null,
      windows: ["short", "weekly"].map((name) => ({
        name,
        usedPercent: 0,
        resetsAtMs: reset,
      })),
    };
    const options = {
      config: {
        harness: harness(
          `case "$CODEX_HOME" in */other-sign-in) echo '${JSON.stringify(reading)}';; *) exit 1;; esac`,
        ),
        runners: [other, codex],
        state,
        instance: "probe",
      },
      unitSignIn: {},
      clock: { ...clock, now: () => time },
      elapsed: () => time - nowMs,
      log: () => undefined,
      changed: () => undefined,
    };
    const runners = openRunners(options);
    runners.learn(codex, {
      kind: "refused",
      code: "budget-exhausted",
      reason: "Spent",
      retryAtMs: reset,
    });
    time += 240_001;
    await runners.refreshBudgets(signal);
    expect(runners.canLaunch(codex)).toBe(false);
    expect(runners.canLaunch(other)).toBe(true);
  });

  test("wall clock jumps do not expire the retry interval", () => {
    let time = nowMs;
    const options = {
      config: { harness: harness("exit 1"), runners: [codex] },
      unitSignIn: {},
      clock: { ...clock, now: () => time },
      elapsed: () => 0,
      log: () => undefined,
      changed: () => undefined,
    };
    const runners = openRunners(options);
    for (let n = 0; n < 65; n++) {
      runners.learn(codex, {
        kind: "refused",
        code: "budget-exhausted",
        reason: "Spent",
        retryAtMs: time - 1,
      });
      expect(runners.canLaunch(codex)).toBe(false);
      time += 60_000;
      expect(runners.canLaunch(codex)).toBe(false);
      time -= 120_000;
      expect(runners.canLaunch(codex)).toBe(false);
    }
  });

  test("changing a sign-in stamp leaves the wait in place", () => {
    const state = mkdtempSync(join(scratch, "independent-"));
    const runner = { ...codex, signIn: state };
    const auth = join(state, "auth.json");
    writeFileSync(auth, "synthetic sign-in marker");
    const options = {
      config: {
        harness: harness("exit 1"),
        runners: [runner],
        state,
        instance: "probe",
      },
      unitSignIn: {},
      clock,
      log: () => undefined,
      changed: () => undefined,
    };
    const runners = openRunners(options);
    runners.learn(runner, {
      kind: "refused",
      code: "budget-exhausted",
      reason: "Spent",
      retryAtMs: nowMs + 86_400_000,
    });
    expect(runners.canLaunch(runner)).toBe(false);
    utimesSync(auth, 1, 1);
    expect(runners.canLaunch(runner)).toBe(false);
  });

  test.each(["matched-short", "unverified-weekly"] as const)(
    "a weekly reading cannot clear a short refusal (%s)",
    async (mode) => {
      const state = mkdtempSync(join(scratch, "independent-"));
      const answer = join(state, "usage.json");
      const reset = nowMs + 86_400_000;
      let time = nowMs;
      const read = (
        readState: string,
        names: readonly string[],
        initial: boolean,
      ) =>
        writeFileSync(
          answer,
          JSON.stringify({
            schema: "jig-runner-limits/v1",
            state: readState,
            reason: "Usage",
            readAtMs: time,
            resetsAtMs: null,
            windows: names.map((name) => ({
              name,
              usedPercent: 0,
              resetsAtMs:
                name === "weekly" && mode === "matched-short"
                  ? reset + (initial ? 86_400_000 : 86_400_001)
                  : reset,
            })),
          }),
        );
      const options = {
        config: {
          harness: harness(`cat '${answer}'`),
          runners: [codex],
          state,
          instance: "probe",
        },
        unitSignIn: {},
        clock: { ...clock, now: () => time },
        elapsed: () => time - nowMs,
        log: () => undefined,
        changed: () => undefined,
      };
      const runners = openRunners(options);
      if (mode === "matched-short") read("ok", ["short", "weekly"], true);
      else read("unknown", ["weekly"], true);
      await runners.refreshBudgets(signal);
      time += 1;
      runners.learn(codex, {
        kind: "refused",
        code: "budget-exhausted",
        reason: "Short window spent",
        retryAtMs: reset,
      });
      expect(runners.canLaunch(codex)).toBe(false);
      time += 240_001;
      read("ok", ["weekly"], false);
      await runners.refreshBudgets(signal);
      expect(runners.canLaunch(codex)).toBe(false);
    },
  );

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
            readAtMs: time,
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
        elapsed: () => time - nowMs,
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
      readings(complete, 0, { readAtMs: undefined });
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
        const key = accountWaitKey(
          runner,
          options.unitSignIn.JIG_OPENCODE_KEY_FILE,
        );
        const stateOf = () =>
          accountWaits(options.config, options.elapsed).get(key);
        expect(stateOf().wait).toBeDefined();
        reportLimit(options.config, runner, time, resetsAtMs + 1);
        expect(restarted.canLaunch(runner)).toBe(false);
        time += 240_001;
        readings(complete, 0);
        await restarted.refreshBudgets(signal);
        expect(stateOf().wait).toBeUndefined();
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
      elapsed: () => time - nowMs,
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

  test("one Antigravity sign-in waits across model groups, but only its refused group can clear it", async () => {
    const state = mkdtempSync(join(scratch, "model-groups-"));
    const gemini: Runner = {
      ...codex,
      name: "gemini",
      kind: "antigravity",
      signIn: state,
      model: "gemini-neon",
    };
    const peer: Runner = {
      ...gemini,
      name: "third-party",
      model: "claude-sonnet",
    };
    let time = nowMs;
    const reset = nowMs + 86_400_000;
    const file = join(state, "usage.json");
    const readings = (group: "gemini" | "claude-gpt") =>
      writeFileSync(
        file,
        JSON.stringify({
          schema: "jig-runner-limits/v1",
          state: "ok",
          reason: "Usage",
          resetsAtMs: null,
          readAtMs: time,
          windows: ["short", "weekly"].map((name) => ({
            name,
            group,
            usedPercent: 0,
            resetsAtMs: reset,
          })),
        }),
      );
    const runners = openRunners({
      config: {
        harness: harness(`cat "${file}"`),
        runners: [gemini, peer],
        state,
        instance: "test",
      },
      unitSignIn: {},
      clock: { ...clock, now: () => time },
      elapsed: () => time - nowMs,
      log: () => undefined,
      changed: () => undefined,
    });
    runners.learn(gemini, {
      kind: "refused",
      code: "budget-exhausted",
      reason: "Spent",
      retryAtMs: reset,
    });
    expect(runners.canLaunch(peer)).toBe(false);
    time += 240_001;
    readings("claude-gpt");
    await runners.refreshBudgets(signal);
    expect(runners.canLaunch(peer)).toBe(false);
    time += 240_001;
    readings("gemini");
    await runners.refreshBudgets(signal);
    expect(runners.start(peer, "trial")).toBe(true);
    expect(runners.start(gemini, "second")).toBe(false);
  });

  test("a peer's other quota source cannot clear the shared execution sign-in's wait", async () => {
    const state = mkdtempSync(join(scratch, "quota-source-"));
    const execution = join(state, "sign-in.env");
    writeFileSync(execution, `${CLAUDE_SIGN_IN}=synthetic-execution\n`);
    const scope = (name: string) => {
      const dir = join(state, name);
      mkdirSync(dir);
      writeFileSync(
        join(dir, ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: { accessToken: name, expiresAt: nowMs + 86_400_000 },
        }),
        { mode: 0o600 },
      );
      return dir;
    };
    const runner = {
      ...claude,
      signIn: execution,
      quotaSource: scope("refused"),
    };
    const peer = { ...runner, name: "peer", quotaSource: scope("other") };
    const ownReading = join(state, "own-reading");
    const reading = join(state, "reading");
    const reset = nowMs + 86_400_000;
    let time = nowMs;
    const healthy = () =>
      writeFileSync(
        reading,
        JSON.stringify({
          schema: "jig-runner-limits/v1",
          state: "ok",
          reason: "Available",
          resetsAtMs: null,
          readAtMs: time,
          windows: ["short", "weekly"].map((name) => ({
            name,
            usedPercent: 0,
            resetsAtMs: reset,
          })),
        }),
      );
    const runners = openRunners({
      config: {
        harness: harness(
          `[ "$CLAUDE_CODE_OAUTH_TOKEN" != refused ] || [ -e "${ownReading}" ] || exit 1; cat "${reading}"`,
        ),
        runners: [runner, peer],
        state,
        instance: "test",
      },
      unitSignIn: {},
      clock: { ...clock, now: () => time },
      elapsed: () => time - nowMs,
      log: () => undefined,
      changed: () => undefined,
    });
    runners.learn(runner, {
      kind: "refused",
      code: "budget-exhausted",
      reason: "Spent",
      retryAtMs: reset,
    });
    time += 240_001;
    healthy();
    await runners.refreshBudgets(signal);
    expect(runners.canLaunch(runner)).toBe(false);
    expect(runners.canLaunch(peer)).toBe(false);

    time += 240_001;
    writeFileSync(ownReading, "");
    healthy();
    await runners.refreshBudgets(signal);
    expect(runners.canLaunch(runner)).toBe(true);
    expect(runners.canLaunch(peer)).toBe(true);
  });

  test("one trial serves every alias, with growing intervals even across restart", () => {
    const peer = { ...codex, name: "same-account" };
    const state = mkdtempSync(join(scratch, "trial-"));
    let elapsed = 0;
    let wall = nowMs;
    const options = {
      config: {
        harness: harness("exit 1"),
        runners: [codex, peer],
        state,
        instance: "test",
      },
      unitSignIn: {},
      clock: { ...clock, now: () => wall },
      elapsed: () => elapsed,
      log: () => undefined,
      changed: () => undefined,
    };
    const refuse = (runners: ReturnType<typeof openRunners>, runner: Runner) =>
      runners.learn(runner, {
        kind: "refused",
        code: "budget-exhausted",
        reason: "Spent",
        retryAtMs: wall - 1,
      });
    const first = openRunners(options);
    expect(first.start(codex, "already-running")).toBe(true);
    refuse(first, codex);
    elapsed = 60_000;
    expect(first.start(peer, "too-soon")).toBe(false);
    first.ended(codex, "already-running");
    expect(first.start(peer, "first-trial")).toBe(true);
    expect(first.start(codex, "duplicate")).toBe(false);
    const restarted = openRunners(options);
    restarted.recovered();
    wall -= 3_600_000;
    expect(restarted.start(codex, "after-restart")).toBe(false);
    elapsed += 15 * 60_000;
    expect(restarted.start(codex, "second-trial")).toBe(true);
    refuse(restarted, codex);
    restarted.ended(codex, "second-trial");
    elapsed += 30 * 60_000 - 1;
    expect(restarted.start(peer, "before-third")).toBe(false);
    elapsed += 1;
    expect(restarted.start(peer, "third-trial")).toBe(true);
    restarted.ended(peer, "third-trial", true);
    expect(restarted.start(codex, "ordinary")).toBe(true);
    expect(restarted.start(peer, "ordinary-peer")).toBe(true);
  });

  test("accountWaiting follows a wait learned after admission, not its own trial", () => {
    const peer = { ...codex, name: "same-account" };
    const other = {
      ...codex,
      name: "other-account",
      signIn: join(scratch, "other-account"),
    };
    const state = mkdtempSync(join(scratch, "waiting-"));
    let elapsed = 0;
    let wall = nowMs;
    const runners = openRunners({
      config: {
        harness: harness("exit 1"),
        runners: [codex, peer, other],
        state,
        instance: "test",
      },
      unitSignIn: {},
      clock: { ...clock, now: () => wall },
      elapsed: () => elapsed,
      log: () => undefined,
      changed: () => undefined,
    });
    const refuse = () =>
      runners.learn(codex, {
        kind: "refused",
        code: "budget-exhausted",
        reason: "Spent",
        retryAtMs: wall - 1,
      });
    expect(runners.accountWaiting(codex)).toBe(false);
    expect(runners.start(codex, "first")).toBe(true);
    expect(runners.accountWaiting(codex)).toBe(false);
    refuse();
    expect(runners.accountWaiting(codex)).toBe(true);
    expect(runners.accountWaiting(peer)).toBe(true);
    expect(runners.accountWaiting(other)).toBe(false);
    runners.ended(codex, "first");
    wall += 60_000;
    elapsed += 60_000;
    expect(runners.start(peer, "trial")).toBe(true);
    expect(runners.accountWaiting(peer)).toBe(false);
    refuse();
    expect(runners.accountWaiting(peer)).toBe(true);
    expect(runners.accountWaiting(other)).toBe(false);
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
    const stored = accountWaits(config);
    const key = accountWaitKey(codex, join(codexHome, "auth.json"));
    const otherKey = accountWaitKey(other, join(other.signIn, "auth.json"));
    const now = Date.now();
    const reset = now + 86_400_000;
    stored.learn(stored.refusal(key, now, reset, quotaWindows(codex)));
    stored.learn(stored.refusal(otherKey, now, reset, quotaWindows(other)));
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
    expect(stored.get(key).wait?.untilMs).toBe(reset);
    expectSpawnExit(clear(), 0);
    const restarted = accountWaits(config);
    expect(restarted.get(key).wait).toBeUndefined();
    expect(restarted.get(otherKey).wait?.untilMs).toBe(reset);
  });

  test("waits until the weekly reset when a Claude refusal notice names the year", () => {
    const atMs = Date.parse("2026-12-29T11:30:00Z");
    const expectedMs = Date.parse("2027-01-03T09:00:00Z");
    const stdout = `${JSON.stringify({
      type: "result",
      is_error: true,
      result:
        "You've hit your weekly limit · resets Jan 3, 2027, 10am (Europe/Amsterdam)",
    })}\n`;
    const refused = claudeAccountRefusal(stdout, atMs);
    expect(refused).toEqual({ kind: "limit", resetsAtMs: expectedMs });
    const waits = accountWaits();
    const wait = waits.refusal(
      "claude-year",
      atMs,
      refused?.kind === "limit" ? refused.resetsAtMs : undefined,
      quotaWindows(claude),
    );
    expect(wait.untilMs).toBe(expectedMs);
  });
});
