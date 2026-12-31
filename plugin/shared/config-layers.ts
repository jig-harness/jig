/**
 * Jig's configuration, read in layers.
 *
 * One repository's values belong in its own `.config/jig.yaml`, but some
 * values belong to a person or a machine instead (a folder shared by every
 * repository, a personal default), and some to a single run. Each of those
 * is a layer; a higher layer overrides a lower one, key by key:
 *
 *   1. user         `~/.jig/jig.yaml` (`JIG_HOME` moves `~/.jig`)
 *   2. repository   `.config/jig.yaml` at the repository root (`JIG_OVERLAY`
 *                   names another file instead)
 *   3. environment  `JIG__<SECTION>__<FIELD>=<value>` variables
 *
 * Mappings merge key by key; any other value (text, number, list, null)
 * replaces the lower layer's value whole, so a list is never half one
 * layer's and half another's. Command-line flags, where a script has them,
 * override all three.
 *
 * A few fields describe one repository (its gate command, its base branch,
 * its tracker team). Set in the user layer they would apply to every
 * repository on the machine, which is never what was meant, so the user layer
 * refuses them; the environment layer may still override them for one run.
 * A few others belong to the host, the machine a drive runs on: where it
 * keeps a clone, how far it trusts an unattended pass. A repository's file
 * is shared by everyone who clones it, and for a drive it is the pull
 * request's own checkout, so the repository layer refuses those.
 *
 * `JIG_USER_LAYER=off` leaves the user layer out entirely, for a command
 * whose policy must come from one repository's file alone (an independent
 * review reading the base branch's snapshot).
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { errnoCode, JigError, swallow } from "./errors.ts";
import { drivenCheckout, jigHome, nonEmpty } from "./jig-home.ts";
import { load } from "./yaml.ts";

export { jigHome, nonEmpty } from "./jig-home.ts";

/** The repository layer's file, relative to the repository root. */
export const OVERLAY_RELPATH = ".config/jig.yaml";

/** The user layer's file name, inside the Jig home directory. */
export const USER_CONFIG_FILE = "jig.yaml";

/** The prefix of an environment-layer variable; `__` separates the levels. */
export const ENV_PREFIX = "JIG__";

/** Set to `off`, the user layer is not read. */
const USER_LAYER_SWITCH = "JIG_USER_LAYER";

/**
 * The variables that choose which layers are read, beside the `JIG__`
 * fields: a process that must read the configuration another one read
 * needs these as well as the fields.
 */
export const LAYER_SELECTORS: readonly string[] = [
  "JIG_HOME",
  "JIG_OVERLAY",
  USER_LAYER_SWITCH,
];

/** The layer selectors whose value is a path, relative to the working directory or, in a drive, to the driven checkout. */
export const PATH_LAYER_SELECTORS: readonly string[] = [
  "JIG_HOME",
  "JIG_OVERLAY",
];

/** Fields only a repository (or one run) may set; the user layer refuses them. */
export const REPOSITORY_ONLY_FIELDS: readonly string[] = [
  "gates.command",
  "gates.dispatch_fast",
  "gates.single_file_test_cap",
  "gc.kinds",
  "gc.worktree_roots",
  "gc.inactive_worktree_roots",
  "gc.scratch_prefixes",
  "gc.regenerable_paths",
  "gc.verified_files",
  // The hosted Hub's dispatcher reads its section from the base commit alone.
  "workspace.setup",
  "workspace.setup_timeout_minutes",
  // The Ready predicate reads the list from the default branch alone.
  "pull_requests.instructions",
  "pull_requests.trusted_automation",
  "pull_requests.publish.protected_paths",
  "pull_requests.merge.mode",
  "pull_requests.merge.check",
  "pull_requests.merge.method",
  "pull_requests.merge.identity.app_id",
  "pull_requests.merge.identity.installation_id",
  "pull_requests.merge.protected_paths",
  "pull_requests.merge.when_ready",
  "pull_requests.merge.classes",
  // The dispatcher reads its section from the default branch alone.
  "priorities.start_policy.unallocated",
  "priorities.start_policy.hold_bug_other",
  "priorities.start_policy.objective_bugs",
  "dispatch.identity",
  "dispatch.states",
  "dispatch.followup_command",
  "dispatch.stalled_after",
  "dispatch.stalled_scope",
  "dispatch.stalled_relaunch",
  "dispatch.red_base_failures",
  "dispatch.red_base_window",
  "dispatch.red_base_resume_at",
  "dispatch.missing_priority",
  "dispatch.blocked_after",
  "dispatch.drive_rounds_flat",
  "dispatch.pickup_within",
  "dispatch.pickup_deadline",
  "dispatch.followup_within",
  "dispatch.followup_stale_after",
  "dispatch.followup_routine",
  "dispatch.notices_linger",
  "dispatch.notices_branch",
  "dispatch.renotify_after",
  "dispatch.reviewer_failures_before_escalation",
  "dispatch.redrive.stalled",
  "dispatch.redrive.conflict",
  "dispatch.redrive.ci",
  "dispatch.labels.enabled",
  "dispatch.labels.prefix",
  "dispatch.labels.only_labeled",
  "dispatch.adopt.enabled",
  "dispatch.adopt.authors",
  "dispatch.adopt.within",
  "dispatch.adopt.trusted_automation",
  "dispatch.pool.states",
  "dispatch.pool.types",
  "dispatch.pool.include_labels",
  "dispatch.pool.exclude_labels",
  "dispatch.pool.allow_implicit_todo",
  "dispatch.epic_width",
  "dispatch.overlap.max_per_file",
  "dispatch.overlap.patience",
  "dispatch.overlap.file_rate",
  "dispatch.overlap.area_rate",
  "dispatch.overlap.unknown_cost",
  "dispatch.overlap.ignore",
  "dispatch.overlap.quiet_after",
  "dispatch.overlap.bound_patience",
  "dispatch.overlap.expedite",
  "dispatch.allowed_providers",
  "dispatch.review_size",
  "dispatch.test_postgres.major",
  "dispatch.test_postgres.url_env",
  "repository.base_branch",
  "repository.icon",
  "issue_tracker.team",
  "issue_tracker.github.repository",
  "issue_tracker.github.project",
  "issue_tracker.jira.site",
  "issue_tracker.jira.api_base",
  "review.repo_slug",
  "review.repo_label",
  "review.skip_excluded_paths",
  "ci.required_checks",
  "ci.hold_sentinels",
  "ci.advisory_checks",
  "ci.rerun_failed_once",
  // A command the repository supplies, run as its default branch sets it.
  "ci.log_command",
  // The repository's autonomy ceiling and its human-in-the-loop classes: a
  // person may choose a level up to the ceiling, never move it.
  "autonomy.max_level",
  "autonomy.park_classes",
  // The changelog skill reads its section from the repository's file alone,
  // so no field of it is one a user file may set.
  "changelog.file",
  "changelog.format",
  "changelog.notes_dir",
  "changelog.version",
  "changelog.release_paths",
  "changelog.note_paths",
  "changelog.placeholders",
  "changelog.after_version",
  "changelog.unreleased",
  "changelog.authors",
  "changelog.tag_prefix",
  "changelog.release.push",
  "changelog.release.branch",
  "changelog.release.rerun_failed_gates",
  "changelog.release.tagged_by",
  "changelog.consumer_actions",
  "changelog.consumer_actions_record",
  // How a repository's files are classified describes that repository.
  "code_stats.areas",
  "code_stats.default_area",
  "code_stats.kinds",
  "code_stats.modules",
  "code_stats.classify_command",
  // Which arms a repository's follow-up runs describes that repository, and
  // its own arms name files and commands of its own.
  "followup.off",
  "followup.arms",
  // Where a repository keeps its docs tree, its schema and its index preamble.
  "docs.root",
  "docs.index.preamble",
  "docs.schema",
  // Where a repository keeps its specs, and how its items name them.
  "specs.adapters",
  "specs.body_section",
  "specs.verification_section",
  // The start rules every claim of the repository's items runs.
  "do_item.preflight_command",
  "do_item.claim_from",
  "do_item.claim_marker",
  "do_item.override_label",
];

/**
 * How far this host trusts an unattended pass. A repository's file cannot say:
 * a pull request edits it, and a drive reads it from that pull request's own
 * checkout. Bypass is therefore never asked for from there, and a host's
 * choice is never cancelled from there.
 */
const HOST_TRUST = "is the host's choice of how far it trusts a drive's passes";

/** A credential reference the host resolves; a repository's file names none. */
const HOST_CREDENTIAL = "names a credential the host holds";

/**
 * Fields only the user file (or one run) may set, and why; a repository's
 * file refuses them. They describe one person's machine, which a repository's
 * file, shared by everyone who clones it, cannot know, or choose for it.
 */
const USER_ONLY: Readonly<Record<string, string>> = {
  clones: "describes one machine",
  "drive.pass_args": HOST_TRUST,
  "drive.codex_pass_args": HOST_TRUST,
  "drive.codex_bypass": HOST_TRUST,
  "issue_tracker.linear.app.client_id": HOST_CREDENTIAL,
  "issue_tracker.linear.app.client_secret": HOST_CREDENTIAL,
};

/** The fields a repository's file refuses (`USER_ONLY`). */
export const USER_ONLY_FIELDS: readonly string[] = Object.keys(USER_ONLY);

const SLUG = /^[^/\s]+\/[^/\s]+$/;

/** A configuration field holds what its reader cannot use. */
class ConfigFieldError extends JigError<"invalid-field"> {
  override name = "ConfigFieldError";
  constructor(reason: string, options?: { cause?: unknown }) {
    super("invalid-field", reason, options);
  }
}

/**
 * The local clone the `clones` map names for the repository `slug`
 * (`owner/name`, compared without regard to case), or `undefined` when it
 * names none. A path is absolute or starts with `~/`; anything else is an
 * error naming the entry, as is a map that is not one.
 */
export function clonePath(
  values: Record<string, unknown>,
  slug: string,
  env: Env = process.env,
): string | undefined {
  const clones = values.clones;
  if (clones === undefined || clones === null) return undefined;
  if (!isMapping(clones))
    throw new ConfigFieldError(
      "clones must map owner/name to a local clone path",
    );
  let found: string | undefined;
  for (const [key, path] of Object.entries(clones)) {
    if (!SLUG.test(key))
      throw new ConfigFieldError(
        `clones: ${JSON.stringify(key)} is not owner/name`,
      );
    if (typeof path !== "string" || !/^(?:~\/|\/|[A-Za-z]:[\\/])/.test(path))
      throw new ConfigFieldError(
        `clones.${key} must be an absolute path or start with ~/ (got ${JSON.stringify(path)})`,
      );
    const home = nonEmpty(env.HOME) ?? nonEmpty(env.USERPROFILE) ?? homedir();
    if (key.toLowerCase() === slug.toLowerCase())
      found = path.startsWith("~/") ? join(home, path.slice(2)) : path;
  }
  return found;
}

export type LayerName = "user" | "repository" | "environment";

export interface ConfigLayer {
  name: LayerName;
  /** The file the layer came from; for the environment, `environment`. */
  source: string;
  /** Environment layer only: the variable that set each dotted field. */
  variables?: Record<string, string>;
  values: Record<string, unknown>;
}

export interface LayeredConfig {
  /** Every layer merged. */
  values: Record<string, unknown>;
  /** The layers that are present, lowest first. */
  layers: ConfigLayer[];
  /** The repository layer's path, whether or not the file exists. */
  repositoryPath: string;
  /** Whether the repository layer's file exists. */
  hasRepository: boolean;
}

type Env = Record<string, string | undefined>;

/**
 * A mapping: a plain object, as YAML builds one. A list is not, and neither
 * is a `Date`, which YAML builds from an unquoted timestamp
 * (`drive: 2026-10-12`); both are values that replace a lower layer's whole.
 */
export function isMapping(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** The user layer's file. */
export function userConfigPath(env: Env = process.env): string {
  return join(jigHome(env), USER_CONFIG_FILE);
}

/** Whether the user layer is read: always, unless `JIG_USER_LAYER=off`. */
export function userLayerEnabled(env: Env = process.env): boolean {
  const value = nonEmpty(env[USER_LAYER_SWITCH])?.trim();
  if (value === undefined) return true;
  if (value === "off") return false;
  throw new Error(
    `${USER_LAYER_SWITCH} must be off or unset (got ${JSON.stringify(value)})`,
  );
}

/**
 * The repository layer's file: `JIG_OVERLAY` when set, else
 * `.config/jig.yaml` under `root`. In a drive a relative `JIG_OVERLAY` starts
 * at the driven checkout, wherever the shell of a pass stands.
 */
export function repositoryConfigPath(
  root: string,
  env: Env = process.env,
): string {
  const overlay = nonEmpty(env.JIG_OVERLAY);
  if (overlay === undefined) return join(root, OVERLAY_RELPATH);
  const driven = drivenCheckout(env);
  return driven === undefined ? overlay : resolve(driven, overlay);
}

const INVISIBLE_DISPLAY =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Bidi_Control}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800]/u;

/** Whether one character is invisible: a control, format, unpaired surrogate, separator, braille blank or default-ignorable character. */
export function isInvisibleDisplayChar(character: string): boolean {
  return INVISIBLE_DISPLAY.test(character);
}

/** One character as `\uXXXX` escapes, one per UTF-16 unit. */
export function escapeDisplayChar(character: string): string {
  let out = "";
  for (let i = 0; i < character.length; i++)
    out += `\\u${character.charCodeAt(i).toString(16).padStart(4, "0")}`;
  return out;
}

const escapeDisplayControls = (value: string): string =>
  value.replace(new RegExp(INVISIBLE_DISPLAY.source, "gu"), escapeDisplayChar);

/**
 * A value for a diagnostic, ordinary text unchanged. A value with an
 * invisible character, or one that starts with a quote (so it cannot pass
 * for a quoted rendering of another value), is written as a JSON string with
 * the invisible characters escaped.
 */
export function formatDisplayValue(value: string): string {
  return INVISIBLE_DISPLAY.test(value) || value.startsWith('"')
    ? escapeDisplayControls(JSON.stringify(value))
    : value;
}

/**
 * A field path for a message: segments joined by `.`, a segment that holds
 * anything but letters, digits, `_` and `-` written as a JSON string
 * (`do_item.agents.title_keywords."node.js"`), so the path reads back
 * unambiguously with `parseField`.
 */
export function formatField(path: readonly string[]): string {
  return path
    .map((key) =>
      /^[A-Za-z0-9_-]+$/.test(key)
        ? key
        : escapeDisplayControls(JSON.stringify(key)),
    )
    .join(".");
}

/** The segment of `field` that starts at `start`, and where it ends. */
function readSegment(field: string, start: number): [string, number] {
  if (field[start] !== '"') {
    const end = field.indexOf(".", start);
    const stop = end === -1 ? field.length : end;
    return [field.slice(start, stop), stop];
  }
  const match = /^"(?:[^"\\]|\\.)*"/.exec(field.slice(start));
  if (match === null) throw new Error(`unterminated quote in field ${field}`);
  const segment: unknown = JSON.parse(match[0]);
  if (typeof segment !== "string")
    throw new Error(`invalid quoted key in field ${field}`);
  return [segment, start + match[0].length];
}

/** The segments of a field written as `formatField` writes it. */
export function parseField(field: string): string[] {
  const path: string[] = [];
  let i = 0;
  while (i < field.length) {
    const [segment, end] = readSegment(field, i);
    path.push(segment);
    i = end;
    if (i === field.length) break;
    if (field[i] !== ".") throw new Error(`malformed field ${field}`);
    i++;
    if (i === field.length) path.push("");
  }
  return path;
}

function toPath(field: string | readonly string[]): readonly string[] {
  return typeof field === "string" ? parseField(field) : field;
}

/**
 * The most values one configuration layer may hold when every alias is
 * expanded: a file, or the environment's variables taken together. Every
 * reader walks the expanded, merged form, so this bounds each of them.
 */
export const MAX_CONFIG_VALUES = 10_000;

/**
 * Refuse what a configuration value must not hold: a `__proto__` key, which
 * an assignment would take as the object's prototype rather than a field;
 * a mapping or list that contains itself (a recursive YAML alias), which no
 * reader could walk to an end; and more than `MAX_CONFIG_VALUES` values once
 * aliases are expanded, which a few lines of aliases that each repeat the one
 * before reach. A value shared by two fields (an ordinary alias) is fine.
 */
function checkShape(value: unknown, source: string): void {
  const open = new Set<object>();
  let count = 0;
  const walk = (node: unknown, path: string[]): void => {
    count += 1;
    if (count > MAX_CONFIG_VALUES)
      throw new Error(
        `Jig configuration holds more than ${MAX_CONFIG_VALUES} values with its aliases expanded: ${source}`,
      );
    if (typeof node !== "object" || node === null) return;
    if (open.has(node))
      throw new Error(
        `Jig configuration must not contain itself: ${formatField(path)} in ${source}`,
      );
    open.add(node);
    if (Array.isArray(node))
      node.forEach((item, i) => {
        walk(item, [...path, String(i)]);
      });
    else
      for (const key of Object.keys(node)) {
        if (key === "__proto__")
          throw new Error(
            `__proto__ is not a configuration field: ${formatField([...path, key])} in ${source}`,
          );
        walk((node as Record<string, unknown>)[key], [...path, key]);
      }
    open.delete(node);
  };
  walk(value, []);
}

const FILE_CACHE_MAX = 64;
const LAYERED_CACHE_MAX = 32;

const fileCache = new Map<
  string,
  { rawText: string; values: Record<string, unknown> }
>();
const textCache = new Map<string, Record<string, unknown>>();
const layeredCache = new Map<
  string,
  {
    user: Record<string, unknown> | null;
    repository: Record<string, unknown> | null;
    config: LayeredConfig;
  }
>();

function cacheSet<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/**
 * One layer's file, parsed; `null` when it does not exist. An empty file is
 * an empty mapping. A file that cannot be parsed, that holds anything but
 * a mapping, or whose shape `checkShape` refuses is an error naming the file.
 */
export function readConfigFile(path: string): Record<string, unknown> | null {
  let rawText: string;
  try {
    rawText = readFileSync(path, "utf8");
  } catch (err) {
    if (errnoCode(err) === "ENOENT") {
      fileCache.delete(path);
      return null;
    }
    throw parseError(path, err);
  }
  const hit = fileCache.get(path);
  if (hit !== undefined && hit.rawText === rawText) {
    cacheSet(fileCache, path, hit, FILE_CACHE_MAX);
    return hit.values;
  }
  let parsed: unknown;
  try {
    parsed = load(rawText);
  } catch (err) {
    throw parseError(path, err);
  }
  const values = checkedConfig(parsed, path);
  cacheSet(fileCache, path, { rawText, values }, FILE_CACHE_MAX);
  return values;
}

/** One layer's text, parsed as `readConfigFile` parses a file; `path` names it in errors. */
export function parseConfigText(
  text: string,
  path: string,
): Record<string, unknown> {
  const key = `${path}\0${text}`;
  const hit = textCache.get(key);
  if (hit !== undefined) {
    cacheSet(textCache, key, hit, LAYERED_CACHE_MAX);
    return hit;
  }
  let parsed: unknown;
  try {
    parsed = load(text);
  } catch (err) {
    throw parseError(path, err);
  }
  const values = checkedConfig(parsed, path);
  cacheSet(textCache, key, values, LAYERED_CACHE_MAX);
  return values;
}

function parseError(path: string, err: unknown): Error {
  return new Error(
    `Jig configuration could not be parsed: ${path}: ${err instanceof Error ? err.message : String(err)}`,
  );
}

/** A parsed layer as a mapping: empty when there is nothing, else checked. */
function checkedConfig(parsed: unknown, path: string): Record<string, unknown> {
  if (parsed === null || parsed === undefined) return {};
  if (!isMapping(parsed))
    throw new Error(`Jig configuration must be a mapping: ${path}`);
  checkShape(parsed, path);
  return parsed;
}

/**
 * The value at a field, or `undefined`: a dotted field (see `parseField`) or
 * its segments.
 */
export function valueAt(
  values: Record<string, unknown>,
  field: string | readonly string[],
): unknown {
  let current: unknown = values;
  for (const key of toPath(field)) {
    if (!isMapping(current) || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  return current;
}

let repositoryOnlyPaths: ReadonlyArray<readonly [string, string[]]> | undefined;

function refuseRepositoryOnly(
  values: Record<string, unknown>,
  path: string,
): void {
  repositoryOnlyPaths ??= REPOSITORY_ONLY_FIELDS.map(
    (field) => [field, parseField(field)] as const,
  );
  for (const [field, segments] of repositoryOnlyPaths)
    if (valueAt(values, segments) !== undefined)
      throw new Error(
        `${field} describes one repository, so ${path} cannot set it: set it in the repository's ${OVERLAY_RELPATH}`,
      );
}

/**
 * The section above `field` that `values` holds as something other than a
 * mapping, written as a field; `undefined` when there is none. Such a value
 * replaces a lower layer's whole section (`mergeLayers`), so an empty
 * `drive:` removes what the user file holds under it.
 */
function replacedSection(
  values: Record<string, unknown>,
  field: string,
): string | undefined {
  const path = toPath(field);
  let current = values;
  for (const [i, key] of path.slice(0, -1).entries()) {
    if (!Object.hasOwn(current, key)) return undefined;
    const next = current[key];
    if (!isMapping(next)) return formatField(path.slice(0, i + 1));
    current = next;
  }
  return undefined;
}

/**
 * Refuse a repository layer that sets a field only the host may: whatever its
 * value, an empty list or a `null` included. A section above it that holds
 * something other than a mapping (an empty `issue_tracker:` included) is
 * refused only where the user file sets anything under that section, since
 * only there would it cancel what the host chose; the environment layer sits above the
 * repository's, so nothing there is cancelled.
 */
function refuseUserOnly(
  repository: Record<string, unknown>,
  repositoryPath: string,
  user: Record<string, unknown> | null,
  userPath: string,
): void {
  for (const [field, why] of Object.entries(USER_ONLY)) {
    if (valueAt(repository, field) !== undefined)
      throw new ConfigFieldError(
        `${field} ${why}, so ${repositoryPath} cannot set it: set it in ${userPath}`,
      );
    const section = replacedSection(repository, field);
    if (
      section !== undefined &&
      user !== null &&
      valueAt(user, section) !== undefined
    )
      throw new ConfigFieldError(
        `${field} ${why}, and ${repositoryPath} holds ${section} as something other than a mapping, which would replace the host's whole section: remove ${section} or give it fields`,
      );
  }
}

/**
 * An environment variable's value. A list or mapping in YAML flow form
 * (`[a, b]`, `{k: v}`), `true`, `false`, `null` and decimal numbers
 * (`400`, `+400`, `-0.5`, `.5`, `1e3`) take their YAML type, and a value in quotes (`"true"`, `'1.10'`) is the text inside them;
 * anything else is text as written, so a command such as
 * `bun run gates: all` is not misread as a mapping. A value that takes the
 * wrong type for its field is refused by the field's own check, which names
 * the variable; quoting it keeps it text.
 */
function environmentValue(name: string, raw: string): unknown {
  const text = raw.trim();
  const quoted = /^(?:"[\s\S]*"|'[\s\S]*')$/.test(text);
  const typed =
    quoted ||
    text.startsWith("[") ||
    text.startsWith("{") ||
    /^(?:true|false|null|[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?)$/.test(
      text,
    );
  if (!typed) return raw;
  let value: unknown;
  try {
    value = load(text);
  } catch (err) {
    throw new Error(
      `${name} could not be parsed: ${err instanceof Error ? err.message : String(err)}; quote the value to keep it text`,
    );
  }
  if (quoted && typeof value !== "string")
    throw new Error(
      `${name} must be one quoted text value: put quotes around the whole value`,
    );
  checkShape(value, name);
  return value;
}

/** The lowercased levels a `JIG__<SECTION>__<FIELD>` variable names. */
function environmentKeys(name: string): string[] {
  const keys = name.slice(ENV_PREFIX.length).toLowerCase().split("__");
  if (keys.some((key) => !/^[a-z0-9_]+$/.test(key)))
    throw new Error(
      `${name} is not a configuration field: write JIG__<SECTION>__<FIELD>, levels separated by two underscores`,
    );
  return keys;
}

/**
 * Each variable sets its field whole, so one that names a field inside
 * another's (or the same field, in other letter case) is refused whatever
 * the other's value is.
 */
function refuseOverlap(
  name: string,
  field: string,
  variables: Record<string, string>,
): void {
  for (const [set, other] of Object.entries(variables))
    if (
      set === field ||
      set.startsWith(`${field}.`) ||
      field.startsWith(`${set}.`)
    )
      throw new Error(
        `${name} and ${other} both set ${set.length < field.length ? set : field}: set a value or the fields inside it, not both`,
      );
}

/** Set `value` at `keys` in `values`, creating the mappings on the way. */
function setAt(
  values: Record<string, unknown>,
  keys: readonly string[],
  value: unknown,
): void {
  let target = values;
  for (const key of keys.slice(0, -1)) {
    if (!Object.hasOwn(target, key)) target[key] = {};
    target = target[key] as Record<string, unknown>;
  }
  target[keys[keys.length - 1] as string] = value;
}

/**
 * The environment layer: every nonempty `JIG__<SECTION>__<FIELD>` variable,
 * the levels lowercased (`JIG__ISSUE_TRACKER__TEAM` sets
 * `issue_tracker.team`). `null` when no such variable is set.
 */
export function environmentLayer(env: Env = process.env): ConfigLayer | null {
  const values: Record<string, unknown> = {};
  const variables: Record<string, string> = {};
  const names = Object.keys(env)
    .filter((name) => name.startsWith(ENV_PREFIX))
    .sort();
  for (const name of names) {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") continue;
    const keys = environmentKeys(name);
    const field = keys.join(".");
    refuseOverlap(name, field, variables);
    setAt(values, keys, environmentValue(name, raw));
    variables[field] = name;
  }
  if (Object.keys(variables).length === 0) return null;
  // Each variable passed on its own; the layer they make is bounded too.
  checkShape(values, `the ${ENV_PREFIX}* environment variables together`);
  return { name: "environment", source: "environment", variables, values };
}

/** `higher` laid over `lower`: mappings merge, anything else replaces. */
export function mergeLayers(
  lower: Record<string, unknown>,
  higher: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...lower };
  for (const [key, value] of Object.entries(higher)) {
    const below = merged[key];
    merged[key] =
      isMapping(below) && isMapping(value) ? mergeLayers(below, value) : value;
  }
  return merged;
}

function envLayerKey(env: Env): string {
  const keys = Object.keys(env)
    .filter((name) => name.startsWith(ENV_PREFIX) && env[name] !== undefined)
    .sort((left, right) => left.localeCompare(right));
  if (keys.length === 0) return "";
  return keys.map((name) => `${name}=${env[name]}`).join("\0");
}

/** A repository layer already read and parsed from an immutable snapshot. */
export interface RepositoryConfigSnapshot {
  values: Record<string, unknown>;
  source: string;
}

/**
 * Read and merge every layer. A caller can supply the repository layer as
 * text, an already parsed snapshot, or null when the file is absent.
 */
export function loadLayeredConfig(
  root: string,
  env: Env = process.env,
  repositoryInput?: string | RepositoryConfigSnapshot | null,
): LayeredConfig {
  const userPath = userConfigPath(env);
  const user = userLayerEnabled(env) ? readConfigFile(userPath) : null;
  const snapshot = typeof repositoryInput === "object" ? repositoryInput : null;
  const repositoryPath = snapshot?.source ?? repositoryConfigPath(root, env);
  const repository =
    repositoryInput === undefined
      ? readConfigFile(repositoryPath)
      : typeof repositoryInput === "string"
        ? parseConfigText(repositoryInput, repositoryPath)
        : (snapshot?.values ?? null);
  const cacheKey = `${user === null ? "" : userPath}\0${repositoryPath}\0${envLayerKey(env)}`;
  const hit = layeredCache.get(cacheKey);
  if (hit !== undefined && hit.user === user && hit.repository === repository) {
    cacheSet(layeredCache, cacheKey, hit, LAYERED_CACHE_MAX);
    return hit.config;
  }
  const layers: ConfigLayer[] = [];
  if (user !== null) {
    refuseRepositoryOnly(user, userPath);
    layers.push({ name: "user", source: userPath, values: user });
  }
  if (repository !== null) {
    refuseUserOnly(repository, repositoryPath, user, userPath);
    layers.push({
      name: "repository",
      source: repositoryPath,
      values: repository,
    });
  }
  const environment = environmentLayer(env);
  if (environment !== null) layers.push(environment);
  const config: LayeredConfig = {
    values: layers.reduce<Record<string, unknown>>(
      (merged, layer) => mergeLayers(merged, layer.values),
      {},
    ),
    layers,
    repositoryPath,
    hasRepository: repository !== null,
  };
  cacheSet(
    layeredCache,
    cacheKey,
    { user, repository, config },
    LAYERED_CACHE_MAX,
  );
  return config;
}

/**
 * The highest layer that sets `field` (dotted, or its segments), or
 * `undefined` when none does. A layer sets a field when it holds a value at
 * it, or a non-mapping value at one of its parents.
 */
export function layerOf(
  config: LayeredConfig,
  field: string | readonly string[],
): ConfigLayer | undefined {
  const path = toPath(field);
  for (const layer of [...config.layers].reverse()) {
    let current: unknown = layer.values;
    for (const key of path) {
      if (!isMapping(current)) return layer;
      if (!Object.hasOwn(current, key)) {
        current = undefined;
        break;
      }
      current = current[key];
    }
    if (current !== undefined) return layer;
  }
  return undefined;
}

/**
 * Where `field`'s value came from, for a message: the file that set it, or
 * the environment variable; the repository's file when no layer sets it.
 */
export function sourceOf(
  config: LayeredConfig,
  field: string | readonly string[],
): string {
  // A field no layer sets (a message's path read short, at a key holding a
  // character a plain field cannot) is attributed through the deepest part
  // of it some layer does set.
  let path = toPath(field);
  let layer = layerOf(config, path);
  while (layer === undefined && path.length > 1) {
    path = path.slice(0, -1);
    layer = layerOf(config, path);
  }
  if (layer === undefined) return config.repositoryPath;
  if (layer.name !== "environment") return layer.source;
  const variables = layer.variables ?? {};
  // Environment fields are plain `a.b.c` paths (see `environmentLayer`).
  const dotted = path.join(".");
  const exact = variables[dotted];
  if (exact !== undefined) return `$${exact}`;
  const inside = Object.keys(variables)
    .filter(
      (set) => set.startsWith(`${dotted}.`) || dotted.startsWith(`${set}.`),
    )
    .map((set) => `$${variables[set]}`);
  return inside.length > 0 ? inside.join(", ") : "environment";
}

/**
 * The field a validation message is about, for finding the layer that set
 * it. The configuration's validators open each message with the field at
 * fault (`pull_requests.size_budget must be …`, `decide.policy_files[0]
 * must be …`), a key written as `formatField` writes it; that leading field,
 * list positions dropped, when it lies inside one of `sections`, else the
 * first section.
 */
export function fieldInMessage(
  message: string,
  sections: string | readonly string[],
): string {
  const within = typeof sections === "string" ? [sections] : sections;
  const match =
    /^([A-Za-z0-9_-]+(?:\.(?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*")|\[\d+\])*)/.exec(
      message,
    );
  // List positions go; a quoted key is kept verbatim, brackets and all.
  const field = match?.[1]?.replace(/"(?:[^"\\]|\\.)*"|\[\d+\]/g, (token) =>
    token.startsWith('"') ? token : "",
  );
  return field !== undefined &&
    within.some(
      (section) => field === section || field.startsWith(`${section}.`),
    )
    ? field
    : (within[0] as string);
}

/**
 * A key that changes whenever any layer could have: each file's path, size
 * and modification time, and the environment layer's variables. For callers
 * that cache the merged values across many reads.
 */
export function layersFingerprint(
  root: string,
  env: Env = process.env,
): string {
  const stamp = (path: string): string => {
    try {
      const st = statSync(path, { bigint: true });
      return `${path}\0${st.dev}\0${st.ino}\0${st.size}\0${st.mtimeNs}\0${st.ctimeNs}`;
    } catch (err) {
      if (errnoCode(err) !== "ENOENT")
        swallow(err, "config layer stat failed; treating as absent");
      return `${path}\0absent`;
    }
  };
  const variables = Object.keys(env)
    .filter((name) => name.startsWith(ENV_PREFIX))
    .sort()
    .map((name) => `${name}=${env[name]}`);
  return [
    `${USER_LAYER_SWITCH}=${env[USER_LAYER_SWITCH] ?? ""}`,
    stamp(userConfigPath(env)),
    stamp(repositoryConfigPath(root, env)),
    ...variables,
  ].join("\n");
}
