// The `changelog:` section of a repository's `.config/jig.yaml`: what turns
// the skill on and what it enforces. Every field describes one repository, so
// the section is read from the repository's own file only: a user file or an
// environment variable that sets any of it is refused, never merged, or a
// person's own settings could switch the skill on, or weaken what it
// enforces, in a repository that never adopted it.
import {
  type ProductConfig,
  type ResolvedProduct,
  SINGLE_PRODUCT_ONLY_KEYS,
  parseProductsSection,
  resolveProducts,
} from "./products.ts";
import { ChangelogError, ConfigurationError } from "./errors.ts";
import { posix } from "node:path";
import {
  isMapping,
  OVERLAY_RELPATH,
  parseField,
  sourceOf,
  valueAt,
} from "../config-layers.ts";
import { layeredConfig } from "../consumer.ts";
import { load } from "../yaml.ts";
import {
  detectFormat,
  FORMAT_IDS,
  type Format,
  type FormatId,
  formatOf,
} from "./formats.ts";
import { fileAt, type NotesConfig, workingTree } from "./notes-dir.ts";
import {
  type FileReader,
  isVersionFile,
  resolveVersionSource,
  type VersionFile,
  type VersionSource,
} from "./versions.ts";

/** A version placeholder: `from` is replaced by `to`, with `{version}` filled in, in the files matched. */
export interface Placeholder {
  /** Globs relative to the root. */
  files: string[];
  /** The placeholder as written, on one line, such as `since: next`. */
  from: string;
  /** What replaces it; `{version}` stands for the released version. */
  to: string;
}

export interface ChangelogConfig {
  file: string;
  /** Null: detected from the file. */
  format: FormatId | null;
  notesDir: string;
  /** Null: derived from the repository's own manifests. */
  version: VersionSource | null;
  releasePaths: string[];
  notePaths: string[];
  placeholders: Placeholder[];
  /** A command the release step runs after it moves the version; null: none. */
  afterVersion: string | null;
  /** Null: `write`, and `wait` when releases go through a pull request. */
  unreleased: "write" | "wait" | null;
  authors: boolean;
  tagPrefix: string;
  release: {
    push: "direct" | "pull-request";
    branch: string;
    rerunFailedGates: number;
    /** Who creates a release's tag: the workflow's tag job, or a person. */
    taggedBy: "workflow" | "person";
  };
  /** Whether a breaking entry must declare a consumer action (consumer-actions.ts). */
  consumerActions: boolean;
  /** Where the release step derives the consumer-actions record; null: no record. */
  consumerActionsRecord: string | null;
  /** Multi-product configurations when `changelog.products` is set; omitted in single-product mode. */
  products?: ProductConfig[];
}

/** Every field of the section, as the schema and CONFIGURATION.md list them. */
export const FIELDS = [
  "file",
  "format",
  "notes_dir",
  "version",
  "products",
  "release_paths",
  "note_paths",
  "placeholders",
  "after_version",
  "unreleased",
  "authors",
  "tag_prefix",
  "release.push",
  "release.branch",
  "release.rerun_failed_gates",
  "release.tagged_by",
  "consumer_actions",
  "consumer_actions_record",
] as const;

export const DEFAULTS = {
  notesDir: "changes",
  authors: true,
  tagPrefix: "v",
  push: "direct",
  branch: "changelog-release",
  rerunFailedGates: 1,
  taggedBy: "workflow",
  consumerActions: false,
} as const;

const WORKFLOWS = ".github/workflows/";

/** A repository-relative path: not absolute, with no `..` segment. */
function relative(field: string, value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\\"))
    throw new ChangelogError(
      `${field} must be a path relative to the repository root`,
    );
  const path = value.replace(/^\.\//, "");
  if (path.startsWith("/") || path.split("/").includes(".."))
    throw new ChangelogError(
      `${field} must stay inside the repository: not absolute, with no .. segment`,
    );
  return path;
}

/**
 * A file or a folder below the repository root: `relative`, normalised, and
 * neither the root itself (`.`, `./`) nor, for a file, a folder path.
 */
function place(field: string, value: unknown, what: "file" | "folder"): string {
  const path = relative(field, value);
  const normal = posix.normalize(path).replace(/\/+$/, "");
  if (!normal || normal === "." || (what === "file" && path.endsWith("/")))
    throw new ChangelogError(
      what === "file"
        ? `${field} must name a file below the repository root, not a folder`
        : `${field} must name a folder below the repository root, not the root itself`,
    );
  return normal;
}

function stringList(field: string, value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.some((v) => typeof v !== "string" || !v.trim())
  )
    throw new ChangelogError(`${field} must be a list of nonempty strings`);
  return value as string[];
}

function pathList(field: string, value: unknown): string[] {
  return stringList(field, value).map((v, i) => relative(`${field}[${i}]`, v));
}

/** Whether a glob could match a workflow file, which the release's token may not write. */
function reachesWorkflows(pattern: string): boolean {
  if (`${pattern}/`.startsWith(WORKFLOWS) || pattern.startsWith(WORKFLOWS))
    return true;
  const glob = new Bun.Glob(pattern);
  return ["x.yml", "x.yaml", "sub/x.yml"].some((name) =>
    glob.match(`${WORKFLOWS}${name}`),
  );
}

/** Refuses a key of mapping `at` that is not one of `allowed`. */
function onlyKeys(
  at: string,
  entry: Record<string, unknown>,
  allowed: readonly string[],
): void {
  for (const key of Object.keys(entry))
    if (!allowed.includes(key))
      throw new ChangelogError(
        `${at} has unknown key ${key} (${allowed.join(", ")})`,
      );
}

function placeholder(entry: unknown, at: string): Placeholder {
  if (!isMapping(entry)) throw new ChangelogError(`${at} must be a mapping`);
  onlyKeys(at, entry, ["files", "from", "to"]);
  const files = pathList(`${at}.files`, entry.files);
  if (!files.length) throw new ChangelogError(`${at}.files must name a file`);
  for (const pattern of files)
    if (reachesWorkflows(pattern))
      throw new ChangelogError(
        `${at}.files: ${pattern} could match a workflow under ${WORKFLOWS}, which the release may not change: name the files that hold the placeholder`,
      );
  const { from, to } = entry;
  if (typeof from !== "string" || !from.trim() || from.includes("\n"))
    throw new ChangelogError(`${at}.from must be one line of text`);
  if (typeof to !== "string" || to.includes("\n") || !to.includes("{version}"))
    throw new ChangelogError(`${at}.to must be one line holding {version}`);
  return { files, from, to };
}

function placeholders(
  value: unknown,
  field = "changelog.placeholders",
): Placeholder[] {
  if (!Array.isArray(value))
    throw new ChangelogError(`${field} must be a list`);
  return value.map((entry: unknown, i) => placeholder(entry, `${field}[${i}]`));
}

function versionFile(entry: unknown, at: string): VersionFile {
  if (!isMapping(entry)) throw new ChangelogError(`${at} must be a mapping`);
  onlyKeys(at, entry, ["path", "key"]);
  const path = place(`${at}.path`, entry.path, "file");
  if (!isVersionFile(path))
    throw new ChangelogError(
      `${at}.path: ${path} is not a kind of file a version is kept in (JSON, TOML, YAML or a plain VERSION file)`,
    );
  if (/^version(\.txt)?$/i.test(path.split("/").at(-1) ?? "")) {
    if (entry.key !== undefined)
      throw new ChangelogError(
        `${at}.key is for a file with keys; ${path} holds the version alone`,
      );
    return { path, key: "" };
  }
  if (typeof entry.key !== "string" || !entry.key.trim())
    throw new ChangelogError(
      `${at}.key must name the key that holds the version`,
    );
  try {
    parseField(entry.key);
  } catch (error) {
    throw new ChangelogError(
      `${at}.key is not a key path such as project.version`,
      {
        cause: error,
      },
    );
  }
  return { path, key: entry.key };
}

function versionSetting(
  value: unknown,
  field = "changelog.version",
): VersionSource {
  if (!isMapping(value)) throw new ChangelogError(`${field} must be a mapping`);
  onlyKeys(field, value, ["files", "tags"]);
  if ((value.files === undefined) === (value.tags === undefined))
    throw new ChangelogError(`${field} sets files or tags, one of them`);
  if (value.tags !== undefined) {
    if (value.tags !== true)
      throw new ChangelogError(`${field}.tags must be true`);
    return { kind: "tags" };
  }
  if (!Array.isArray(value.files) || !value.files.length)
    throw new ChangelogError(`${field}.files must list at least one file`);
  const files = value.files.map((entry: unknown, i) =>
    versionFile(entry, `${field}.files[${i}]`),
  );
  const seen = new Set<string>();
  files.forEach((file, i) => {
    const id = JSON.stringify([
      file.path,
      file.key ? parseField(file.key) : [],
    ]);
    if (seen.has(id))
      throw new ChangelogError(
        `${field}.files[${i}] names ${file.path}${file.key ? ` ${file.key}` : ""} again: list each version once`,
      );
    seen.add(id);
  });
  return { kind: "files", files };
}

function oneOf<T extends string>(
  field: string,
  value: unknown,
  allowed: readonly T[],
): T {
  if (
    typeof value === "string" &&
    (allowed as readonly string[]).includes(value)
  )
    return value as T;
  throw new ChangelogError(`${field} must be one of ${allowed.join(", ")}`);
}

/** The `release` mapping: how the release reaches the integration branch. */
function releaseSetting(value: unknown): ChangelogConfig["release"] {
  if (value === undefined)
    return {
      push: DEFAULTS.push,
      branch: DEFAULTS.branch,
      rerunFailedGates: DEFAULTS.rerunFailedGates,
      taggedBy: DEFAULTS.taggedBy,
    };
  if (!isMapping(value))
    throw new ChangelogError("changelog.release must be a mapping");
  for (const key of Object.keys(value))
    if (!["push", "branch", "rerun_failed_gates", "tagged_by"].includes(key))
      throw new ChangelogError(
        `changelog.release.${key} is not a field (push, branch, rerun_failed_gates, tagged_by)`,
      );
  const rerunFailedGates =
    value.rerun_failed_gates ?? DEFAULTS.rerunFailedGates;
  if (
    typeof rerunFailedGates !== "number" ||
    !Number.isSafeInteger(rerunFailedGates) ||
    rerunFailedGates < 0
  )
    throw new ChangelogError(
      "changelog.release.rerun_failed_gates must be a nonnegative safe integer",
    );
  const branch = value.branch ?? DEFAULTS.branch;
  if (
    typeof branch !== "string" ||
    !/^[A-Za-z0-9._][A-Za-z0-9._/-]*$/.test(branch)
  )
    throw new ChangelogError("changelog.release.branch must be a branch name");
  return {
    push: oneOf("changelog.release.push", value.push ?? DEFAULTS.push, [
      "direct",
      "pull-request",
    ]),
    branch,
    rerunFailedGates,
    taggedBy: oneOf(
      "changelog.release.tagged_by",
      value.tagged_by ?? DEFAULTS.taggedBy,
      ["workflow", "person"],
    ),
  };
}

/** The `unreleased` setting; null when unset. */
function unreleasedSetting(
  value: unknown,
  release: ChangelogConfig["release"],
): ChangelogConfig["unreleased"] {
  if (value === undefined) return null;
  const unreleased = oneOf("changelog.unreleased", value, ["write", "wait"]);
  if (release.push === "pull-request" && unreleased === "write")
    throw new ChangelogError(
      "changelog.unreleased cannot be write when changelog.release.push is pull-request: a release pull request is opened only for a release, so a note without one waits",
    );
  return unreleased;
}

/** A field with a text value that `valid` accepts, or its default. */
function text(
  field: string,
  value: unknown,
  fallback: string,
  valid: RegExp,
  what: string,
): string {
  const given = value ?? fallback;
  if (typeof given !== "string" || !valid.test(given))
    throw new ChangelogError(`${field} must be ${what}`);
  return given;
}

function flag(field: string, value: unknown, fallback: boolean): boolean {
  const given = value ?? fallback;
  if (typeof given !== "boolean")
    throw new ChangelogError(`${field} must be true or false`);
  return given;
}

/** Refuses a key of the section that is not one of its fields. */
function refuseUnknownKeys(section: Record<string, unknown>): void {
  const singleProduct =
    section.file !== undefined && section.products === undefined;
  const listed = singleProduct
    ? FIELDS.filter((f) => f !== "products")
    : FIELDS;
  const known = [...listed.filter((f) => !f.startsWith("release.")), "release"];
  for (const key of Object.keys(section))
    if (!known.includes(key))
      throw new ChangelogError(
        `changelog.${key} is not a changelog field (${listed.join(", ")})`,
      );
}

/** The consumer-actions record's path; null when unset. Never a workflow, which the release may not write. */
function recordSetting(
  value: unknown,
  field = "changelog.consumer_actions_record",
): string | null {
  if (value === undefined || value === null) return null;
  const path = place(field, value, "file");
  if (reachesWorkflows(path))
    throw new ChangelogError(
      `${field}: ${path} is a workflow under ${WORKFLOWS}, which the release may not change`,
    );
  return path;
}

/** The `after_version` command; null when unset. */
function commandSetting(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value.trim())
    throw new ChangelogError("changelog.after_version must be a command");
  return value;
}

function parseMultiProductConfig(
  section: Record<string, unknown>,
  shared: {
    format: FormatId | null;
    notesDir: string;
    afterVersion: string | null;
    unreleased: "write" | "wait" | null;
    authors: boolean;
    consumerActions: boolean;
    release: ChangelogConfig["release"];
  },
): ChangelogConfig {
  for (const key of SINGLE_PRODUCT_ONLY_KEYS) {
    if (section[key] !== undefined)
      throw new ChangelogError(
        `changelog.${key} cannot be set beside changelog.products: set it on each product under changelog.products`,
      );
  }
  const products = parseProductsSection(section.products, shared, {
    place,
    pathList,
    placeholders,
    versionSetting,
    oneOf,
    text,
    flag,
    recordSetting,
    onlyKeys,
  });
  return {
    file: products[0]?.file ?? "",
    format: shared.format,
    notesDir: shared.notesDir,
    version: null,
    releasePaths: [],
    notePaths: [],
    placeholders: [],
    afterVersion: shared.afterVersion,
    unreleased: shared.unreleased,
    authors: shared.authors,
    tagPrefix: products[0]?.tagPrefix ?? DEFAULTS.tagPrefix,
    release: shared.release,
    consumerActions: shared.consumerActions,
    consumerActionsRecord: null,
    products,
  };
}

/**
 * The section as a configuration, validated; null when it does not set
 * `file`, which is what turns the skill on. A message opens with the field
 * at fault, so the reader can name where it was set.
 */
export function parseChangelogSection(
  section: unknown,
): ChangelogConfig | null {
  if (section === undefined || section === null) return null;
  if (!isMapping(section))
    throw new ChangelogError("changelog must be a mapping");
  refuseUnknownKeys(section);
  const release = releaseSetting(section.release);
  const shared = {
    format:
      section.format === undefined
        ? null
        : oneOf("changelog.format", section.format, FORMAT_IDS),
    notesDir: place(
      "changelog.notes_dir",
      section.notes_dir ?? DEFAULTS.notesDir,
      "folder",
    ),
    afterVersion: commandSetting(section.after_version),
    unreleased: unreleasedSetting(section.unreleased, release),
    authors: flag("changelog.authors", section.authors, DEFAULTS.authors),
    consumerActions: flag(
      "changelog.consumer_actions",
      section.consumer_actions,
      DEFAULTS.consumerActions,
    ),
    release,
  };
  if (section.products !== undefined && section.products !== null)
    return parseMultiProductConfig(section, shared);
  const config: ChangelogConfig = {
    file: "",
    format: shared.format,
    notesDir: shared.notesDir,
    version:
      section.version === undefined ? null : versionSetting(section.version),
    releasePaths: pathList(
      "changelog.release_paths",
      section.release_paths ?? [],
    ),
    notePaths: pathList("changelog.note_paths", section.note_paths ?? []),
    placeholders: placeholders(section.placeholders ?? []),
    afterVersion: shared.afterVersion,
    unreleased: shared.unreleased,
    authors: shared.authors,
    tagPrefix: text(
      "changelog.tag_prefix",
      section.tag_prefix,
      DEFAULTS.tagPrefix,
      /^[A-Za-z0-9._/-]*$/,
      "text a tag name may start with",
    ),
    release,
    consumerActions: shared.consumerActions,
    consumerActionsRecord: recordSetting(section.consumer_actions_record),
  };
  if (section.file === undefined) return null;
  config.file = place("changelog.file", section.file, "file");
  return config;
}

/** The fields under `changelog` that `values` sets, dotted. */
function setFields(values: unknown): string[] {
  if (!isMapping(values)) return ["changelog"];
  return Object.entries(values).flatMap(([key, value]) =>
    key === "release" && isMapping(value)
      ? Object.keys(value).map((k) => `changelog.release.${k}`)
      : [`changelog.${key}`],
  );
}

/**
 * The repository's configuration for the skill, read from the repository
 * layer of its configuration alone; null when it does not set
 * `changelog.file`, so the skill is off. Throws when any other layer sets a
 * field of the section, and when the section is invalid, naming the file or
 * variable at fault.
 */
export function loadChangelogConfig(
  root: string,
  env: Record<string, string | undefined> = process.env,
): ChangelogConfig | null {
  // JIG_OVERLAY names another file for the other skills; this one reads the
  // repository's own, or a variable could turn it on or swap its section.
  const layers = layeredConfig(root, { ...env, JIG_OVERLAY: undefined });
  for (const layer of layers.layers) {
    if (layer.name === "repository") continue;
    const set = valueAt(layer.values, "changelog");
    if (set === undefined) continue;
    const sources = [
      ...new Set(setFields(set).map((field) => sourceOf(layers, field))),
    ];
    throw new ChangelogError(
      `the changelog fields are read from the repository's own ${OVERLAY_RELPATH} only, but ${sources.join(", ")} sets one: a person's settings or an environment variable must not turn the skill on, or change what it enforces, in a repository that did not adopt it. Move it into the repository's file, or remove it`,
    );
  }
  const repository = layers.layers.find((l) => l.name === "repository");
  try {
    return parseChangelogSection(repository?.values.changelog);
  } catch (error) {
    throw new ChangelogError(
      `${error instanceof Error ? error.message : String(error)}: ${layers.repositoryPath}`,
    );
  }
}

/**
 * The configuration the revision `base` holds (its `.config/jig.yaml`); null
 * when it has no file or no `changelog.file`. Throws when what it holds is
 * invalid.
 */
export function configAtBase(
  root: string,
  base: string,
): ChangelogConfig | null {
  return overlayAt(root, base, (parsed) =>
    parsed === null ? null : parseChangelogSection(parsed.changelog),
  );
}

/**
 * What `read` makes of the repository's own `.config/jig.yaml` at the
 * revision `rev`, given as a mapping, or null when the revision has no such
 * file or it holds no mapping. The other layers (a person's file, the
 * environment) are not read: a revision's configuration is what the
 * repository committed. Throws a `ConfigurationError`, naming the file and
 * revision, when the file is not YAML or `read` refuses it.
 */
export function overlayAt<T>(
  root: string,
  rev: string,
  read: (parsed: Record<string, unknown> | null) => T,
): T {
  const text = fileAt(root, rev, OVERLAY_RELPATH);
  try {
    const parsed = text === null ? null : load(text);
    return read(isMapping(parsed) ? parsed : null);
  } catch (error) {
    throw new ConfigurationError(
      `${error instanceof Error ? error.message : String(error)}: ${OVERLAY_RELPATH} at ${rev}`,
    );
  }
}

/** What differs between two configurations, one `field: before → after` per change. */
export function changes(
  before: ChangelogConfig,
  after: ChangelogConfig,
): string[] {
  const out: string[] = [];
  const show = (v: unknown) => JSON.stringify(v) ?? "unset";
  const compare = (field: string, a: unknown, b: unknown) => {
    if (show(a) !== show(b))
      out.push(`changelog.${field}: ${show(a)} → ${show(b)}`);
  };
  compare("file", before.file, after.file);
  compare("format", before.format, after.format);
  compare("notes_dir", before.notesDir, after.notesDir);
  compare("version", before.version, after.version);
  compare("release_paths", before.releasePaths, after.releasePaths);
  compare("note_paths", before.notePaths, after.notePaths);
  compare("placeholders", before.placeholders, after.placeholders);
  compare("after_version", before.afterVersion, after.afterVersion);
  compare("unreleased", before.unreleased, after.unreleased);
  compare("authors", before.authors, after.authors);
  compare("tag_prefix", before.tagPrefix, after.tagPrefix);
  compare("release.push", before.release.push, after.release.push);
  compare("release.branch", before.release.branch, after.release.branch);
  compare(
    "release.rerun_failed_gates",
    before.release.rerunFailedGates,
    after.release.rerunFailedGates,
  );
  compare("release.tagged_by", before.release.taggedBy, after.release.taggedBy);
  compare("consumer_actions", before.consumerActions, after.consumerActions);
  compare(
    "consumer_actions_record",
    before.consumerActionsRecord,
    after.consumerActionsRecord,
  );
  compare("products", before.products, after.products);
  return out;
}

/** A configuration with everything the commands need that the files decide. */
export interface Resolved extends NotesConfig {
  config: ChangelogConfig;
  /** Whether a note without a release is written under Unreleased at once, or waits. */
  unreleased: "write" | "wait";
  /** Resolved products when `changelog.products` is configured; undefined in single-product mode. */
  products?: ResolvedProduct[];
}

/**
 * A placeholder's globs may not reach a file the release writes itself (the
 * changelog, a version file or the consumer-actions record): its text would be
 * computed twice. Nor may the record be the changelog or a version file.
 */
function refuseWrittenPlaceholders(
  config: ChangelogConfig,
  version: VersionSource,
): void {
  const versionFiles =
    version.kind === "files" ? version.files.map((f) => f.path) : [];
  const record = config.consumerActionsRecord;
  if (record !== null && [config.file, ...versionFiles].includes(record))
    throw new ChangelogError(
      `changelog.consumer_actions_record: ${record} is a file the release writes as the changelog or a version file; name a file of its own`,
    );
  if (
    record !== null &&
    (record === OVERLAY_RELPATH ||
      record === ".git" ||
      record.startsWith(".git/") ||
      posix.dirname(record) === config.notesDir)
  )
    throw new ChangelogError(
      `changelog.consumer_actions_record: ${record} is the configuration, repository metadata or a place the release reads change notes from; name a file of its own`,
    );
  const written = [
    config.file,
    ...versionFiles,
    ...(record === null ? [] : [record]),
  ];
  for (const { files } of config.placeholders)
    for (const pattern of files) {
      const glob = new Bun.Glob(pattern);
      const claimed = written.find((path) => glob.match(path));
      if (claimed)
        throw new ChangelogError(
          `changelog.placeholders: ${pattern} matches ${claimed}, which the release writes itself: name the other files that hold the placeholder`,
        );
    }
}

/**
 * The configuration resolved against the repository as `read` sees it: the
 * format (set, or detected from the changelog), the version source (set, or
 * derived from the manifests) and when a note without a release is written.
 * Throws, naming the field to set, where the repository does not say.
 */
export function resolve(
  root: string,
  config: ChangelogConfig,
  read: FileReader,
): Resolved {
  if (config.products !== undefined) {
    const products = resolveProducts(root, config, read);
    const first = products[0];
    if (!first)
      throw new ChangelogError(
        "changelog.products must list at least one product",
      );
    return {
      root,
      config,
      notes: config.notesDir,
      changelog: first.changelog,
      format: first.format,
      version: first.version,
      tagPrefix: first.tagPrefix,
      unreleased: first.unreleased,
      products,
    };
  }
  const text = read(config.file);
  if (text === null)
    throw new ChangelogError(
      `changelog.file: ${config.file} does not exist: create it, or point the field at the changelog`,
    );
  let format: Format | null;
  if (config.format !== null) format = formatOf(config.format);
  else format = detectFormat(text);
  if (format === null)
    throw new ChangelogError(
      `${config.file} does not say which format it is in (an ## [Unreleased] heading or a link to keepachangelog.com is Keep a Changelog; a link to common-changelog.org is Common Changelog): set changelog.format to ${FORMAT_IDS.join(" or ")}`,
    );
  if (config.consumerActionsRecord !== null && format.credits)
    throw new ChangelogError(
      `changelog.consumer_actions_record: the record is derived from the changelog's entries as the notes wrote them, and ${format.id} appends a reference and authors to each: leave the field out, or keep the changelog in keep-a-changelog`,
    );
  const pullRequest = config.release.push === "pull-request";
  const version = resolveVersionSource(config.version, read);
  refuseWrittenPlaceholders(config, version);
  return {
    root,
    config,
    notes: config.notesDir,
    changelog: config.file,
    format,
    version,
    tagPrefix: config.tagPrefix,
    unreleased: format.hasUnreleased
      ? (config.unreleased ?? (pullRequest ? "wait" : "write"))
      : "wait",
  };
}

/** The repository at `root` resolved from its working tree; null when the skill is off. */
export function loadResolved(
  root: string,
  env: Record<string, string | undefined> = process.env,
): Resolved | null {
  const config = loadChangelogConfig(root, env);
  return config === null ? null : resolve(root, config, workingTree(root));
}
