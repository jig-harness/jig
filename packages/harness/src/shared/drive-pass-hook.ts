/**
 * Makes sure the turn-budget guard of a Claude Code drive pass runs.
 *
 * The plugin registers the guard as a hook before every tool call. When the
 * hook's command does not start (no `bun` on `PATH`, no guard file) or runs
 * into its time limit, Claude Code runs the call: the guard is not there to
 * refuse it. The registration in the plugin serves every session, a person's
 * own included, so it cannot refuse for the pass's sake. Two things here are
 * the pass's alone:
 *
 * - Before the pass starts, its driver runs the registered command once, with
 *   the pass's environment, on a call the guard has to refuse. Nothing runs
 *   that call. Any end but the guard's own refusal means the pass does not start.
 *   It asks first whether hooks are off, and the guard starts in the plugin's
 *   folder, so the check runs nothing of the checkout's.
 * - The pass gets the same command once more as a hook of its own, in the
 *   `--settings` of its command line, with `onFailure: "block"`: Claude Code
 *   then refuses each call whose hook does not start, fails or times out
 *   (https://code.claude.com/docs/en/hooks#block-the-action-when-a-hook-fails,
 *   Claude Code 2.1.295 or later; an older one ignores the field). This copy
 *   does not count turns, because a count it cannot make would refuse the
 *   call too; the plugin's own hook counts and reports. The same settings pin
 *   hooks on (see `withHook`).
 *
 * Native Windows is left as it was: which shell runs a hook differs there.
 */
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { VALUE_OPTIONS } from "../../../../plugin/shared/drive/overlay.ts";
import { PASS_GUARD_ENV } from "../../../../plugin/shared/drive-pass-guard.ts";
import { swallow } from "../../../../plugin/shared/errors.ts";
import { isRecord } from "../../../../plugin/shared/guards.ts";
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../../../plugin/shared/outcome.ts";
import { shellQuote } from "../../../../plugin/shared/cli.ts";
import {
  envOn,
  loadedPluginRoot,
  PLUGIN_NAME,
  readRecord,
  type SettingsLayer,
  settingsLayers,
  skillSearch,
} from "./skill-resolve.ts";

/** Seconds a hook run may take: the limit the plugin's own registration sets. */
const HOOK_LIMIT_SEC = 15;

/** A call every guard refuses inside a pass, and what its refusal says. */
const REFUSED_CALL = "git push origin main";
const REFUSAL = "refusing direct git push";

type Env = Record<string, string | undefined>;

/** What the pass runs with, and a private directory that ends with it. */
interface PassPlace {
  env: Env;
  cwd: string;
  directory: string;
  /** Seconds the run before the pass may take. */
  limitSec?: number;
}

function parsed(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch (error) {
    swallow(error, "not JSON; the caller says what that means");
    return null;
  }
}

/**
 * The values option `name` has in `argv`, each with the index of its word. The
 * word after another option that needs a value is that option's, whatever it says.
 */
function optionValues(argv: readonly string[], name: string) {
  const found: { at: number; value: string; joined: boolean }[] = [];
  for (let i = 1; i < argv.length && argv[i] !== "--"; i++) {
    const word = argv[i] as string;
    const next = argv[i + 1];
    if (word === name && next !== undefined)
      found.push({ at: ++i, value: next, joined: false });
    else if (word.startsWith(`${name}=`))
      found.push({ at: i, value: word.slice(name.length + 1), joined: true });
    else if (VALUE_OPTIONS.has(word)) i++;
  }
  return found;
}

/** The plugin copy the pass loads: its own `--plugin-dir`, else the install Claude Code records. */
function pluginRoot(
  argv: readonly string[],
  { env, cwd }: PassPlace,
): string | null {
  const own = optionValues(argv, "--plugin-dir")
    .map(({ value }) => resolve(cwd, value))
    .find(
      (dir) =>
        readRecord(join(dir, ".claude-plugin", "plugin.json"))?.name ===
        PLUGIN_NAME,
    );
  return own ?? loadedPluginRoot(skillSearch(cwd, env), PLUGIN_NAME);
}

/**
 * The shell command that runs the guard `root` registers, its turn count off.
 * It names the folder by a variable of its own: Claude Code fails a hook from
 * settings that mentions the one plugins use. It starts there too: Bun reads
 * `bunfig.toml` and `.env` from the folder it starts in, and the checkout's
 * could run its own code in place of the guard. The guard reads no path from
 * its working directory.
 */
function guardCommand(root: string): Outcome<string, "guard"> {
  const file = join(root, "hooks", "hooks.json");
  const hooks = readRecord(file)?.hooks;
  const groups = isRecord(hooks) ? hooks.PreToolUse : undefined;
  const command = (Array.isArray(groups) ? groups : [])
    .flatMap((group): unknown[] =>
      isRecord(group) && Array.isArray(group.hooks) ? group.hooks : [],
    )
    .map((hook) => (isRecord(hook) ? hook.command : undefined))
    .find(
      (text): text is string =>
        typeof text === "string" && text.includes("turn-budget-guard.ts"),
    );
  return command === undefined
    ? failed("guard", `${file} is missing or does not register the guard`)
    : ok(
        `plugin=${shellQuote(root)}; cd "$plugin" || exit 2; export JIG_TURN_BUDGET=0 ${PASS_GUARD_ENV}=1; exec ${command.replaceAll(/\$\{CLAUDE_PLUGIN_ROOT\}/g, "$plugin")}`,
      );
}

/** Run the guard once on the call it has to refuse. */
function answers(command: string, place: PassPlace): Outcome<void, "guard"> {
  const limitSec = place.limitSec ?? HOOK_LIMIT_SEC;
  const ran = spawnSync("/bin/sh", ["-c", command], {
    cwd: place.cwd,
    env: place.env as NodeJS.ProcessEnv,
    input: JSON.stringify({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: REFUSED_CALL },
    }),
    encoding: "utf8",
    timeout: limitSec * 1000,
    killSignal: "SIGKILL",
  });
  const said = ran.stderr ?? "";
  if (ran.status === 2 && said.includes(REFUSAL)) return ok(undefined);
  const last = said.trim().split("\n").at(-1) || "it said nothing";
  return failed(
    "guard",
    ran.status === null
      ? `it gave no answer within ${limitSec} s, or was ended (${ran.signal ?? ran.error?.message ?? "no status"})`
      : `it ended with status ${ran.status}: ${last}`,
  );
}

/**
 * A settings file's permission rules as the merged file needs them. Claude Code
 * reads `Read(/x)` from the folder of the file that holds it, and the merged
 * file lies elsewhere, so such a path is written out from the root (`//`).
 */
function rulesFrom(
  settings: Record<string, unknown>,
  file: string,
): Record<string, unknown> {
  const { permissions } = settings;
  if (!isRecord(permissions)) return settings;
  const folder = join(dirname(file), "/").replaceAll(/[*?[\]\\]/g, "\\$&");
  const rooted = (rule: unknown): unknown =>
    typeof rule === "string"
      ? rule.replace(
          /^(Read|Edit)\(\/(?!\/)/,
          (_, tool) => `${tool}(/${folder}`,
        )
      : rule;
  const rules = Object.entries(permissions).map(([key, value]) => [
    key,
    Array.isArray(value) ? value.map(rooted) : value,
  ]);
  return { ...settings, permissions: Object.fromEntries(rules) };
}

/**
 * The modes of Claude Code that run no hooks, by option and by environment
 * variable. It looks for these options among all words of its command line,
 * another option's value included.
 */
const HOOKLESS_OPTIONS = ["--bare", "--safe-mode"];
const HOOKLESS_ENV = ["CLAUDE_CODE_SIMPLE", "CLAUDE_CODE_SAFE_MODE"];

/**
 * `settings` with the pass's own hook after the others and hooks pinned on, or
 * null when they hold no list to add it to. Claude Code loads its settings
 * files again while a pass runs, and an off in one of them would end the guard
 * in the middle; `--settings` win over the user's, the shared and the local
 * file, whenever and in whatever folder they are loaded. The cost: an off in a
 * place `hooksOff` does not know counts for nothing in a pass, and the
 * checkout's hooks run there. An off in a place it knows stops the start.
 */
function withHook(
  settings: Record<string, unknown>,
  command: string,
): Record<string, unknown> | null {
  const hooks = settings.hooks ?? {};
  const before = isRecord(hooks) ? (hooks.PreToolUse ?? []) : null;
  if (!isRecord(hooks) || !Array.isArray(before)) return null;
  const hook = {
    type: "command",
    command,
    timeout: HOOK_LIMIT_SEC,
    onFailure: "block",
  };
  return {
    ...settings,
    disableAllHooks: false,
    env: {
      ...(isRecord(settings.env) ? settings.env : {}),
      ...Object.fromEntries(HOOKLESS_ENV.map((name) => [name, "0"])),
    },
    hooks: { ...hooks, PreToolUse: [...before, { hooks: [hook] }] },
  };
}

/** The variable in `env` that starts Claude Code in a mode without hooks. */
const hooklessEnv = (env: unknown): string | undefined =>
  isRecord(env) ? HOOKLESS_ENV.find((name) => envOn(env[name])) : undefined;

const TURNS_OFF =
  "turns hooks off, the turn-budget guard with them; a pass does not run without it";

/** The variables that say where Claude Code's own settings files are. */
const PLACE_ENV = ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_USE_COWORK_PLUGINS"];

/** `env` with the places the host's `layers` name in their `env` blocks, which Claude Code applies before it reads the files there. */
function placedEnv(env: Env, layers: readonly SettingsLayer[]): Env {
  const placed = { ...env };
  for (const { from, settings } of layers) {
    const block = from === "host" ? settings?.env : undefined;
    if (!isRecord(block)) continue;
    for (const name of PLACE_ENV)
      if (block[name] !== undefined) placed[name] = String(block[name]);
  }
  return placed;
}

const isInline = (value: string): boolean => value.trimStart().startsWith("{");

/** The root of the checkout `path` is in, or undefined outside one. */
function checkoutOf(path: string): string | undefined {
  for (let at = path; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return at;
    if (dirname(at) === at) return undefined;
  }
}

/**
 * Whether a `--settings` value is the host's own word: written on the command
 * line, or in a file outside the checkout the pass starts in. A pull request
 * can write any file inside it.
 */
function hostsOwn(value: string, cwd: string): boolean {
  if (isInline(value)) return true;
  const file = resolve(cwd, value);
  if (!existsSync(file)) return false;
  const start = realpathSync(cwd);
  const checkout = checkoutOf(start) ?? start;
  return [realpathSync(dirname(file)), dirname(realpathSync(file))].every(
    (folder) => folder !== checkout && checkoutOf(folder) !== checkout,
  );
}

/**
 * What turns hooks off, the guard with them, and what the host can do about
 * it. Such a pass does not start: the pin of `withHook` is for what changes
 * later, not for overruling the host. An off in the repository's shared file
 * counts unless the host's own `--settings` say false (`keptOn`); a file inside
 * the checkout cannot say it, since the pull request may have written it.
 * Claude Code takes the variables of a mode from no file inside the repository.
 */
function hooksOff(
  argv: readonly string[],
  settings: Record<string, unknown> | null,
  keptOn: boolean,
  { cwd, env }: PassPlace,
): string | undefined {
  const option = HOOKLESS_OPTIONS.find((word) => argv.includes(word));
  if (option !== undefined) return `${option} ${TURNS_OFF}`;
  const known: SettingsLayer[] = [
    ...settingsLayers(skillSearch(cwd, env)),
    { file: "the pass's --settings", from: "host", settings },
  ];
  const layers = [
    ...known,
    ...settingsLayers(skillSearch(cwd, placedEnv(env, known))),
  ];
  for (const { file, from, settings: held } of [
    { file: "the pass's environment", from: "host", settings: { env } },
    ...layers,
  ]) {
    const mode = from === "host" ? hooklessEnv(held?.env) : undefined;
    if (mode !== undefined) return `${mode} in ${file} ${TURNS_OFF}`;
  }
  const off = layers.find(
    ({ from, settings: held }) =>
      held?.disableAllHooks === true && !(from === "checkout" && keptOn),
  );
  if (off === undefined) return undefined;
  const wayOut =
    off.from === "checkout"
      ? "; to drive this checkout, set it to false in your own --settings, not in a file inside the checkout"
      : "";
  return `disableAllHooks in ${off.file} ${TURNS_OFF}${wayOut}`;
}

/** The settings a `--settings` value holds or names, or null when it is neither. */
function settingsOf(
  value: string,
  cwd: string,
): Record<string, unknown> | null {
  if (isInline(value)) return parsed(value);
  const file = resolve(cwd, value);
  const settings = readRecord(file);
  return settings === null ? null : rulesFrom(settings, file);
}

/** `settings` in a private file of the pass, by its name. */
function written(text: string, directory: string): Outcome<string, "settings"> {
  const file = join(directory, "pass-settings.json");
  return attempt("settings", `${file} cannot be written`, () => {
    writeFileSync(file, text, { mode: 0o600 });
    return file;
  });
}

/**
 * `argv` with the hook in its `--settings`. Claude Code reads the last
 * `--settings` alone, so the hook joins that one. Settings a file holds stay
 * off the command line, which other users of the host can read.
 */
function withPassHook(
  argv: readonly string[],
  command: string,
  place: PassPlace,
): Outcome<string[], "settings"> {
  const given = optionValues(argv, "--settings").at(-1);
  const value = given?.value ?? "{}";
  const settings = settingsOf(value, place.cwd);
  const keptOn =
    settings?.disableAllHooks === false && hostsOwn(value, place.cwd);
  const off = hooksOff(argv, settings, keptOn, place);
  if (off !== undefined) return failed("settings", off);
  const merged = settings === null ? null : withHook(settings, command);
  if (merged === null)
    return failed(
      "settings",
      `the pass's --settings ${isInline(value) ? "are" : `file ${value} is`} not settings the guard can be added to`,
    );
  const text = JSON.stringify(merged);
  if (given === undefined)
    return ok([argv[0] ?? "", "--settings", text, ...argv.slice(1)]);
  const word = isInline(value) ? ok(text) : written(text, place.directory);
  if (!word.ok) return word;
  const out = [...argv];
  out[given.at] = given.joined ? `--settings=${word.value}` : word.value;
  return ok(out);
}

/**
 * The command line of a Claude Code pass whose guard answered and refuses
 * every call it cannot check, or why the pass must not start. A pass for
 * which no copy of the plugin is found is returned as it is, and said so.
 */
export function guardClaudePass(
  argv: readonly string[],
  place: PassPlace,
): Outcome<string[], "guard" | "settings"> {
  if (process.platform === "win32") return ok([...argv]);
  const root = pluginRoot(argv, place);
  if (root === null) {
    console.error(
      "drive pass guard: Claude Code records no jig plugin for this pass, or the host's settings turn it off, so its turn-budget guard is not checked",
    );
    return ok([...argv]);
  }
  const silent = (reason: string) =>
    failed(
      "guard",
      `the turn-budget guard of ${root} did not answer: ${reason}; a pass does not run without it`,
    );
  const command = guardCommand(root);
  if (!command.ok) return silent(command.failure.reason);
  // First whether hooks are off: then nothing is run at all.
  const guarded = withPassHook(argv, command.value, place);
  if (!guarded.ok) return guarded;
  const answer = answers(command.value, place);
  return answer.ok ? guarded : silent(answer.failure.reason);
}
