import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import type { Runner } from "../../packages/dispatcher/src/host/config.ts";
import { openRunners } from "../../packages/dispatcher/src/host/runners.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "jig-sign-in-move-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const HOUR = 3_600_000;
const START = 1_000_000;
const { signal } = new AbortController();
const digest = `sha256:${"a".repeat(64)}`;
type Kind = Runner["kind"];

const jwt = (user: string, issued: number) =>
  `e30.${Buffer.from(
    JSON.stringify({
      iat: issued,
      "https://api.openai.com/auth": { chatgpt_user_id: user },
    }),
  ).toString("base64url")}.synthetic`;

/** The sign-in of `who`, as its file reads after `renewal` renewals. */
const SIGN_INS: Readonly<
  Record<Kind, (who: string, renewal: number) => string>
> = {
  codex: (who, renewal) =>
    JSON.stringify({
      tokens: {
        account_id: "shared-workspace",
        id_token: jwt(who, renewal),
        access_token: `access-${who}-${renewal}`,
        refresh_token: `refresh-${who}-${renewal}`,
      },
    }),
  antigravity: (who, renewal) =>
    JSON.stringify({
      token: {
        access_token: `access-${who}-${renewal}`,
        refresh_token: `refresh-${who}`,
      },
    }),
  claude: (who, renewal) =>
    `# copy ${renewal}\nCLAUDE_CODE_OAUTH_TOKEN=token-${who}\n`,
  opencode: (who) => `key-${who}\n`,
};
const FILES: Readonly<Record<Kind, string>> = {
  codex: "auth.json",
  antigravity: ".gemini/antigravity-cli/antigravity-oauth-token",
  claude: "sign-in.env",
  opencode: "provider.key",
};

const refusal = {
  kind: "refused",
  code: "budget-exhausted",
  reason: "Spent",
  retryAtMs: START + 24 * HOUR,
} as const;

/** A runner whose sign-in path is a symlink that can be pointed elsewhere. */
function world(kind: Kind) {
  const root = mkdtempSync(join(scratch, `${kind}-`));
  const link = join(root, "current");
  const isDirectory = kind === "codex" || kind === "antigravity";
  const home = (name: string) => join(root, name);
  function save(name: string, who: string, renewal = 0) {
    const file = join(home(name), FILES[kind]);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, SIGN_INS[kind](who, renewal), { mode: 0o600 });
  }
  function point(name: string) {
    rmSync(link, { force: true });
    symlinkSync(isDirectory ? home(name) : join(home(name), FILES[kind]), link);
  }
  const runner: Runner = {
    name: kind,
    kind,
    model: kind === "antigravity" ? "gemini-4-neon-high" : "gpt-6.2-sol",
    signIn: link,
    ...(kind === "opencode" && { baseUrl: "https://provider.example/zen/go" }),
    procedure: "do-item",
    minutes: 60,
    slots: 2,
  };
  const program = join(root, "limits");
  const answer = join(root, "usage.json");
  writeFileSync(program, `#!/bin/sh\ncat '${answer}'\n`);
  chmodSync(program, 0o755);
  const state = join(root, "state");
  const said: string[] = [];
  let time = START;
  const start = (runners: readonly Runner[] = [runner]) =>
    openRunners({
      config: {
        harness: { program, manifestDigest: digest, packageDigest: digest },
        runners,
        state,
        instance: "hub",
      },
      unitSignIn: {},
      clock: { now: () => time, sleep: () => Promise.resolve() },
      elapsed: () => time - START,
      log: (event, details) => said.push(JSON.stringify({ event, details })),
      changed: () => undefined,
    });
  save("first", "alder");
  point("first");
  return {
    root,
    runner,
    state,
    said,
    save,
    point,
    start,
    pass: (ms: number) => {
      time += ms;
    },
    showRoom() {
      const names = ["short", "weekly", "monthly"];
      writeFileSync(
        answer,
        JSON.stringify({
          schema: "jig-runner-limits/v1",
          state: "ok",
          reason: "Available",
          readAtMs: time,
          resetsAtMs: null,
          windows: names.map((name) => ({
            name,
            ...(kind === "antigravity" && { group: "gemini" }),
            usedPercent: 0,
            resetsAtMs: START + 24 * HOUR,
          })),
        }),
      );
    },
  };
}

describe("a sign-in path pointed at another file", () => {
  test.each(["codex", "claude", "antigravity", "opencode"] as const)(
    "keeps the learned %s wait for the same sign-in until its deadline",
    (kind) => {
      const { runner, save, point, start, pass } = world(kind);
      start().learn(runner, refusal);
      save("second", "alder", 1);
      point("second");
      expect(start().canLaunch(runner)).toBe(false);
      pass(24 * HOUR - 1);
      expect(start().canLaunch(runner)).toBe(false);
      pass(1);
      expect(start().canLaunch(runner)).toBe(true);
    },
  );

  test.each(["codex", "claude", "antigravity", "opencode"] as const)(
    "starts a different %s sign-in without the old wait",
    (kind) => {
      const { runner, save, point, start } = world(kind);
      start().learn(runner, refusal);
      save("second", "birch");
      point("second");
      expect(start().canLaunch(runner)).toBe(true);
    },
  );

  test("a fresh reading of the moved sign-in ends the wait early", async () => {
    const { runner, save, point, start, pass, showRoom } = world("codex");
    start().learn(runner, refusal);
    save("second", "alder", 1);
    point("second");
    const restarted = start();
    expect(restarted.canLaunch(runner)).toBe(false);
    pass(HOUR);
    showRoom();
    await restarted.refreshBudgets(signal);
    expect(restarted.canLaunch(runner)).toBe(true);
    // Neither file brings the ended wait back.
    point("first");
    expect(start().canLaunch(runner)).toBe(true);
  });

  test("a refusal still in a slot is learned once, also after two restarts", async () => {
    const { runner, save, point, start, pass, showRoom } = world("codex");
    const saved = start().savedRefusal(runner)(refusal);
    save("second", "alder", 1);
    point("second");
    start();
    const restarted = start();
    expect(restarted.canLaunch(runner)).toBe(true);
    restarted.learnSaved(saved);
    expect(restarted.canLaunch(runner)).toBe(false);
    pass(HOUR);
    showRoom();
    await restarted.refreshBudgets(signal);
    expect(restarted.canLaunch(runner)).toBe(true);
    // The slot may still hold it when the next process starts.
    const last = start();
    last.learnSaved(saved);
    expect(last.canLaunch(runner)).toBe(true);
  });

  test("a runner that stays on the old file keeps its wait too", () => {
    const { root, runner, save, point, start } = world("codex");
    const direct = { ...runner, name: "direct", signIn: join(root, "first") };
    const both = [runner, direct];
    start(both).learn(runner, refusal);
    save("second", "alder", 1);
    point("second");
    const restarted = start(both);
    expect(both.map(restarted.canLaunch)).toEqual([false, false]);
  });

  test("a wait learned after a new sign-in in place moves with that sign-in", () => {
    const { runner, save, point, start } = world("codex");
    const first = start();
    save("first", "birch");
    first.learn(runner, refusal);
    save("second", "birch", 1);
    point("second");
    expect(start().canLaunch(runner)).toBe(false);
  });

  test("an unreadable file does not lose the wait", () => {
    const { runner, save, point, start } = world("codex");
    start().learn(runner, refusal);
    point("missing");
    start();
    save("second", "alder", 1);
    point("second");
    expect(start().canLaunch(runner)).toBe(false);
  });

  test("clear-limit after the move clears the wait for good", () => {
    const { root, runner, save, point, start, state, pass } = world("codex");
    start().learn(runner, refusal);
    save("second", "alder", 1);
    point("second");
    const file = join(root, "host.json");
    writeFileSync(
      file,
      JSON.stringify({
        instance: "hub",
        harness: {
          program: "/opt/jig",
          manifestDigest: digest,
          packageDigest: digest,
        },
        repositories: { "acme/app": "/srv/app" },
        git: "/usr/bin/git",
        gh: "/usr/bin/gh",
        state,
        runners: [runner],
      }),
    );
    const cleared = Bun.spawnSync([
      process.execPath,
      join(import.meta.dir, "../../packages/dispatcher/src/main.ts"),
      "clear-limit",
      "--config",
      file,
      "--runner",
      runner.name,
    ]);
    expectSpawnExit(cleared, 0);
    // The trial interval after a refusal still applies.
    const restarted = start();
    pass(HOUR);
    expect(restarted.canLaunch(runner)).toBe(true);
  });

  test.each(["codex", "claude", "antigravity", "opencode"] as const)(
    "writes nothing of the %s sign-in to its state or log",
    (kind) => {
      const { runner, save, point, start, state, said } = world(kind);
      start().learn(runner, refusal);
      save("second", "alder", 1);
      point("second");
      start().canLaunch(runner);
      const written = readdirSync(state).map((name) =>
        readFileSync(join(state, name), "utf8"),
      );
      expect(written.length).toBeGreaterThan(1);
      expect([...written, ...said].join("\n")).not.toMatch(
        /alder|shared-workspace/,
      );
    },
  );
});
