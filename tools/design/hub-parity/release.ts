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

/** Runs the plugin's `jig` command with these arguments. */
export type JigRunner = (args: string[]) => {
  exit: number;
  stdout: string;
  stderr: string;
};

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

/** The argument every observed command must refuse. */
export const UNKNOWN_ARGUMENT = "--hub-parity-unknown-argument";

const COMMAND_LINE = /^ {2}([a-z][a-z-]*)\s{2,}/;
const ARGUMENT_LINE = /^ {2}(\S+)(?: \S+)?(?:\s{2,}\S|\s*$)/;
const HIDDEN = new Set(["help", "completion", "--help"]);

export const sha256 = (text: string | Uint8Array): string =>
  createHash("sha256").update(text).digest("hex");

/** The commands a `jig … --help` lists, or null when the help would not print. */
function helpCommands(run: JigRunner, args: string[]): string[] | null {
  const result = run([...args, "--help"]);
  if (result.exit !== 0) return null;
  return result.stdout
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

const records = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];

/** One hook command's registration, or none when it runs no hook script. */
function registration(
  file: string,
  event: string,
  group: Record<string, unknown>,
  hook: Record<string, unknown>,
): HookRegistration[] {
  const command = typeof hook.command === "string" ? hook.command : "";
  const name = /hooks\/([a-z0-9-]+)\.ts/.exec(command)?.[1];
  if (name === undefined) return [];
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
  const record: unknown = JSON.parse(text);
  const events = isRecord(record) && isRecord(record.hooks) ? record.hooks : {};
  return Object.entries(events).flatMap(([event, groups]) =>
    records(groups).flatMap((group) =>
      records(group.hooks).flatMap((hook) =>
        registration(file, event, group, hook),
      ),
    ),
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

/** The commands and subcommands `jig` lists, as [command, subcommand?] paths; null when a help would not print. */
function commandPaths(run: JigRunner): string[][] | null {
  const commands = helpCommands(run, []);
  if (commands === null) return null;
  const paths: string[][] = [];
  for (const name of commands) {
    const listed = helpCommands(run, [name]);
    if (listed === null) return null;
    paths.push([name], ...listed.map((sub) => [name, sub]));
  }
  return paths;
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

/** A frontmatter field's value, unquoted; undefined when absent. */
function frontmatter(text: string, field: string): string | undefined {
  const end = text.indexOf("\n---", 3);
  const head = text.startsWith("---") && end > 0 ? text.slice(3, end) : "";
  const line = head
    .split("\n")
    .find((candidate) => candidate.startsWith(`${field}:`));
  if (line === undefined) return undefined;
  const value = line.slice(field.length + 1).trim();
  if (!/^".*"$/.test(value)) return value;
  const parsed: unknown = JSON.parse(value);
  return typeof parsed === "string" ? parsed : value;
}

/** The arguments a command's own help lists, without its subcommands. */
function helpArguments(help: string, subcommands: Set<string>): string[] {
  return help
    .split("\n")
    .flatMap((line) => ARGUMENT_LINE.exec(line)?.[1] ?? [])
    .filter((name) => !HIDDEN.has(name) && !subcommands.has(name))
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

function observeCommand(
  path: string[],
  subcommands: Set<string>,
  run: JigRunner,
  clean: (text: string) => string,
): InstalledWorkflow {
  const help = run([...path, "--help"]);
  const refused = run([...path, UNKNOWN_ARGUMENT]);
  return {
    id: `cli:${path.join(" ")}`,
    entry: `jig ${path.join(" ")}`,
    arguments: helpArguments(help.stdout, subcommands),
    result: observation(help.exit, help.stdout + help.stderr, clean),
    refusal: observation(refused.exit, refused.stdout + refused.stderr, clean),
  };
}

function observeSkill(
  plugin: string,
  name: string,
  clean: (text: string) => string,
): InstalledWorkflow {
  const text = readFileSync(join(plugin, "skills", name, "SKILL.md"), "utf8");
  const hint = frontmatter(text, "argument-hint");
  return {
    id: `skill:${name}`,
    entry: `/jig:${name}`,
    arguments: hint ? [hint] : [],
    result: observation(null, frontmatter(text, "description") ?? "", clean),
  };
}

function observeAgent(
  plugin: string,
  name: string,
  clean: (text: string) => string,
): InstalledWorkflow {
  const text = readFileSync(join(plugin, "agents", `${name}.md`), "utf8");
  const described = [
    frontmatter(text, "description") ?? "",
    `tools: ${frontmatter(text, "tools") ?? ""}`,
  ].join("\n");
  return {
    id: `agent:${name}`,
    entry: name,
    arguments: [],
    result: observation(null, described, clean),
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
  const paths = commandPaths(run);
  if (paths === null) return null;
  const children = (path: string[]) =>
    new Set(
      paths
        .filter((p) => p.length === path.length + 1 && p[0] === path[0])
        .map((p) => p[p.length - 1] ?? ""),
    );
  const registrations = hookRegistrations(plugin);
  const observed = [
    ...skillNames(plugin).map((s) => observeSkill(plugin, s, clean)),
    ...agentNames(plugin).map((a) => observeAgent(plugin, a, clean)),
    ...[...new Set(registrations.map((r) => r.name))].map((h) =>
      observeHook(h, registrations, clean),
    ),
    ...paths.map((path) => observeCommand(path, children(path), run, clean)),
  ];
  return observed.sort((a, b) => a.id.localeCompare(b.id));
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

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((path) => statSync(join(dir, path)).isFile())
    .map((path) => path.split("\\").join("/"))
    .sort();
}

/** A digest of a directory's files, their paths and executable bits: independent of archive format and timestamps. */
export function treeDigest(dir: string): { digest: string; files: number } {
  const files = filesUnder(dir);
  const lines = files.map((path) => {
    const full = join(dir, path);
    const executable = (statSync(full).mode & 0o111) !== 0 ? "x" : "-";
    return `${relative(dir, full).split("\\").join("/")}\0${executable}\0${sha256(readFileSync(full))}\n`;
  });
  return { digest: sha256(lines.join("")), files: files.length };
}
