// Multi-product changelog support: product configuration, resolution,
// first-version bumping, path matching with exclusions, multi-product note
// front matter parsing, and rewriting notes that remain for held products.
import { posix } from "node:path";
import { isMapping, OVERLAY_RELPATH, parseField } from "../config-layers.ts";
import { load } from "../yaml.ts";
import type { Bump, ChangeNote } from "./change-notes.ts";
import type { ChangelogConfig, Placeholder } from "./config.ts";
import { readDeclaration } from "./consumer-actions.ts";
import { ChangelogError } from "./errors.ts";
import {
  detectFormat,
  FORMAT_IDS,
  type Format,
  type FormatId,
  formatOf,
} from "./formats.ts";
import type { NotesConfig } from "./notes-dir.ts";
import {
  compareVersions,
  type FileReader,
  type VersionSource,
} from "./versions.ts";

const BUMPS: readonly Bump[] = ["patch", "minor", "major"];
const PLAIN_VERSION = /^\d+\.\d+\.\d+$/;
const PRODUCT_NAME = /^[a-z][a-z0-9-]*$/;

const PRODUCT_KEYS = [
  "file",
  "format",
  "version",
  "first_version",
  "held",
  "release_paths",
  "exclude_paths",
  "note_paths",
  "placeholders",
  "unreleased",
  "authors",
  "tag_prefix",
  "consumer_actions",
  "consumer_actions_record",
] as const;

/** Top-level keys that belong to each product when `changelog.products` is set. */
export const SINGLE_PRODUCT_ONLY_KEYS = [
  "file",
  "version",
  "release_paths",
  "note_paths",
  "placeholders",
  "tag_prefix",
  "consumer_actions_record",
] as const;

export interface ProductConfig {
  name: string;
  file: string;
  format: FormatId | null;
  version: VersionSource;
  firstVersion: string | null;
  held: boolean;
  releasePaths: string[];
  excludePaths: string[];
  notePaths: string[];
  placeholders: Placeholder[];
  unreleased: "write" | "wait" | null;
  authors: boolean;
  tagPrefix: string;
  consumerActions: boolean;
  consumerActionsRecord: string | null;
}

export interface ResolvedProduct extends NotesConfig {
  name: string;
  product: ProductConfig;
  firstVersion: string | null;
  held: boolean;
  unreleased: "write" | "wait";
}

export interface ProductParseHelpers {
  place: (field: string, value: unknown, what: "file" | "folder") => string;
  pathList: (field: string, value: unknown) => string[];
  placeholders: (value: unknown, field: string) => Placeholder[];
  versionSetting: (value: unknown, field: string) => VersionSource;
  oneOf: <T extends string>(
    field: string,
    value: unknown,
    allowed: readonly T[],
  ) => T;
  text: (
    field: string,
    value: unknown,
    fallback: string,
    valid: RegExp,
    what: string,
  ) => string;
  flag: (field: string, value: unknown, fallback: boolean) => boolean;
  recordSetting: (value: unknown, field: string) => string | null;
  onlyKeys: (
    at: string,
    entry: Record<string, unknown>,
    allowed: readonly string[],
  ) => void;
}

/** Validate an optional `first_version` field (plain major.minor.patch). */
function parseFirstVersion(field: string, value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !PLAIN_VERSION.test(value))
    throw new ChangelogError(
      `${field} must be a plain major.minor.patch version such as 0.500.0`,
    );
  return value;
}

/** Parse and validate `changelog.products`. */
export interface SharedProductDefaults {
  format: FormatId | null;
  unreleased: "write" | "wait" | null;
  authors: boolean;
  consumerActions: boolean;
  release: ChangelogConfig["release"];
}

interface SeenProductValues {
  files: Set<string>;
  prefixes: Set<string>;
  records: Set<string>;
  versionFiles: Set<string>;
}

function parseProductUnreleased(
  at: string,
  rawUnreleased: unknown,
  shared: SharedProductDefaults,
  h: ProductParseHelpers,
): "write" | "wait" | null {
  if (rawUnreleased === undefined) return shared.unreleased;
  const unreleased = h.oneOf(`${at}.unreleased`, rawUnreleased, [
    "write",
    "wait",
  ]);
  if (shared.release.push === "pull-request" && unreleased === "write")
    throw new ChangelogError(
      `${at}.unreleased cannot be write when changelog.release.push is pull-request`,
    );
  return unreleased;
}

function registerProductVersionFiles(
  at: string,
  version: VersionSource,
  seenVersionFiles: Set<string>,
): void {
  if (version.kind !== "files") return;
  for (const vf of version.files) {
    const id = JSON.stringify([vf.path, vf.key ? parseField(vf.key) : []]);
    if (seenVersionFiles.has(id))
      throw new ChangelogError(
        `${at}.version: ${vf.path}${vf.key ? ` ${vf.key}` : ""} is already owned by another product`,
      );
    seenVersionFiles.add(id);
  }
}

function parseSingleProduct(
  name: string,
  raw: unknown,
  shared: SharedProductDefaults,
  seen: SeenProductValues,
  h: ProductParseHelpers,
): ProductConfig {
  const at = `changelog.products.${name}`;
  if (!PRODUCT_NAME.test(name))
    throw new ChangelogError(
      `${at}: product name must match ${PRODUCT_NAME.source}`,
    );
  if (!isMapping(raw)) throw new ChangelogError(`${at} must be a mapping`);
  h.onlyKeys(at, raw, PRODUCT_KEYS);
  if (raw.file === undefined)
    throw new ChangelogError(`${at}.file is required`);
  const file = h.place(`${at}.file`, raw.file, "file");
  if (seen.files.has(file))
    throw new ChangelogError(
      `${at}.file: ${file} is already used by another product`,
    );
  seen.files.add(file);

  if (raw.tag_prefix === undefined)
    throw new ChangelogError(`${at}.tag_prefix is required`);
  const tagPrefix = h.text(
    `${at}.tag_prefix`,
    raw.tag_prefix,
    "",
    /^[A-Za-z0-9._/-]+$/,
    "nonempty text a tag name may start with",
  );
  if (seen.prefixes.has(tagPrefix))
    throw new ChangelogError(
      `${at}.tag_prefix: ${tagPrefix} is already used by another product`,
    );
  seen.prefixes.add(tagPrefix);

  const version: VersionSource =
    raw.version === undefined
      ? { kind: "tags" }
      : h.versionSetting(raw.version, `${at}.version`);
  registerProductVersionFiles(at, version, seen.versionFiles);

  const format =
    raw.format === undefined
      ? shared.format
      : h.oneOf(`${at}.format`, raw.format, FORMAT_IDS);
  const unreleased = parseProductUnreleased(at, raw.unreleased, shared, h);
  const record = h.recordSetting(
    raw.consumer_actions_record,
    `${at}.consumer_actions_record`,
  );
  if (record !== null) {
    if (seen.records.has(record))
      throw new ChangelogError(
        `${at}.consumer_actions_record: ${record} is already used by another product`,
      );
    seen.records.add(record);
  }
  return {
    name,
    file,
    format,
    version,
    firstVersion: parseFirstVersion(`${at}.first_version`, raw.first_version),
    held: h.flag(`${at}.held`, raw.held, false),
    releasePaths: h.pathList(`${at}.release_paths`, raw.release_paths ?? []),
    excludePaths: h.pathList(`${at}.exclude_paths`, raw.exclude_paths ?? []),
    notePaths: h.pathList(`${at}.note_paths`, raw.note_paths ?? []),
    placeholders: h.placeholders(raw.placeholders ?? [], `${at}.placeholders`),
    unreleased,
    authors: h.flag(`${at}.authors`, raw.authors, shared.authors),
    tagPrefix,
    consumerActions: h.flag(
      `${at}.consumer_actions`,
      raw.consumer_actions,
      shared.consumerActions,
    ),
    consumerActionsRecord: record,
  };
}

export function parseProductsSection(
  rawProducts: unknown,
  shared: SharedProductDefaults,
  h: ProductParseHelpers,
): ProductConfig[] {
  if (!isMapping(rawProducts) || !Object.keys(rawProducts).length)
    throw new ChangelogError(
      "changelog.products must be a non-empty mapping of product names to configurations",
    );
  const seen: SeenProductValues = {
    files: new Set<string>(),
    prefixes: new Set<string>(),
    records: new Set<string>(),
    versionFiles: new Set<string>(),
  };
  return Object.entries(rawProducts).map(([name, raw]) =>
    parseSingleProduct(name, raw, shared, seen, h),
  );
}

interface ProductPathSets {
  allChangelogs: Set<string>;
  allVersionFiles: Set<string>;
  seenRecords: Set<string>;
  allWritten: Set<string>;
}

function validateProductRecord(
  at: string,
  rec: string | null,
  notesDir: string,
  format: Format,
  sets: ProductPathSets,
): void {
  if (rec === null) return;
  if (format.credits)
    throw new ChangelogError(
      `${at}.consumer_actions_record is only supported with keep-a-changelog`,
    );
  const collides =
    sets.allChangelogs.has(rec) ||
    sets.allVersionFiles.has(rec) ||
    sets.seenRecords.has(rec) ||
    rec === OVERLAY_RELPATH ||
    rec === ".git" ||
    rec.startsWith(".git/") ||
    posix.dirname(rec) === notesDir;
  if (collides)
    throw new ChangelogError(
      `${at}.consumer_actions_record: ${rec} collides with a changelog, version file, another product's record, configuration, or notes directory`,
    );
  sets.seenRecords.add(rec);
}

function validateProductPlaceholders(
  at: string,
  placeholders: readonly Placeholder[],
  allWritten: ReadonlySet<string>,
): void {
  for (const { files } of placeholders)
    for (const pattern of files) {
      const glob = new Bun.Glob(pattern);
      const claimed = [...allWritten].find((path) => glob.match(path));
      if (claimed)
        throw new ChangelogError(
          `${at}.placeholders: ${pattern} matches ${claimed}, which the release writes itself`,
        );
    }
}

function resolveOneProduct(
  p: ProductConfig,
  root: string,
  config: ChangelogConfig,
  read: FileReader,
  sets: ProductPathSets,
  pullRequest: boolean,
): ResolvedProduct {
  const at = `changelog.products.${p.name}`;
  const text = read(p.file);
  if (text === null)
    throw new ChangelogError(
      `${at}.file: ${p.file} does not exist: create it, or point the field at the changelog`,
    );
  const format: Format | null =
    p.format !== null ? formatOf(p.format) : detectFormat(text);
  if (format === null)
    throw new ChangelogError(
      `${p.file} does not say which format it is in: set ${at}.format to ${FORMAT_IDS.join(" or ")}`,
    );
  validateProductRecord(
    at,
    p.consumerActionsRecord,
    config.notesDir,
    format,
    sets,
  );
  validateProductPlaceholders(at, p.placeholders, sets.allWritten);
  return {
    name: p.name,
    product: p,
    root,
    notes: config.notesDir,
    changelog: p.file,
    format,
    version: p.version,
    tagPrefix: p.tagPrefix,
    firstVersion: p.firstVersion,
    held: p.held,
    unreleased: format.hasUnreleased
      ? (p.unreleased ?? (pullRequest ? "wait" : "write"))
      : "wait",
  };
}

/** Resolve all products in a multi-product config against `read`. */
export function resolveProducts(
  root: string,
  config: ChangelogConfig,
  read: FileReader,
): ResolvedProduct[] {
  const products = config.products ?? [];
  const sets: ProductPathSets = {
    allChangelogs: new Set<string>(),
    allVersionFiles: new Set<string>(),
    seenRecords: new Set<string>(),
    allWritten: new Set<string>(),
  };
  for (const p of products) {
    sets.allChangelogs.add(p.file);
    sets.allWritten.add(p.file);
    if (p.version.kind === "files")
      for (const vf of p.version.files) {
        sets.allVersionFiles.add(vf.path);
        sets.allWritten.add(vf.path);
      }
    if (p.consumerActionsRecord !== null)
      sets.allWritten.add(p.consumerActionsRecord);
  }
  const pullRequest = config.release.push === "pull-request";
  return products.map((p) =>
    resolveOneProduct(p, root, config, read, sets, pullRequest),
  );
}

/** Compute next version with optional configured `firstVersion` floor. */
export function nextVersionWithFirst(
  current: string,
  bumps: Bump[],
  firstVersion: string | null,
  bumpFn: (current: string, bumps: Bump[]) => string | null,
): string | null {
  if (!bumps.length) return null;
  if (
    firstVersion !== null &&
    PLAIN_VERSION.test(current) &&
    compareVersions(current, firstVersion) < 0
  )
    return firstVersion;
  return bumpFn(current, bumps);
}

/** Path prefix check (identical semantics to `check.ts`'s `under`). */
const underPrefix = (file: string, prefix: string): boolean =>
  prefix.endsWith("/")
    ? file.startsWith(prefix)
    : file === prefix || file.startsWith(`${prefix}/`);

function matchesConfiguredPaths(
  file: string,
  changelogFile: string,
  includePaths: readonly string[],
  excludePaths: readonly string[],
): boolean {
  if (file === changelogFile) return false;
  if (!includePaths.some((prefix) => underPrefix(file, prefix))) return false;
  return !excludePaths.some((pattern) => new Bun.Glob(pattern).match(file));
}

/** Whether a changed path counts as a release input of `product`. */
export function matchesProductReleasePaths(
  file: string,
  product: ProductConfig,
): boolean {
  return matchesConfiguredPaths(
    file,
    product.file,
    product.releasePaths,
    product.excludePaths,
  );
}

/** Whether a changed path matches `product.notePaths` (respecting `excludePaths`). */
export function matchesProductNotePaths(
  file: string,
  product: ProductConfig,
): boolean {
  return matchesConfiguredPaths(
    file,
    product.file,
    product.notePaths,
    product.excludePaths,
  );
}

/** Whether any entry in `note` declares `**Consumer action:** required ...`. */
export function noteRequiresConsumerAction(note: ChangeNote): boolean {
  for (const items of note.sections.values()) {
    for (const item of items) {
      const parsed = readDeclaration(item);
      if (
        parsed.ok &&
        parsed.value?.declaration.kind === "action" &&
        parsed.value.declaration.strength === "required"
      )
        return true;
    }
  }
  return false;
}

const EMPTY_MULTI_FRONT_MATTER = {
  release: null as Bump | null,
  products: null as Record<string, Bump> | null,
  unreleased: null as string | null,
  breaksOlderReaders: false,
  authors: null as string[] | null,
};

/** Repository-relative path of a product's optional first-release summary. */
export function productSummaryPath(
  notesDir: string,
  productName: string,
): string {
  return posix.join(
    posix.normalize(notesDir).replace(/\/+$/, ""),
    "summaries",
    `${productName}.md`,
  );
}

function parseReleaseMapping(
  file: string,
  raw: Record<string, unknown>,
  productNames: readonly string[],
  errors: string[],
): Record<string, Bump> | null {
  const entries = Object.entries(raw);
  if (!entries.length) {
    errors.push(
      `${file}: \`release:\` must name at least one product (${productNames.join(", ")})`,
    );
    return null;
  }
  const map: Record<string, Bump> = {};
  for (const [product, bump] of entries) {
    if (!productNames.includes(product)) {
      errors.push(
        `${file}: unknown product \`${product}\` in \`release:\` (${productNames.join(", ")})`,
      );
      continue;
    }
    if (
      typeof bump !== "string" ||
      !(BUMPS as readonly string[]).includes(bump)
    ) {
      errors.push(
        `${file}: release.${product} is one of ${BUMPS.join(", ")}, not \`${String(bump)}\``,
      );
      continue;
    }
    map[product] = bump as Bump;
  }
  return Object.keys(map).length ? map : null;
}

function parseReleaseFrontMatter(
  file: string,
  doc: Record<string, unknown>,
  productNames: readonly string[],
  errors: string[],
): { release: Bump | null; products: Record<string, Bump> | null } {
  if (!("release" in doc) || doc.release === undefined)
    return { release: null, products: null };
  if (typeof doc.release === "string") {
    if ((BUMPS as readonly string[]).includes(doc.release))
      return { release: doc.release as Bump, products: null };
    errors.push(
      `${file}: release is one of ${BUMPS.join(", ")}, not \`${doc.release}\``,
    );
    return { release: null, products: null };
  }
  if (isMapping(doc.release))
    return {
      release: null,
      products: parseReleaseMapping(file, doc.release, productNames, errors),
    };
  errors.push(
    `${file}: \`release:\` must map product names (${productNames.join(", ")}) to ${BUMPS.join(", ")}`,
  );
  return { release: null, products: null };
}

function parseUnreleasedField(
  file: string,
  doc: Record<string, unknown>,
  hasRelease: boolean,
  errors: string[],
): string | null {
  if (!("unreleased" in doc) || doc.unreleased === undefined) return null;
  let unreleased: string | null = null;
  if (typeof doc.unreleased !== "string" || !doc.unreleased.trim()) {
    errors.push(
      `${file}: \`unreleased\` must be a non-empty reason explaining why no product releases it`,
    );
  } else {
    unreleased = doc.unreleased.trim();
  }
  if (unreleased !== null && hasRelease) {
    errors.push(`${file}: \`unreleased\` cannot be set alongside \`release:\``);
  }
  return unreleased;
}

function parseBreaksOlderReaders(
  file: string,
  doc: Record<string, unknown>,
  hasRelease: boolean,
  errors: string[],
): boolean {
  if (
    !("breaks_older_readers" in doc) ||
    doc.breaks_older_readers === undefined
  )
    return false;
  if (typeof doc.breaks_older_readers !== "boolean") {
    errors.push(`${file}: \`breaks_older_readers\` must be true or false`);
    return false;
  }
  if (doc.breaks_older_readers && !hasRelease)
    errors.push(
      `${file}: \`breaks_older_readers: true\` requires \`release:\``,
    );
  return doc.breaks_older_readers;
}

function parseAuthorsFrontMatter(
  file: string,
  doc: Record<string, unknown>,
  format: Format,
  parseAuthors: (file: string, raw: string, errors: string[]) => string[],
  errors: string[],
): string[] | null {
  if (!format.credits || !("authors" in doc) || doc.authors === undefined)
    return null;
  if (Array.isArray(doc.authors))
    return parseAuthors(
      file,
      `[${doc.authors.map((a) => String(a)).join(", ")}]`,
      errors,
    );
  if (typeof doc.authors === "string")
    return parseAuthors(file, doc.authors, errors);
  errors.push(`${file}: \`authors\` must be a list or comma-separated text`);
  return null;
}

/** Parse multi-product YAML front matter block. */
export function parseMultiFrontMatter(
  file: string,
  block: string,
  format: Format,
  productNames: readonly string[],
  parseAuthors: (file: string, raw: string, errors: string[]) => string[],
  errors: string[],
): {
  release: Bump | null;
  products: Record<string, Bump> | null;
  unreleased: string | null;
  breaksOlderReaders: boolean;
  authors: string[] | null;
} {
  let doc: unknown;
  try {
    doc = load(block);
  } catch (error) {
    errors.push(
      `${file}: invalid front matter YAML: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { ...EMPTY_MULTI_FRONT_MATTER };
  }
  if (doc === null || doc === undefined) return { ...EMPTY_MULTI_FRONT_MATTER };
  if (!isMapping(doc)) {
    errors.push(`${file}: front matter must be a YAML mapping`);
    return { ...EMPTY_MULTI_FRONT_MATTER };
  }
  const allowed = format.credits
    ? ["release", "unreleased", "breaks_older_readers", "authors"]
    : ["release", "unreleased", "breaks_older_readers"];
  for (const key of Object.keys(doc)) {
    if (!allowed.includes(key))
      errors.push(
        `${file}: front matter takes only ${allowed.map((k) => `\`${k}\``).join(", ")}, found \`${key}\``,
      );
  }
  const { release, products } = parseReleaseFrontMatter(
    file,
    doc,
    productNames,
    errors,
  );
  const hasRelease = release !== null || products !== null;
  const unreleased = parseUnreleasedField(file, doc, hasRelease, errors);
  const breaksOlderReaders = parseBreaksOlderReaders(
    file,
    doc,
    hasRelease,
    errors,
  );
  const authors = parseAuthorsFrontMatter(
    file,
    doc,
    format,
    parseAuthors,
    errors,
  );
  return { release, products, unreleased, breaksOlderReaders, authors };
}

/**
 * Rewrite a multi-product note's `release:` front matter to keep only
 * `keepProducts` (e.g. held products remaining after other products released),
 * preserving `breaks_older_readers`, `authors`, and the exact body.
 */
export function rewriteNoteForProducts(
  text: string,
  keepProducts: Record<string, Bump>,
): string {
  const normalized = text.replace(/\r\n/g, "\n");
  const front = /^---\n([\s\S]*?)\n---\n/.exec(normalized);
  if (!front)
    throw new ChangelogError("cannot rewrite a note without front matter");
  const doc = load(front[1] ?? "");
  if (!isMapping(doc))
    throw new ChangelogError(
      "cannot rewrite a note whose front matter is not a mapping",
    );
  const lines: string[] = ["---", "release:"];
  for (const [product, bump] of Object.entries(keepProducts))
    lines.push(`  ${product}: ${bump}`);
  if (doc.breaks_older_readers === true)
    lines.push("breaks_older_readers: true");
  if ("authors" in doc && doc.authors !== undefined) {
    const raw = Array.isArray(doc.authors)
      ? `[${doc.authors.map((a) => JSON.stringify(String(a))).join(", ")}]`
      : String(doc.authors);
    lines.push(`authors: ${raw}`);
  }
  lines.push("---", "");
  const body = normalized.slice(front[0].length);
  const rewritten = `${lines.join("\n")}${body}`;
  return text.includes("\r\n") ? rewritten.replace(/\n/g, "\r\n") : rewritten;
}
