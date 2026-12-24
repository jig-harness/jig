/**
 * What a plugin installs, for the hosted hub's workflow parity
 * (design/hub-parity/README.md): list the workflows a plugin directory
 * supports, and observe each one's installed entry point, arguments, result
 * and refusal under a fixed clock, with output stripped of the paths and
 * times of the run that observed it.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { isRecord } from "../../../lib/record.ts";
import { load as parseYaml } from "../../../plugin/shared/yaml.ts";

/** One `jig` invocation: its exit status and what it printed. */
export interface CommandResult {
  exit: number;
  stdout: string;
  stderr: string;
}

/** Runs the plugin's `jig` command with these arguments. */
export type JigRunner = (args: string[]) => CommandResult;

/** Runs a batch of `jig` invocations in order and returns each result in order. */
export type BatchJigRunner = (commands: string[][]) => Promise<CommandResult[]>;

/** One observed invocation: its exit status (null where nothing runs) and its sanitized output. */
export interface Observation {
  exit: number | null;
  output: string;
  digest: string;
}

/** One workflow as a release installs it. */
export interface InstalledWorkflow {
  id: string;
  entry: string;
  arguments: string[];
  result: Observation;
  refusal?: Observation;
}

/** An installed workflow cannot be observed faithfully: bad frontmatter or an unrecognized hook registration. */
export class ObservationError extends Error {
  override name = "ObservationError";
}

/** The argument every observed command must refuse. */
export const UNKNOWN_ARGUMENT = "--hub-parity-unknown-argument";

const COMMAND_LINE = /^ {2}([a-z][a-z-]*)\s{2,}/;
const ARGUMENT_LINE = /^ {2}(\S+)(?: \S+)?(?:\s{2,}\S|\s*$)/;
const HIDDEN = new Set(["--help"]);

export const sha256 = (text: string | Uint8Array): string =>
  createHash("sha256").update(text).digest("hex");

/** Orders strings by UTF-16 code unit, the same on every host and locale. */
export const byCodeUnit = (a: string, b: string): number =>
  Number(a > b) - Number(a < b);

/** The commands a help output lists. */
function listedCommands(stdout: string): string[] {
  return stdout
    .split("\n")
    .flatMap((line) => COMMAND_LINE.exec(line)?.[1] ?? [])
    .filter((name) => !HIDDEN.has(name));
}

/** A directory's entries; none when the release does not have it. */
const entriesOf = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir) : [];

function skillNames(plugin: string): string[] {
  return entriesOf(join(plugin, "skills")).filter((name) =>
    existsSync(join(plugin, "skills", name, "SKILL.md")),
  );
}

function agentNames(plugin: string): string[] {
  return entriesOf(join(plugin, "agents"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => name.slice(0, -3));
}

interface HookRegistration {
  name: string;
  file: string;
  event: string;
  matcher?: string;
  timeout?: number;
}

/** A field that must be a list of objects, refusing any other shape. */
function records(value: unknown, where: string): Record<string, unknown>[] {
  if (!Array.isArray(value))
    throw new ObservationError(`${where} is not a list`);
  return value.map((item, at) => {
    if (!isRecord(item))
      throw new ObservationError(`${where} entry ${at} is not an object`);
    return item;
  });
}

const TOKEN = /"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s"']+)/g;

/** The tokens of a hook command, independent of its quotes. */
function commandTokens(command: string, where: string): string[] {
  const tokens: string[] = [];
  let at = 0;
  const bad = () => {
    throw new ObservationError(
      `${where}: hook command ${JSON.stringify(command)} is not a command line`,
    );
  };
  for (const match of command.matchAll(TOKEN)) {
    const index = match.index ?? 0;
    if (command.slice(at, index).trim() !== "") bad();
    const double = match[1];
    const value = double ?? match[2] ?? match[3] ?? "";
    tokens.push(double === undefined ? value : value.replace(/\\(.)/g, "$1"));
    at = index + match[0].length;
  }
  if (command.slice(at).trim() !== "") bad();
  return tokens;
}

/**
 * The script name a hook command runs, independent of its extension: the
 * one token under `hooks/`, with its extension dropped. An unrecognized
 * command is refused rather than read as no hook.
 */
function hookName(command: string, where: string): string {
  const scripts = commandTokens(command, where).filter((token) =>
    /(?:^|\/)hooks\//.test(token),
  );
  if (scripts.length !== 1)
    throw new ObservationError(
      `${where}: hook command ${JSON.stringify(command)} does not name one script under hooks/`,
    );
  const token = scripts[0] as string;
  const relativePath = token.slice(token.indexOf("hooks/") + "hooks/".length);
  if (relativePath === "" || relativePath.split("/").includes(".."))
    throw new ObservationError(
      `${where}: hook command ${JSON.stringify(command)} names no hook under hooks/`,
    );
  const name = relativePath.replace(/\.[^./]+$/, "");
  if (name === "")
    throw new ObservationError(
      `${where}: hook command ${JSON.stringify(command)} names no hook script`,
    );
  return name;
}

/** One hook command's registration, or refuse an unrecognized one. */
function registration(
  file: string,
  event: string,
  group: Record<string, unknown>,
  hook: Record<string, unknown>,
): HookRegistration[] {
  if (hook.type !== "command")
    throw new ObservationError(
      `${file}: ${event} hook has type ${JSON.stringify(hook.type)}, not a command`,
    );
  if (typeof hook.command !== "string" || hook.command.trim() === "")
    throw new ObservationError(`${file}: ${event} hook has no command`);
  const name = hookName(hook.command, file);
  if (hook.timeout !== undefined && typeof hook.timeout !== "number")
    throw new ObservationError(
      `${file}: ${event} hook timeout is not a number`,
    );
  const matcher = typeof group.matcher === "string" ? group.matcher : null;
  const timeout = typeof hook.timeout === "number" ? hook.timeout : null;
  return [
    {
      name,
      file,
      event,
      ...(matcher === null ? {} : { matcher }),
      ...(timeout === null ? {} : { timeout }),
    },
  ];
}

/** The hook commands one hook file registers, by script name. */
function registrationsIn(file: string, text: string): HookRegistration[] {
  let record: unknown;
  try {
    record = JSON.parse(text);
  } catch (error) {
    throw new ObservationError(
      `${file}: hook registrations are not JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(record) || !isRecord(record.hooks))
    throw new ObservationError(
      `${file}: hook registrations have no hooks mapping`,
    );
  return Object.entries(record.hooks).flatMap(([event, groups]) =>
    records(groups, `${file}: ${event} hook groups`).flatMap((group) => {
      // Checked before the hooks, so a group with none still fails closed.
      if (group.matcher !== undefined && typeof group.matcher !== "string")
        throw new ObservationError(
          `${file}: ${event} hook matcher is not text`,
        );
      return records(group.hooks, `${file}: ${event} hook group hooks`).flatMap(
        (hook) => registration(file, event, group, hook),
      );
    }),
  );
}

/** Every hook command the plugin's hook files register. */
function hookRegistrations(plugin: string): HookRegistration[] {
  return ["hooks.json", "codex-hooks.json"]
    .filter((file) => existsSync(join(plugin, "hooks", file)))
    .flatMap((file) =>
      registrationsIn(file, readFileSync(join(plugin, "hooks", file), "utf8")),
    );
}

/** The commands and subcommands `jig` lists, as [command, ...subcommands] paths, with each path's help; null when a help would not print. */
function collectCommands(run: JigRunner): {
  paths: string[][];
  helps: Map<string, CommandResult>;
} | null {
  const paths: string[][] = [];
  const helps = new Map<string, CommandResult>();
  const visit = (prefix: string[]): boolean => {
    const result = run([...prefix, "--help"]);
    if (result.exit !== 0) return false;
    if (prefix.length > 0) helps.set(prefix.join(" "), result);
    for (const name of listedCommands(result.stdout)) {
      const path = [...prefix, name];
      const children = collectCommandsAt(run, path, paths, helps);
      if (children === null) return false;
    }
    return true;
  };
  return visit([]) ? { paths, helps } : null;
}

/** Visit one command path to its deepest subcommand. */
function collectCommandsAt(
  run: JigRunner,
  path: string[],
  paths: string[][],
  helps: Map<string, CommandResult>,
): boolean | null {
  const result = run([...path, "--help"]);
  if (result.exit !== 0) return null;
  paths.push(path);
  helps.set(path.join(" "), result);
  for (const name of listedCommands(result.stdout)) {
    const visited = collectCommandsAt(run, [...path, name], paths, helps);
    if (visited === null) return null;
  }
  return true;
}

/** The commands and subcommands `jig` lists, as paths; null when a help would not print. */
function commandPaths(run: JigRunner): string[][] | null {
  return collectCommands(run)?.paths ?? null;
}

/** Every workflow the plugin at `plugin` supports, by inventory id; null when its commands cannot be listed. */
export function listWorkflows(plugin: string, run: JigRunner): string[] | null {
  const paths = commandPaths(run);
  if (paths === null) return null;
  return [
    ...skillNames(plugin).map((s) => `skill:${s}`),
    ...agentNames(plugin).map((a) => `agent:${a}`),
    ...new Set(hookRegistrations(plugin).map((h) => `hook:${h.name}`)),
    ...paths.map((path) => `cli:${path.join(" ")}`),
  ].sort((a, b) => a.localeCompare(b));
}

/** One file's frontmatter fields, parsed as YAML; empty when it has none. */
function frontmatterFields(
  text: string,
  where: string,
): Record<string, unknown> {
  if (!text.startsWith("---")) return {};
  const end = text.indexOf("\n---", 3);
  if (end < 0)
    throw new ObservationError(`${where}: its frontmatter is not closed`);
  const block = text.slice(3, end).replace(/^\r?\n/, "");
  if (block.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = parseYaml(block);
  } catch (error) {
    throw new ObservationError(
      `${where}: its frontmatter is not YAML: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (parsed === null || parsed === undefined) return {};
  if (!isRecord(parsed))
    throw new ObservationError(`${where}: its frontmatter is not a mapping`);
  return parsed;
}

/** A frontmatter field that must be text; undefined when absent. */
function textField(
  fields: Record<string, unknown>,
  field: string,
  where: string,
): string | undefined {
  const value = fields[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string")
    throw new ObservationError(`${where}: its ${field} is not text`);
  return value;
}

/** The arguments a command's own help lists, without its subcommands. */
function helpArguments(help: string, subcommands: Set<string>): string[] {
  return help
    .split("\n")
    .flatMap((line) => ARGUMENT_LINE.exec(line)?.[1] ?? [])
    .filter(
      (name) =>
        !HIDDEN.has(name) && !subcommands.has(name) && !name.endsWith(":"),
    )
    .sort((a, b) => a.localeCompare(b));
}

const observation = (
  exit: number | null,
  output: string,
  clean: (text: string) => string,
): Observation => {
  const text = clean(output);
  return { exit, output: text, digest: sha256(text) };
};

const pathKey = (path: string[]) => path.join(" ");

function childrenOf(paths: string[][]): (path: string[]) => Set<string> {
  return (path) =>
    new Set(
      paths
        .filter(
          (candidate) =>
            candidate.length === path.length + 1 &&
            path.every((segment, at) => candidate[at] === segment),
        )
        .map((candidate) => candidate[candidate.length - 1] ?? ""),
    );
}

function commandWorkflow(
  path: string[],
  subcommands: Set<string>,
  help: CommandResult,
  refused: CommandResult,
  clean: (text: string) => string,
): InstalledWorkflow {
  return {
    id: `cli:${path.join(" ")}`,
    entry: `jig ${path.join(" ")}`,
    arguments: helpArguments(help.stdout, subcommands),
    result: observation(help.exit, help.stdout + help.stderr, clean),
    refusal: observation(refused.exit, refused.stdout + refused.stderr, clean),
  };
}

/** What a person meets of one skill: its command, its arguments and its description. */
export function observeSkill(
  plugin: string,
  name: string,
  clean: (text: string) => string,
): InstalledWorkflow {
  const where = `skill:${name}`;
  const text = readFileSync(join(plugin, "skills", name, "SKILL.md"), "utf8");
  const fields = frontmatterFields(text, where);
  const hint = textField(fields, "argument-hint", where);
  const description = textField(fields, "description", where) ?? "";
  return {
    id: where,
    entry: `/jig:${name}`,
    arguments: hint ? [hint] : [],
    result: observation(null, description, clean),
  };
}

function observeAgent(
  plugin: string,
  name: string,
  clean: (text: string) => string,
): InstalledWorkflow {
  const where = `agent:${name}`;
  const text = readFileSync(join(plugin, "agents", `${name}.md`), "utf8");
  const fields = frontmatterFields(text, where);
  const description = textField(fields, "description", where) ?? "";
  const tools = textField(fields, "tools", where) ?? "";
  return {
    id: where,
    entry: name,
    arguments: [],
    result: observation(null, `${description}\ntools: ${tools}`, clean),
  };
}

function observeHook(
  name: string,
  registrations: HookRegistration[],
  clean: (text: string) => string,
): InstalledWorkflow {
  const mine = registrations.filter((r) => r.name === name);
  return {
    id: `hook:${name}`,
    entry: mine[0]?.event ?? "",
    arguments: [],
    result: observation(
      null,
      mine.map((r) => JSON.stringify({ ...r, name: undefined })).join("\n"),
      clean,
    ),
  };
}

/** All observed workflows of one plugin, sorted by id. */
function assemble(
  plugin: string,
  commands: InstalledWorkflow[],
  clean: (text: string) => string,
): InstalledWorkflow[] {
  const registrations = hookRegistrations(plugin);
  return [
    ...skillNames(plugin).map((s) => observeSkill(plugin, s, clean)),
    ...agentNames(plugin).map((a) => observeAgent(plugin, a, clean)),
    ...[...new Set(registrations.map((r) => r.name))].map((h) =>
      observeHook(h, registrations, clean),
    ),
    ...commands,
  ].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Observe every workflow the plugin at `plugin` installs: a command's help
 * as its result and its answer to an unknown argument as its refusal; a
 * skill's argument hint and description; an agent's description and tools;
 * a hook's registration. Null when the command list would not print.
 */
export function observeWorkflows(
  plugin: string,
  run: JigRunner,
  clean: (text: string) => string,
): InstalledWorkflow[] | null {
  const collected = collectCommands(run);
  if (collected === null) return null;
  const children = childrenOf(collected.paths);
  const commands = collected.paths.map((path) => {
    const key = pathKey(path);
    const help = collected.helps.get(key);
    if (help === undefined)
      throw new ObservationError(`cli:${key}: no help was observed`);
    return commandWorkflow(
      path,
      children(path),
      help,
      run([...path, UNKNOWN_ARGUMENT]),
      clean,
    );
  });
  return assemble(plugin, commands, clean);
}

interface ObservedBatch {
  paths: string[][];
  helps: Map<string, CommandResult>;
  refusals: Map<string, CommandResult>;
}

/** Record one batch's help and refusal results, or null when a help would not print. */
function recordBatch(
  observed: ObservedBatch,
  pending: string[][],
  results: CommandResult[],
): string[][] | null {
  if (results.length !== pending.length * 2)
    throw new ObservationError(
      `the confined observations returned ${results.length} results for ${pending.length * 2} commands`,
    );
  const next: string[][] = [];
  for (const [index, path] of pending.entries()) {
    const key = pathKey(path);
    const help = results[index * 2];
    const refused = results[index * 2 + 1];
    if (help === undefined || refused === undefined)
      throw new ObservationError(`cli:${key}: no observation was returned`);
    if (help.exit !== 0) return null;
    observed.paths.push(path);
    observed.helps.set(key, help);
    observed.refusals.set(key, refused);
    for (const name of listedCommands(help.stdout)) next.push([...path, name]);
  }
  return next;
}

/** Discover the command paths and observe each path's help and unknown-argument refusal in batches; null when a help would not print. */
async function observeBatches(
  run: BatchJigRunner,
): Promise<ObservedBatch | null> {
  const root = await run([["--help"]]);
  const rootHelp = root[0];
  if (rootHelp === undefined || rootHelp.exit !== 0) return null;
  let pending: string[][] = listedCommands(rootHelp.stdout).map((name) => [
    name,
  ]);
  const observed: ObservedBatch = {
    paths: [],
    helps: new Map(),
    refusals: new Map(),
  };
  while (pending.length > 0) {
    const commands = pending.flatMap((path) => [
      [...path, "--help"],
      [...path, UNKNOWN_ARGUMENT],
    ]);
    const next = recordBatch(observed, pending, await run(commands));
    if (next === null) return null;
    pending = next;
  }
  return observed;
}

/**
 * Observe every installed workflow in batches: discover the commands and
 * their subcommands with confined help observations, then record each help
 * and unknown-argument refusal. Null when the command list would not print.
 */
export async function observeInstalledWorkflows(
  plugin: string,
  run: BatchJigRunner,
  clean: (text: string) => string,
): Promise<InstalledWorkflow[] | null> {
  const observed = await observeBatches(run);
  if (observed === null) return null;
  const children = childrenOf(observed.paths);
  const commands = observed.paths.flatMap((path) => {
    const key = pathKey(path);
    const help = observed.helps.get(key);
    const refused = observed.refusals.get(key);
    return help === undefined || refused === undefined
      ? []
      : [commandWorkflow(path, children(path), help, refused, clean)];
  });
  if (commands.length !== observed.paths.length)
    throw new ObservationError("a command path has no recorded observation");
  return assemble(plugin, commands, clean);
}

/** Replace each of the run's own paths, and every timestamp, with a stable placeholder. */
export function sanitizer(paths: [string, string][]): (text: string) => string {
  const ordered = [...paths].sort((a, b) => b[0].length - a[0].length);
  return (text) => {
    let clean = text;
    for (const [path, placeholder] of ordered)
      if (path) clean = clean.split(path).join(placeholder);
    return clean.replace(
      /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?/g,
      "<time>",
    );
  };
}

/** Every file under `dir`, relative and in sorted order. */
export function filesIn(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((path) => statSync(join(dir, path)).isFile())
    .map((path) => path.split("\\").join("/"))
    .sort(byCodeUnit);
}

/** A digest of a directory's files (those `keep` admits), their paths and executable bits: independent of archive format and timestamps. */
export function treeDigest(
  dir: string,
  keep: (path: string) => boolean = () => true,
): { digest: string; files: number } {
  const files = filesIn(dir).filter(keep);
  const lines = files.map((path) => {
    const full = join(dir, path);
    const executable = (statSync(full).mode & 0o111) !== 0 ? "x" : "-";
    return `${relative(dir, full).split("\\").join("/")}\0${executable}\0${sha256(readFileSync(full))}\n`;
  });
  return { digest: sha256(lines.join("")), files: files.length };
}
