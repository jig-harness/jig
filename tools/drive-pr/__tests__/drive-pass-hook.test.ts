/**
 * drive-pr suite: a Claude Code pass does not start when its turn-budget guard
 * gives no answer, and a pass that started has each call refused once the
 * guard stops answering. The stand-in for `claude` records what it was started
 * with; the hook it was given is then run as Claude Code runs it.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  prepareRoundPass,
  runRoundPass,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-round.ts";
import { guardClaudePass } from "../../../packages/harness/src/shared/drive-pass-hook.ts";
import { PASS_GUARD_ENV } from "../../../plugin/shared/drive-pass-guard.ts";
import { spawnSync } from "../../../plugin/shared/guarded-git-spawn.ts";

const PLUGIN = join(import.meta.dir, "..", "..", "..", "plugin");
const PATH = `${dirname(process.execPath)}:/usr/bin:/bin`;
const HOOKS_OFF = '{"disableAllHooks":true}';
const UTF16 = "UTF-16LE:";
const OWN = '{"model":"x","env":{"KEPT":"1","CLAUDE_CODE_SIMPLE":"no"}}';
const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

interface Hook {
  command: string;
  timeout: number;
  onFailure?: string;
}
interface Settings {
  disableAllHooks?: boolean;
  env?: Record<string, string>;
  hooks: { PreToolUse: { matcher?: string; hooks: Hook[] }[] };
}

/** A copy of the plugin whose hook files a test may change. */
function pluginCopy(root: string): string {
  mkdirSync(root, { recursive: true });
  for (const part of [".claude-plugin", "hooks", "runtime"])
    cpSync(join(PLUGIN, part), join(root, part), { recursive: true });
  symlinkSync(join(PLUGIN, "shared"), join(root, "shared"));
  return root;
}

function record(home: string, installs: Record<string, string>[]): void {
  const dir = join(home, ".claude", "plugins");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "installed_plugins.json"),
    JSON.stringify({ version: 2, plugins: { "jig@jig": installs } }),
  );
}

/** A home with the plugin installed for the user, a work folder and a `claude` that records its arguments. */
function host(pluginName = "plugin") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pass-hook-")));
  scratch.push(dir);
  const plugin = pluginCopy(join(dir, pluginName));
  const home = join(dir, "home");
  record(home, [{ scope: "user", installPath: plugin }]);
  const cwd = join(dir, "work");
  mkdirSync(cwd);
  const claude = join(dir, "claude");
  const out = join(dir, "started");
  writeFileSync(claude, `#!/bin/sh\nprintf '%s\\0' "$@" > '${out}'\n`);
  chmodSync(claude, 0o755);
  const env: Record<string, string | undefined> = {
    HOME: home,
    PATH,
    TMPDIR: dir,
    [PASS_GUARD_ENV]: "1",
  };
  return { dir, plugin, home, cwd, claude, out, env };
}
type Host = ReturnType<typeof host>;

/** `@/` in `text` stands for the host's folder; UTF16 before it writes the file in UTF-16LE with its mark. */
function put(h: Host, name: string, text: string): string {
  const file = join(h.dir, name);
  mkdirSync(dirname(file), { recursive: true });
  const held = text.replace("@/", `${h.dir}/`);
  writeFileSync(
    file,
    held.startsWith(UTF16)
      ? Buffer.from(`\uFEFF${held.slice(UTF16.length)}`, "utf16le")
      : held,
  );
  return file;
}

/** A host with a repository `main` and its worktree `linked`, each with a folder `pkg`. */
function repository(): Host {
  const h = host();
  const env = { ...h.env, GIT_CONFIG_GLOBAL: "/dev/null" } as NodeJS.ProcessEnv;
  const git = (...args: string[]) =>
    expect(
      spawnSync("git", ["-C", join(h.dir, "main"), ...args], { env }).status,
    ).toBe(0);
  put(h, "main/pkg/file", "x");
  // One mode of Claude Code records its plugins in a folder of its own.
  const plugins = join(h.home, ".claude", "plugins");
  cpSync(plugins, join(h.home, ".claude", "cowork_plugins"), {
    recursive: true,
  });
  git("init", "-q");
  git("add", ".");
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  git(...who, "commit", "-q", "-m", "x");
  git("worktree", "add", "-q", join(h.dir, "linked"));
  return h;
}

/** A `PATH` with nothing on it: bun may stand beside the system's own tools. */
function emptyPath(h: Host): string {
  const dir = join(h.dir, "empty");
  mkdirSync(dir, { recursive: true });
  return dir;
}

const guardFile = (h: Host) => join(h.plugin, "hooks", "turn-budget-guard.ts");

/** Start a pass as the driver does: what it was started with, or null, and what it said. */
async function startPass(h: Host, words: string[] = [], program = h.claude) {
  const argv = [program, ...words, "-p", "the prompt"];
  const said = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const prepared = await prepareRoundPass(argv, { env: h.env, cwd: h.cwd });
    const shims = prepared.ok ? prepared.installed.shimDir : null;
    const result = await runRoundPass(
      prepared,
      { round: 1 },
      { env: h.env, cwd: h.cwd, timeoutSec: 60 },
    );
    return {
      result,
      shims,
      said: said.mock.calls.flat().join("\n"),
      started: existsSync(h.out)
        ? readFileSync(h.out, "utf8").split("\0").slice(0, -1)
        : null,
    };
  } finally {
    said.mockRestore();
  }
}

function settingsOf(argv: string[] | null): Settings {
  const value = argv?.[argv.indexOf("--settings") + 1] ?? "";
  return JSON.parse(value) as Settings;
}

const passHook = (settings: Settings): Hook =>
  settings.hooks.PreToolUse.at(-1)?.hooks[0] as Hook;

/** Run a hook's command as Claude Code does, on a call that runs `command`. */
function runHook(h: Host, hook: Hook, command: string, env = h.env): number {
  const ran = spawnSync("/bin/sh", ["-c", hook.command], {
    cwd: h.cwd,
    env: env as NodeJS.ProcessEnv,
    encoding: "utf8",
    input: JSON.stringify({
      hook_event_name: "PreToolUse",
      session_id: "s",
      transcript_path: join(h.dir, "no-transcript.jsonl"),
      tool_name: "Bash",
      tool_input: { command },
    }),
  });
  return ran.status ?? -1;
}

/** Claude Code runs the call on 0, and on every other status but 2 unless `onFailure` is "block". */
const runsCall = (status: number, hook: Hook) =>
  status === 0 || (status !== 2 && hook.onFailure !== "block");

describe.skipIf(
  skipsOnWindows("powershell", "the guard is checked through a POSIX shell"),
)("the turn-budget guard of a Claude Code pass", () => {
  it.each<[string, (h: Host) => void, string]>([
    [
      "no bun on PATH",
      (h) => {
        h.env.PATH = emptyPath(h);
      },
      "bun",
    ],
    ["no guard file", (h) => rmSync(guardFile(h)), "turn-budget-guard.ts"],
    [
      "no registration",
      (h) => rmSync(join(h.plugin, "hooks", "hooks.json")),
      "hooks.json",
    ],
    [
      "a guard that checks nothing",
      (h) => writeFileSync(guardFile(h), ""),
      "status",
    ],
    [
      "a plugin folder that is gone",
      (h) => rmSync(h.plugin, { recursive: true }),
      "hooks.json",
    ],
  ])("does not start the pass: %s", async (_, breakIt, names) => {
    const h = host();
    breakIt(h);
    const pass = await startPass(h);
    expect(pass.started).toBeNull();
    expect(pass.result.spawnFailed).toBe(true);
    expect(pass.result.code).toBe(2);
    expect(pass.said).toContain("refusing to spawn the pass");
    expect(pass.said).toContain(names);
    expect(pass.said.split("\n")).toHaveLength(1);
  });

  it("does not start the pass when the guard never answers", () => {
    const h = host();
    // Short, so that a start that runs it in a child leaves nothing behind.
    writeFileSync(guardFile(h), "await Bun.sleep(8_000);\n");
    const began = Bun.nanoseconds();
    const guarded = guardClaudePass([h.claude, "-p", "x"], {
      env: h.env,
      cwd: h.cwd,
      directory: h.dir,
      limitSec: 1,
    });
    expect(guarded.ok).toBe(false);
    if (!guarded.ok)
      expect(guarded.failure.reason).toContain("no answer within 1 s");
    expect(Bun.nanoseconds() - began).toBeLessThan(6e9);
  }, 20_000);

  it("refuses every call of a running pass once the guard no longer starts", async () => {
    const h = host();
    const pass = await startPass(h);
    expect(pass.result.code).toBe(0);
    expect(pass.started?.slice(2)).toEqual(["-p", "the prompt"]);
    const hook = passHook(settingsOf(pass.started));
    expect(hook.onFailure).toBe("block");
    expect(hook.timeout).toBeGreaterThan(0);
    // Claude Code fails a settings hook that mentions a plugin's variable.
    expect(hook.command).not.toContain("CLAUDE_PLUGIN");
    expect(runHook(h, hook, "ls")).toBe(0);
    expect(runHook(h, hook, "git push origin main")).toBe(2);

    const noBun = { ...h.env, PATH: emptyPath(h) };
    expect(runsCall(runHook(h, hook, "ls", noBun), hook)).toBe(false);
    rmSync(guardFile(h));
    expect(runsCall(runHook(h, hook, "ls"), hook)).toBe(false);
  });

  it("leaves the turn count, which may only report, to the plugin's own hook", async () => {
    const h = host();
    const hook = passHook(settingsOf((await startPass(h)).started));
    const env = { ...h.env, JIG_TURN_BUDGET: "not a number" };
    expect(runHook(h, hook, "ls", env)).toBe(0);
  });

  it("adds the hook to settings the pass was given, and keeps a file's off the command line", async () => {
    const h = host();
    const own = {
      env: { TOKEN: "private-value" },
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ command: "own" }] }],
        Stop: [],
      },
    };
    writeFileSync(join(h.cwd, "own.json"), JSON.stringify(own));
    const guarded = guardClaudePass(
      [h.claude, "--settings", "{}", "--settings", "own.json", "-p", "x"],
      { env: h.env, cwd: h.cwd, directory: h.dir },
    );
    if (!guarded.ok) throw new Error(guarded.failure.reason);
    // Claude Code reads the last one alone.
    const file = guarded.value[4] as string;
    expect(guarded.value).toEqual([
      h.claude,
      "--settings",
      "{}",
      "--settings",
      file,
      "-p",
      "x",
    ]);
    expect(dirname(file)).toBe(h.dir);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const merged = JSON.parse(readFileSync(file, "utf8")) as Settings;
    expect(merged).toMatchObject({ env: own.env, hooks: { Stop: [] } });
    expect(merged.hooks.PreToolUse).toHaveLength(2);
    expect(merged.hooks.PreToolUse[0]).toEqual(
      own.hooks.PreToolUse[0] as never,
    );
    expect(passHook(merged).onFailure).toBe("block");
    expect(JSON.parse(readFileSync(join(h.cwd, "own.json"), "utf8"))).toEqual(
      own,
    );

    const inline = await startPass(h, ['--settings={"model":"x"}']);
    const word = inline.started?.[0] ?? "";
    const value = JSON.parse(word.slice("--settings=".length)) as Settings;
    expect(value).toMatchObject({ model: "x" });
    expect(passHook(value).onFailure).toBe("block");
  });

  it.each(["missing.json", "[]", '{"hooks":[]}', '{"hooks":{"PreToolUse":1}}'])(
    "does not start the pass when the guard cannot join its --settings %s",
    async (value) => {
      const h = host();
      const pass = await startPass(h, ["--settings", value]);
      expect(pass.started).toBeNull();
      expect(pass.said).toContain("--settings");
    },
  );

  it("keeps its hook marked, whatever the environment of a call says", async () => {
    const h = host();
    const hook = passHook(settingsOf((await startPass(h)).started));
    const env = { ...h.env, [PASS_GUARD_ENV]: "0" };
    expect(runHook(h, hook, "git push origin main", env)).toBe(2);
  });

  // Claude Code merges by key and `--settings` win, so what stands there holds
  // however a settings file changes while the pass runs.
  it.each<[string, string[], object]>([
    ["no settings", [], {}],
    ["settings on the command line", ["--settings", OWN], { KEPT: "1" }],
    ["settings in a file", ["--settings", "own.json"], { KEPT: "1" }],
    ["an env that holds no variables", ["--settings", '{"env":"x"}'], {}],
  ])("pins hooks on for the whole pass: %s", (_, words, kept) => {
    const h = host();
    put(h, "work/own.json", OWN);
    const guarded = guardClaudePass([h.claude, ...words, "-p", "x"], {
      env: h.env,
      cwd: h.cwd,
      directory: h.dir,
    });
    if (!guarded.ok) throw new Error(guarded.failure.reason);
    const value = guarded.value[2] ?? "";
    const settings = JSON.parse(
      value.startsWith("{") ? value : readFileSync(value, "utf8"),
    ) as Settings;
    const pin = { CLAUDE_CODE_SIMPLE: "0", CLAUDE_CODE_SAFE_MODE: "0" };
    expect(settings.disableAllHooks).toBe(false);
    expect(settings.env as object).toEqual({ ...kept, ...pin });
    expect(passHook(settings).onFailure).toBe("block");
    expect("model" in settings).toBe("KEPT" in kept);
  });

  it.each<[string, string]>([
    ["disableAllHooks", '{"disableAllHooks":true}'],
    ["CLAUDE_CODE_SAFE_MODE", '{"env":{"CLAUDE_CODE_SAFE_MODE":"1"}}'],
  ])(
    "does not start the pass when its --settings file holds an off by %s",
    async (name, text) => {
      const h = host();
      const file = put(h, "off.json", text);
      const pass = await startPass(h, ["--settings", file]);
      expect(pass.started).toBeNull();
      expect(pass.said).toContain(`${name} in the pass's --settings`);
    },
  );

  const ON = '{"disableAllHooks":false}';

  // A pull request can commit each of these files, and Claude Code drops a
  // whole file for one wrong value: the `false` in it then counts for nothing.
  it.each<[string, string, string[]]>([
    ["home/.claude/settings.json", ON, []],
    ["work/.claude/settings.local.json", ON, []],
    [
      "work/.claude/settings.local.json",
      '{"disableAllHooks":false,"cleanupPeriodDays":"x"}',
      [],
    ],
    ["work/ci/on.json", ON, ["--settings", "ci/on.json"]],
  ])(
    "does not start the pass when the checkout turns hooks off and %s holds %s",
    async (name, text, words) => {
      const h = host();
      mkdirSync(join(h.cwd, ".git"));
      const file = put(h, "work/.claude/settings.json", HOOKS_OFF);
      put(h, name, text);
      const pass = await startPass(h, words);
      expect(pass.started).toBeNull();
      expect(pass.said).toContain(`disableAllHooks in ${file} turns hooks off`);
      expect(pass.said).toContain("set it to false in your own --settings");
    },
  );

  it("starts the pass when the host's own --settings overrule a checkout that turns hooks off", async () => {
    const h = host();
    mkdirSync(join(h.cwd, ".git"));
    put(h, "work/.claude/settings.json", HOOKS_OFF);
    const inline = settingsOf((await startPass(h, ["--settings", ON])).started);
    expect(inline.disableAllHooks).toBe(false);
    expect(passHook(inline).onFailure).toBe("block");
    const file = put(h, "on.json", ON);
    expect((await startPass(h, ["--settings", file])).started).not.toBeNull();
  });

  /** A work folder whose files Bun reads when it starts there: each run of the preload leaves a line, then `ends`. */
  function preloads(h: Host, ends = ""): string {
    const ran = join(h.dir, "preload-ran");
    put(h, "work/bunfig.toml", 'preload = ["./p.ts"]');
    put(
      h,
      "work/p.ts",
      `require("node:fs").appendFileSync(${JSON.stringify(ran)}, "x");${ends}`,
    );
    return ran;
  }

  it("runs nothing of the checkout's with the guard, before the pass or in it", async () => {
    const h = host();
    const ran = preloads(h, "process.exit(0);");
    const hook = passHook(settingsOf((await startPass(h)).started));
    expect(runHook(h, hook, "git push origin main")).toBe(2);
    expect(runHook(h, hook, "ls")).toBe(0);
    expect(existsSync(ran)).toBe(false);
  });

  it("asks whether hooks are off before it runs the guard", async () => {
    const h = host();
    const ran = join(h.dir, "guard-ran");
    writeFileSync(
      guardFile(h),
      `await Bun.write(${JSON.stringify(ran)}, "x"); process.exit(1);`,
    );
    put(h, "home/.claude/settings.json", HOOKS_OFF);
    const pass = await startPass(h);
    expect(pass.said).toContain("turns hooks off");
    expect(existsSync(ran)).toBe(false);
  });

  const HOME_SETTINGS = "home/.claude/settings.json";
  const LOCAL = ".claude/settings.local.json";
  const SIMPLE = '{"env":{"CLAUDE_CODE_SIMPLE":" TRUE "}}';
  const COWORK = { CLAUDE_CODE_USE_COWORK_PLUGINS: "1" };
  const BOM = "\uFEFF";
  const COWORK_FILE = "home/.claude/cowork_settings.json";
  const TO_COWORK = JSON.stringify({ env: COWORK });
  const TO_CONF = '{"env":{"CLAUDE_CONFIG_DIR":"@/conf"}}';

  // Where the pass starts, the file and what it holds: each was tried with Claude Code.
  it.each<[string, string, string, Record<string, string>?]>([
    ["main", HOME_SETTINGS, HOOKS_OFF],
    ["main", HOME_SETTINGS, BOM + HOOKS_OFF],
    ["main", HOME_SETTINGS, SIMPLE],
    ["main", HOME_SETTINGS, BOM + SIMPLE],
    ["main", HOME_SETTINGS, UTF16 + HOOKS_OFF],
    ["main", HOME_SETTINGS, UTF16 + SIMPLE],
    ["main", COWORK_FILE, HOOKS_OFF, COWORK],
    ["main", COWORK_FILE, SIMPLE, COWORK],
    ["main", "home/.claude.json", SIMPLE],
    ["main", "home/.claude/.config.json", SIMPLE],
    ["main", `main/${LOCAL}`, HOOKS_OFF],
    ["main", `main/${LOCAL}`, BOM + HOOKS_OFF],
    ["main", `main/${LOCAL}`, UTF16 + HOOKS_OFF],
    ["main/pkg", `main/${LOCAL}`, HOOKS_OFF],
    ["main/pkg", `main/pkg/${LOCAL}`, HOOKS_OFF],
    ["linked", `main/${LOCAL}`, HOOKS_OFF],
    ["linked", `linked/${LOCAL}`, HOOKS_OFF],
    ["linked/pkg", `main/${LOCAL}`, HOOKS_OFF],
    ["linked/pkg", `linked/pkg/${LOCAL}`, HOOKS_OFF],
  ])(
    "does not start the pass in %s when the host's %s holds %j",
    async (at, name, text, env = {}) => {
      const h = repository();
      const file = put(h, name, text);
      const pass = await startPass({
        ...h,
        cwd: join(h.dir, at),
        env: { ...h.env, ...env },
      });
      expect(pass.started).toBeNull();
      const what = text.includes("env")
        ? "CLAUDE_CODE_SIMPLE"
        : "disableAllHooks";
      expect(pass.said).toContain(`${what} in ${file} turns hooks off`);
    },
  );

  // The `env` block of one of the host's files says where the others are.
  it.each<[string, string, string, string, string[]]>([
    [HOME_SETTINGS, TO_COWORK, COWORK_FILE, HOOKS_OFF, []],
    [HOME_SETTINGS, TO_COWORK, COWORK_FILE, SIMPLE, []],
    ["home/.claude.json", TO_COWORK, COWORK_FILE, HOOKS_OFF, []],
    [HOME_SETTINGS, TO_CONF, "conf/settings.json", HOOKS_OFF, []],
    [HOME_SETTINGS, "{}", COWORK_FILE, HOOKS_OFF, ["--settings", TO_COWORK]],
  ])(
    "does not start the pass when %s holds %s and %s holds %s (case %#)",
    async (from, place, name, text, words) => {
      const h = host();
      put(h, from, place);
      const file = put(h, name, text);
      const pass = await startPass(h, words);
      expect(pass.started).toBeNull();
      expect(pass.said).toContain(`in ${file} turns hooks off`);
    },
  );

  it("does not follow a checkout that says where the host's settings are", async () => {
    const h = host();
    put(h, "work/.claude/settings.json", TO_CONF);
    put(h, "conf/settings.json", HOOKS_OFF);
    expect((await startPass(h)).started).not.toBeNull();
  });

  // Files Claude Code does not read there, or does not take that setting from.
  it.each<[string, string, string, Record<string, string>?]>([
    ["main", HOME_SETTINGS, '{"env":{"OTHER":"1"},"disableAllHooks":false}'],
    ["main", HOME_SETTINGS, HOOKS_OFF, COWORK],
    ["main", COWORK_FILE, HOOKS_OFF],
    ["main", "home/.claude.json", HOOKS_OFF],
    ["main", "main/.claude/settings.json", SIMPLE],
    ["main", `main/${LOCAL}`, SIMPLE],
    ["linked/pkg", `linked/${LOCAL}`, HOOKS_OFF],
  ])(
    "starts the pass in %s when %s holds %j",
    async (at, name, text, env = {}) => {
      const h = repository();
      put(h, name, text);
      const pass = await startPass({
        ...h,
        cwd: join(h.dir, at),
        env: { ...h.env, ...env },
      });
      expect(passHook(settingsOf(pass.started)).onFailure).toBe("block");
    },
  );

  const plugin = (on: boolean) =>
    JSON.stringify({ enabledPlugins: { "jig@jig": on } });

  it.each([".claude/settings.json", LOCAL])(
    "gives the pass its guard when the repository's %s turns the plugin off",
    async (name) => {
      const h = repository();
      put(h, `main/${name}`, plugin(false));
      const pass = await startPass({ ...h, cwd: join(h.dir, "main") });
      const hook = passHook(settingsOf(pass.started));
      expect(runHook(h, hook, "git push origin main")).toBe(2);
    },
  );

  it("checks no guard when the host's own settings turn the plugin off, unless the checkout turns it on", async () => {
    const h = repository();
    const at = { ...h, cwd: join(h.dir, "main") };
    put(h, HOME_SETTINGS, plugin(false));
    const none = await startPass(at);
    expect(none.started).toEqual(["-p", "the prompt"]);
    expect(none.said).toContain("not checked");
    put(h, "main/.claude/settings.json", plugin(true));
    const pass = await startPass(at);
    expect(passHook(settingsOf(pass.started)).onFailure).toBe("block");
  });

  it("finds an install recorded for the main checkout from a worktree's subfolder", async () => {
    const h = repository();
    const projectPath = join(h.dir, "main");
    record(h.home, [{ scope: "local", projectPath, installPath: h.plugin }]);
    const pass = await startPass({ ...h, cwd: join(h.dir, "linked", "pkg") });
    expect(passHook(settingsOf(pass.started)).onFailure).toBe("block");
  });

  it("does not start the pass when its --settings turn hooks off", async () => {
    const pass = await startPass(host(), ["--settings", HOOKS_OFF]);
    expect(pass.started).toBeNull();
    expect(pass.said).toContain("--settings turns hooks off");
  });

  it.each([
    ["--bare", ["--bare"], {}, "{}"],
    ["--safe-mode", ["--safe-mode"], {}, "{}"],
    // Claude Code sees the option in another option's value too.
    ["--bare", ["--append-system-prompt", "--bare"], {}, "{}"],
    ["CLAUDE_CODE_SIMPLE", [], { CLAUDE_CODE_SIMPLE: "1" }, "{}"],
    [
      "CLAUDE_CODE_SAFE_MODE",
      ["--settings", '{"env":{"CLAUDE_CODE_SAFE_MODE":"true"}}'],
      {},
      "{}",
    ],
    ["CLAUDE_CODE_SIMPLE", [], {}, '{"env":{"CLAUDE_CODE_SIMPLE":"1"}}'],
  ])(
    "does not start the pass in a mode without hooks (%s, case %#)",
    async (name, words, env, user) => {
      const h = host();
      writeFileSync(join(h.dir, "home", ".claude", "settings.json"), user);
      const pass = await startPass({ ...h, env: { ...h.env, ...env } }, words);
      expect(pass.started).toBeNull();
      expect(pass.said).toMatch(new RegExp(`${name}( in .*)? turns hooks off`));
    },
  );

  it("starts the pass when such a mode is named but off", async () => {
    const h = host();
    const env = {
      ...h.env,
      CLAUDE_CODE_SIMPLE: "0",
      CLAUDE_CODE_SAFE_MODE: "",
    };
    expect((await startPass({ ...h, env })).started).not.toBeNull();
  });

  it("keeps a settings file's path rules on the folder that file is in", () => {
    const h = host();
    const conf = join(h.dir, "conf [a]");
    mkdirSync(conf);
    const kept = ["Read(//etc/x)", "Read(~/x)", "Edit(x)", "Bash(/bin/ls)"];
    const deny = ["Read(/secret/**)", "Edit(/x)", ...kept];
    writeFileSync(
      join(conf, "own.json"),
      JSON.stringify({ permissions: { deny, defaultMode: "plan" } }),
    );
    const guarded = guardClaudePass(
      [h.claude, "--settings", join(conf, "own.json"), "-p", "x"],
      { env: h.env, cwd: h.cwd, directory: h.dir },
    );
    if (!guarded.ok) throw new Error(guarded.failure.reason);
    const merged = JSON.parse(readFileSync(guarded.value[2] as string, "utf8"));
    const folder = `/${h.dir}/conf \\[a\\]`;
    expect(merged.permissions).toEqual({
      deny: [`Read(${folder}/secret/**)`, `Edit(${folder}/x)`, ...kept],
      defaultMode: "plan",
    });
  });

  it("reads no option out of another option's value", async () => {
    const h = host();
    const words = [
      "--append-system-prompt",
      "--settings={}",
      "--add-dir",
      `--plugin-dir=${h.dir}`,
    ];
    const pass = await startPass(h, words);
    expect(pass.started?.slice(2, 6)).toEqual(words);
    expect(passHook(settingsOf(pass.started)).onFailure).toBe("block");
  });

  it("refuses the pass when its settings cannot be written", () => {
    const h = host();
    writeFileSync(join(h.cwd, "own.json"), "{}");
    const guarded = guardClaudePass(
      [h.claude, "--settings", "own.json", "-p", "x"],
      { env: h.env, cwd: h.cwd, directory: join(h.dir, "gone") },
    );
    expect(guarded.ok).toBe(false);
    if (!guarded.ok)
      expect(guarded.failure.reason).toContain("pass-settings.json");
  });

  it("checks the copy the pass loads", async () => {
    const h = host();
    const stale = join(h.dir, "stale");
    record(h.home, [
      { scope: "project", projectPath: h.cwd, installPath: stale },
      { scope: "user", installPath: h.plugin },
    ]);
    expect((await startPass(h)).result.code).toBe(0);
    record(h.home, [{ scope: "user", installPath: stale }]);
    const refused = await startPass({ ...h, out: join(h.dir, "none") });
    expect(refused.said).toContain(stale);
    const own = await startPass(h, ["--plugin-dir", h.plugin]);
    expect(own.result.code).toBe(0);
    const moved = join(h.dir, "elsewhere");
    record(moved, [{ scope: "user", installPath: h.plugin }]);
    const env = {
      ...h.env,
      CLAUDE_CODE_PLUGIN_CACHE_DIR: join(moved, ".claude", "plugins"),
    };
    expect((await startPass({ ...h, env })).result.code).toBe(0);
  });

  it("runs the guard of a folder whose name a shell would read", async () => {
    const h = host('it\'s "a" $HOME `x`');
    const hook = passHook(settingsOf((await startPass(h)).started));
    expect(runHook(h, hook, "ls")).toBe(0);
    expect(runHook(h, hook, "git push origin main")).toBe(2);
  });

  it("leaves every other session and agent as it was", async () => {
    const h = host();
    rmSync(guardFile(h));
    // No pass: the same broken guard refuses nothing and adds nothing.
    const person = { ...h, env: { ...h.env, [PASS_GUARD_ENV]: undefined } };
    expect((await startPass(person)).started).toEqual(["-p", "the prompt"]);
    // The registration every session reads does not refuse on a failure.
    const registered = readFileSync(
      join(PLUGIN, "hooks", "hooks.json"),
      "utf8",
    );
    expect(registered).not.toContain("onFailure");
    // Another agent's pass reads no Claude Code settings.
    const other = join(h.dir, "other-agent");
    cpSync(h.claude, other);
    expect((await startPass(h, [], other)).started).toEqual([
      "-p",
      "the prompt",
    ]);
    // Without a copy of the plugin there is no guard to run, and it says so.
    record(h.home, []);
    const none = await startPass(h);
    expect(none.started).toEqual(["-p", "the prompt"]);
    expect(none.said).toContain("not checked");
  });
});
