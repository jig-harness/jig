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
import { accountWaits } from "../../packages/dispatcher/src/host/account-waits.ts";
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

  test("a refusal still in a slot follows two moves", () => {
    const { runner, save, point, start } = world("codex");
    const saved = start().savedRefusal(runner)(refusal);
    for (const name of ["second", "third"]) {
      save(name, "alder");
      point(name);
      start();
    }
    const restarted = start();
    restarted.learnSaved(saved);
    expect(restarted.canLaunch(runner)).toBe(false);
  });

  test("a refusal still in a slot follows a move there and back", () => {
    const { runner, save, point, start, pass } = world("codex");
    const first = start();
    first.learn(runner, { ...refusal, retryAtMs: START + HOUR });
    const saved = first.savedRefusal(runner)(refusal);
    save("second", "alder");
    point("second");
    start();
    point("first");
    const restarted = start();
    restarted.learnSaved(saved);
    pass(2 * HOUR);
    expect(restarted.canLaunch(runner)).toBe(false);
  });

  test("a refusal does not follow the path to another sign-in in the same file", () => {
    const { runner, save, point, start } = world("codex");
    const saved = start().savedRefusal(runner)(refusal);
    save("second", "alder");
    point("second");
    start();
    save("second", "birch");
    const restarted = start();
    restarted.learnSaved(saved);
    expect(restarted.canLaunch(runner)).toBe(true);
  });

  test("a stop between the move and emptying the old file's wait is made good", async () => {
    const { runner, save, point, start, state, pass, showRoom } =
      world("codex");
    start().learn(runner, refusal);
    const waits = () =>
      readdirSync(state).filter((name) => name.includes(".account-wait-"));
    const [old = ""] = waits();
    const before = readFileSync(join(state, old), "utf8");
    save("second", "alder");
    point("second");
    start();
    // As a process leaves it that ends just before its last write.
    writeFileSync(join(state, old), before);
    const restarted = start();
    pass(HOUR);
    showRoom();
    await restarted.refreshBudgets(signal);
    expect(restarted.canLaunch(runner)).toBe(true);
    point("first");
    expect(start().canLaunch(runner)).toBe(true);
  });

  test("a provider's key for Claude Code is known by its first line", () => {
    const { root, runner, point, start } = world("claude");
    const keyed = { ...runner, baseUrl: "https://provider.example" };
    const key = (name: string, text: string) => {
      mkdirSync(join(root, name), { recursive: true });
      writeFileSync(join(root, name, FILES.claude), text, { mode: 0o600 });
    };
    key("first", "key-alder\nnote one\n");
    start([keyed]).learn(keyed, refusal);
    key("second", "key-alder\nnote two\n");
    point("second");
    expect(start([keyed]).canLaunch(keyed)).toBe(false);
    key("third", "key-birch\nnote two\n");
    point("third");
    expect(start([keyed]).canLaunch(keyed)).toBe(true);
  });

  test("two provider keys beside the same Claude token are two sign-ins", () => {
    const { root, runner, point, start } = world("claude");
    const keyed = { ...runner, baseUrl: "https://provider.example" };
    for (const [name, key] of [
      ["first", "key-alder"],
      ["second", "key-birch"],
    ] as const) {
      mkdirSync(join(root, name), { recursive: true });
      const text = `${key}\nCLAUDE_CODE_OAUTH_TOKEN=token-shared\n`;
      writeFileSync(join(root, name, FILES.claude), text, { mode: 0o600 });
    }
    start([keyed]).learn(keyed, refusal);
    point("second");
    expect(start([keyed]).canLaunch(keyed)).toBe(true);
  });

  test("a runner keeps its wait when one that read another part of the file is gone", () => {
    const { root, runner, point, start } = world("claude");
    const keyed = {
      ...runner,
      name: "keyed",
      baseUrl: "https://provider.example",
    };
    for (const name of ["first", "second"]) {
      mkdirSync(join(root, name), { recursive: true });
      const text = "key-birch\nCLAUDE_CODE_OAUTH_TOKEN=token-alder\n";
      writeFileSync(join(root, name, FILES.claude), text, { mode: 0o600 });
    }
    start([keyed, runner]).learn(runner, refusal);
    point("second");
    expect(start().canLaunch(runner)).toBe(false);
  });

  test("a wait that moves onto a newer one keeps the newer refusal's time", () => {
    const { state } = world("codex");
    let time = START;
    const waits = accountWaits({ state, instance: "hub" }, () => time);
    const windows = [{ name: "short" }] as const;
    const spend = (key: string) =>
      waits.learn(waits.refusal(key, time, refusal.retryAtMs, windows, "s"));
    spend("old");
    time += HOUR;
    spend("new");
    waits.carry("new", waits.get("old"), (source) => source);
    expect(waits.get("new").wait).toMatchObject({
      atMs: START + HOUR,
      source: "s",
    });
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

  test("runners that leave a shared file one after the other both keep its wait", () => {
    const { root, runner, save, point, start } = world("codex");
    const other = { ...runner, name: "other", signIn: join(root, "other") };
    const both = [runner, other];
    symlinkSync(join(root, "first"), other.signIn);
    start(both).learn(runner, refusal);
    save("second", "alder", 1);
    point("second");
    start(both);
    save("third", "alder", 1);
    rmSync(other.signIn);
    symlinkSync(join(root, "third"), other.signIn);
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
