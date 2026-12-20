/**
 * The turn-budget guard in Codex: one `PreToolUse` entry in the Codex home's
 * own `hooks.json`, whose command line never changes.
 *
 * Codex asks for a new approval of a plugin's hooks whenever the plugin's
 * contents change, which is every release, and skips them until then. A hook
 * in the user's `hooks.json` is trusted by the hash of its definition alone,
 * so the plugin ships none to Codex (`.codex-plugin/plugin.json` names an empty
 * hooks file) and the harness's install and upgrade register this one instead:
 * its command runs `hooks/codex-shim.ts` of the verified recorded plugin,
 * copied to `~/.local/state/jig/hooks/<home key>/` (one directory per Codex
 * home), which runs the
 * guard of the installed plugin copy named in a pointer file written beside
 * it, and imports it in-process through a re-export module written beside
 * the shim. A release moves the pointer and the re-export; the definition
 * stays, and one approval (`/hooks` in Codex) stands.
 *
 * The refresh adds the entry as the last `PreToolUse` group, so the trust
 * records Codex keys by group position for the other hooks keep their place,
 * and changes nothing else in the file. A file that is not JSON is left as it
 * is and reported. A host that rewrites the file (a workspace app that
 * manages it) loses the entry until the next refresh writes it again.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isMapping as isRecord } from "../../../plugin/shared/config-layers.ts";
import { errnoCode } from "../../../plugin/shared/errors.ts";
import {
  attempt,
  failed,
  JigError,
  ok,
  type Outcome,
} from "../../../plugin/shared/outcome.ts";
import { renameWithRetry } from "../../../plugin/shared/rename-with-retry.ts";
import type { MachineResult } from "./path-command.ts";

/**
 * The names the plugin's `hooks/codex-shim.ts` exports. They are repeated
 * here, not imported, because importing the shim would bundle the guard it
 * runs; a test holds them equal to the shim's.
 */
const POINTER = "turn-budget-guard.path";
const GUARD = "turn-budget-guard.ts";
const BUNFIG = "bunfig.toml";

/** The shim's file names as this copy holds them, for the test that keeps both equal. */
export const HOOK_NAMES = { POINTER, GUARD, BUNFIG } as const;

/** The shim's file name, which marks a handler as this entry. */
const SHIM = "codex-turn-budget-guard.ts";

/** Words Codex shows beside the hook while it runs. */
const STATUS_MESSAGE = "Counting this session's agentic turns";

/** The hook's time limit in seconds, the one the plugin's hook declared. */
const TIMEOUT_SECONDS = 15;

/**
 * Where the shim and its pointer live, outside every plugin release and apart
 * for each Codex home: registration is per home, so a pointer or a removal in
 * one home never reaches another.
 */
function hookDirectory(codex: string, home = homedir()): string {
  const key = createHash("sha256").update(resolve(codex)).digest("hex");
  return join(home, ".local", "state", "jig", "hooks", key.slice(0, 12));
}

/** The Codex home: `CODEX_HOME`, else `~/.codex`. */
function codexHome(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string {
  return env.CODEX_HOME || join(home, ".codex");
}

/** `value` as one literal shell word; a value the shell cannot carry throws. */
function shellWord(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (/[\r\n\0]/.test(value))
    throw new JigError(
      "refused",
      `the hook cannot name a path with a line break: ${value}`,
    );
  if (platform === "win32") {
    if (/["%]/.test(value))
      throw new JigError(
        "refused",
        `the hook cannot name a path with " or %: ${value}`,
      );
    return `"${value}"`;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * The command line the entry runs: Bun on the shim at `shim`, with the
 * environment files off and the startup configuration beside the shim, so a
 * checkout's `bunfig.toml` or `.env` never runs before the guard.
 */
export function hookCommand(
  shim: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const config = join(dirname(shim), BUNFIG);
  return `bun --no-env-file ${shellWord(`--config=${config}`, platform)} ${shellWord(shim, platform)}`;
}

type Document = Record<string, unknown>;

function handlerOf(command: string): Document {
  return {
    type: "command",
    command,
    timeout: TIMEOUT_SECONDS,
    statusMessage: STATUS_MESSAGE,
  };
}

const SHIM_PATTERN = SHIM.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A POSIX word as `shellWord` writes it: an embedded apostrophe is `'\''`. */
const POSIX_WORD = `'(?:[^']|'\\\\'')*'`;

/** A command of the shape `hookCommand` writes: Bun, flags, then the shim. */
const OWN_COMMAND = new RegExp(
  `^bun --no-env-file (?:${POSIX_WORD}|"[^"]*") (?:'(?:[^']|'\\\\'')*[/\\\\]${SHIM_PATTERN}'|"[^"]*[/\\\\]${SHIM_PATTERN}")$`,
);

function isOurs(handler: unknown): handler is Document {
  return (
    isRecord(handler) &&
    typeof handler.command === "string" &&
    OWN_COMMAND.test(handler.command)
  );
}

function groupsOf(document: Document): unknown[] | null {
  const hooks = document.hooks;
  if (hooks === undefined) return [];
  if (!isRecord(hooks)) return null;
  const groups = hooks.PreToolUse;
  if (groups === undefined) return [];
  return Array.isArray(groups) ? groups : null;
}

function handlersOf(group: unknown): unknown[] {
  return isRecord(group) && Array.isArray(group.hooks) ? group.hooks : [];
}

/**
 * `document` with this entry registered: an existing handler of ours is
 * brought to `command` and the definition this release declares, and when
 * there is none a group holding it is appended. `null` when the document has
 * a shape the entry cannot be added to. The input is not changed.
 */
export function withHook(document: unknown, command: string): Document | null {
  if (!isRecord(document)) return null;
  const groups = groupsOf(document);
  if (groups === null) return null;
  const next = structuredClone(document) as Document;
  const found = groups.some((group) => handlersOf(group).some(isOurs));
  const rewritten = found
    ? groups.map((group) =>
        isRecord(group) && handlersOf(group).some(isOurs)
          ? {
              ...group,
              hooks: handlersOf(group).map((handler) =>
                isOurs(handler)
                  ? { ...handler, ...handlerOf(command) }
                  : handler,
              ),
            }
          : group,
      )
    : [...groups, { hooks: [handlerOf(command)] }];
  next.hooks = {
    ...(isRecord(next.hooks) ? next.hooks : {}),
    PreToolUse: rewritten,
  };
  return next;
}

/**
 * `document` without this entry: its handlers go, a group left with none goes
 * with them, and an event left with no group is dropped. `null` when the
 * document has a shape the entry cannot be in.
 */
export function withoutHook(document: unknown): Document | null {
  if (!isRecord(document)) return null;
  const groups = groupsOf(document);
  if (groups === null) return null;
  if (!groups.some((group) => handlersOf(group).some(isOurs)))
    return structuredClone(document) as Document;
  const kept = groups.flatMap((group) => {
    if (!isRecord(group) || !handlersOf(group).some(isOurs)) return [group];
    const handlers = handlersOf(group).filter((handler) => !isOurs(handler));
    return handlers.length === 0 ? [] : [{ ...group, hooks: handlers }];
  });
  const next = structuredClone(document) as Document;
  const { PreToolUse: _removed, ...events } = next.hooks as Document;
  next.hooks = kept.length === 0 ? events : { ...events, PreToolUse: kept };
  return next;
}

/** The parsed file, `{}` when there is none, or why it cannot be used. */
function readDocument(path: string): Outcome<unknown, "unreadable"> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return ok({});
    return failed("unreadable", `cannot read ${path}: ${String(error)}`, error);
  }
  return attempt("unreadable", `${path} is not JSON`, () => JSON.parse(text));
}

function writeAtomically(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = join(
    dirname(path),
    `.jig-${process.pid}-${randomUUID()}.tmp`,
  );
  let created = false;
  try {
    writeFileSync(temporary, text, { flag: "wx" });
    created = true;
    renameWithRetry(temporary, path);
  } finally {
    if (created) rmSync(temporary, { force: true });
  }
}

function render(document: Document): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** The text of `path`, or null when there is no file. */
function readOptional(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}

/** Where the installed copy's files are and where the entry is registered. */
export interface HookPlaces {
  /** The Codex home whose `hooks.json` holds the entry. */
  codexHome?: string | undefined;
  /** The directory the shim and its pointer are written to. */
  directory?: string | undefined;
  /** The `hooks/` directory of the recorded plugin copy, once its tree is verified. */
  pluginHooks: string;
}

/** The startup configuration the hook's Bun reads: none from a checkout. */
const BUNFIG_TEXT =
  "# Trusted startup for the Codex turn-budget hook. No checkout preloads.\n";

/** One file of the hook: where it is, the text it holds, and what writing it did. */
interface HookFile {
  readonly path: string;
  readonly text: string;
  readonly wrote: string;
}

/** The hook's files that differ from this release's form, in the order they are written; reading can throw. */
function staleFiles(
  places: HookPlaces,
  home: string,
): Outcome<HookFile[], "unreadable"> {
  const directory = places.directory ?? hookDirectory(home);
  const hooksFile = join(home, "hooks.json");
  const shim = join(directory, SHIM);
  const guard = join(places.pluginHooks, "turn-budget-guard.ts");
  const read = readDocument(hooksFile);
  if (!read.ok) return read;
  const document = withHook(read.value, hookCommand(shim));
  if (document === null)
    return failed(
      "unreadable",
      `${hooksFile} has hooks the entry cannot be added to (hooks.PreToolUse is not a list)`,
    );
  const files: HookFile[] = [
    {
      path: shim,
      text: readFileSync(join(places.pluginHooks, "codex-shim.ts"), "utf8"),
      wrote: `copied the shim to ${shim}`,
    },
    {
      path: join(directory, BUNFIG),
      text: BUNFIG_TEXT,
      wrote: `wrote ${join(directory, BUNFIG)}`,
    },
    {
      path: join(directory, GUARD),
      text: `export * from ${JSON.stringify(pathToFileURL(guard).href)};\n`,
      wrote: `linked ${join(directory, GUARD)} to ${guard}`,
    },
    {
      path: join(directory, POINTER),
      text: `${guard}\n`,
      wrote: `pointed ${join(directory, POINTER)} at ${guard}`,
    },
    {
      path: hooksFile,
      text: render(document),
      wrote: `registered the hook in ${hooksFile}; approve it once with /hooks in Codex`,
    },
  ];
  return ok(files.filter(({ path, text }) => readOptional(path) !== text));
}

/**
 * Registers the guard in the Codex home's `hooks.json`, and writes what its
 * command runs: the shim, and the pointer to this plugin copy's guard.
 * Nothing is written where nothing differs, and a Codex home that does not
 * exist, as on a machine without Codex, is left alone.
 */
export const HOOK_TARGET = "codex turn-budget hook";

export function refreshCodexHook(places: HookPlaces): MachineResult {
  const target = HOOK_TARGET;
  const result = (
    outcome: MachineResult["outcome"],
    detail: string,
  ): MachineResult => ({ target, outcome, detail });
  const home = places.codexHome ?? codexHome();
  if (!existsSync(home)) return result("skipped", `no Codex home at ${home}`);
  try {
    const stale = staleFiles(places, home);
    if (!stale.ok) return result("failed", stale.failure.reason);
    for (const { path, text } of stale.value) writeAtomically(path, text);
    return stale.value.length === 0
      ? result("unchanged", "the entry, its shim and its pointer are current")
      : result("refreshed", stale.value.map(({ wrote }) => wrote).join("; "));
  } catch (error) {
    return result(
      "failed",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** The state of the hook for a check, which writes nothing: no Codex home, the files that are missing or differ, or why they cannot be read. */
export function codexHookState(
  places: HookPlaces,
): { readonly kind: "absent" } | Outcome<string[], "unreadable"> {
  const home = places.codexHome ?? codexHome();
  if (!existsSync(home)) return { kind: "absent" };
  try {
    const stale = staleFiles(places, home);
    return stale.ok ? ok(stale.value.map(({ path }) => path)) : stale;
  } catch (error) {
    return failed(
      "unreadable",
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
}

/** What a removal did, in words, and whether it could not finish. */
export interface HookRemoval {
  message: string;
  failed: boolean;
}

/**
 * Takes the entry out of the Codex home's `hooks.json` and removes the shim's
 * directory, leaving every other hook as it was. Reports in words what it
 * did, or would do without `confirm`, and whether cleanup could not finish.
 */
export function removeCodexHook(
  options: { confirm: boolean } & Partial<HookPlaces>,
): HookRemoval {
  const bad = (message: string): HookRemoval => ({ message, failed: true });
  const home = options.codexHome ?? codexHome();
  const directory = options.directory ?? hookDirectory(home);
  const hooksFile = join(home, "hooks.json");
  const read = existsSync(hooksFile) ? readDocument(hooksFile) : ok({});
  if (!read.ok) return bad(`The Codex hook: ${read.failure.reason}`);
  const without = withoutHook(read.value);
  if (without === null)
    return bad(
      `The Codex hook: ${hooksFile} has hooks the entry cannot be in, and stays`,
    );
  const registered =
    existsSync(hooksFile) && render(without) !== render(read.value as Document);
  if (options.confirm) {
    try {
      if (registered) writeAtomically(hooksFile, render(without));
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      return bad(
        `The Codex hook: could not be removed (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }
  return {
    failed: false,
    message: registered
      ? `The Codex hook: the entry in ${hooksFile} is removed`
      : `The Codex hook: no entry in ${hooksFile}`,
  };
}
