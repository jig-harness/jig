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
  "first_version",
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
export function parseFirstVersion(
  field: string,
  value: unknown,
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !PLAIN_VERSION.test(value))
    throw new ChangelogError(
      `${field} must be a plain major.minor.patch version such as 0.500.0`,
    );
  return value;
}

/** Parse and validate `changelog.products`. */
export function parseProductsSection(
  rawProducts: unknown,
  shared: {
    format: FormatId | null;
    unreleased: "write" | "wait" | null;
    authors: boolean;
    consumerActions: boolean;
    release: ChangelogConfig["release"];
  },
  h: ProductParseHelpers,
): ProductConfig[] {
  if (!isMapping(rawProducts) || !Object.keys(rawProducts).length)
    throw new ChangelogError(
      "changelog.products must be a non-empty mapping of product names to configurations",
    );
  const products: ProductConfig[] = [];
  const seenFiles = new Set<string>();
  const seenPrefixes = new Set<string>();
  const seenRecords = new Set<string>();
  const seenVersionFiles = new Set<string>();

  for (const [name, raw] of Object.entries(rawProducts)) {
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
    if (seenFiles.has(file))
      throw new ChangelogError(
        `${at}.file: ${file} is already used by another product`,
      );
    seenFiles.add(file);

    if (raw.tag_prefix === undefined)
      throw new ChangelogError(`${at}.tag_prefix is required`);
    const tagPrefix = h.text(
      `${at}.tag_prefix`,
      raw.tag_prefix,
      "",
      /^[A-Za-z0-9._/-]+$/,
      "nonempty text a tag name may start with",
    );
    if (seenPrefixes.has(tagPrefix))
      throw new ChangelogError(
        `${at}.tag_prefix: ${tagPrefix} is already used by another product`,
      );
    seenPrefixes.add(tagPrefix);

    const version: VersionSource =
      raw.version === undefined
        ? { kind: "tags" }
        : h.versionSetting(raw.version, `${at}.version`);
    if (version.kind === "files") {
      for (const vf of version.files) {
        const id = JSON.stringify([vf.path, vf.key ? parseField(vf.key) : []]);
        if (seenVersionFiles.has(id))
          throw new ChangelogError(
            `${at}.version: ${vf.path}${vf.key ? ` ${vf.key}` : ""} is already owned by another product`,
          );
        seenVersionFiles.add(id);
      }
    }

    const format =
      raw.format === undefined
        ? shared.format
        : h.oneOf(`${at}.format`, raw.format, FORMAT_IDS);
    let unreleased: "write" | "wait" | null;
    if (raw.unreleased === undefined) {
      unreleased = shared.unreleased;
    } else {
      unreleased = h.oneOf(`${at}.unreleased`, raw.unreleased, [
        "write",
        "wait",
      ]);
      if (shared.release.push === "pull-request" && unreleased === "write")
        throw new ChangelogError(
          `${at}.unreleased cannot be write when changelog.release.push is pull-request`,
        );
    }

    const record = h.recordSetting(
      raw.consumer_actions_record,
      `${at}.consumer_actions_record`,
    );
    if (record !== null) {
      if (seenRecords.has(record))
        throw new ChangelogError(
          `${at}.consumer_actions_record: ${record} is already used by another product`,
        );
      seenRecords.add(record);
    }

    products.push({
      name,
      file,
      format,
      version,
      firstVersion: parseFirstVersion(`${at}.first_version`, raw.first_version),
      held: h.flag(`${at}.held`, raw.held, false),
      releasePaths: h.pathList(`${at}.release_paths`, raw.release_paths ?? []),
      excludePaths: h.pathList(`${at}.exclude_paths`, raw.exclude_paths ?? []),
      notePaths: h.pathList(`${at}.note_paths`, raw.note_paths ?? []),
      placeholders: h.placeholders(
        raw.placeholders ?? [],
        `${at}.placeholders`,
      ),
      unreleased,
      authors: h.flag(`${at}.authors`, raw.authors, shared.authors),
      tagPrefix,
      consumerActions: h.flag(
        `${at}.consumer_actions`,
        raw.consumer_actions,
        shared.consumerActions,
      ),
      consumerActionsRecord: record,
    });
  }
  return products;
}

/** Resolve all products in a multi-product config against `read`. */
export function resolveProducts(
  root: string,
  config: ChangelogConfig,
  read: FileReader,
): ResolvedProduct[] {
  const products = config.products ?? [];
  const allChangelogs = new Set<string>();
  const allVersionFiles = new Set<string>();
  const seenRecords = new Set<string>();
  const allWritten = new Set<string>();
  for (const p of products) {
    allChangelogs.add(p.file);
    allWritten.add(p.file);
    if (p.version.kind === "files")
      for (const vf of p.version.files) {
        allVersionFiles.add(vf.path);
        allWritten.add(vf.path);
      }
    if (p.consumerActionsRecord !== null)
      allWritten.add(p.consumerActionsRecord);
  }
  const pullRequest = config.release.push === "pull-request";
  return products.map((p) => {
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
    if (p.consumerActionsRecord !== null && format.credits)
      throw new ChangelogError(
        `${at}.consumer_actions_record is only supported with keep-a-changelog`,
      );
    const rec = p.consumerActionsRecord;
    if (rec !== null) {
      if (
        allChangelogs.has(rec) ||
        allVersionFiles.has(rec) ||
        seenRecords.has(rec) ||
        rec === OVERLAY_RELPATH ||
        rec === ".git" ||
        rec.startsWith(".git/") ||
        posix.dirname(rec) === config.notesDir
      )
        throw new ChangelogError(
          `${at}.consumer_actions_record: ${rec} collides with a changelog, version file, another product's record, configuration, or notes directory`,
        );
      seenRecords.add(rec);
    }
    for (const { files } of p.placeholders)
      for (const pattern of files) {
        const glob = new Bun.Glob(pattern);
        const claimed = [...allWritten].find((path) => glob.match(path));
        if (claimed)
          throw new ChangelogError(
            `${at}.placeholders: ${pattern} matches ${claimed}, which the release writes itself`,
          );
      }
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
  });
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

/** Whether a changed path counts as a release input of `product`. */
export function matchesProductReleasePaths(
  file: string,
  product: ProductConfig,
): boolean {
  if (file === product.file) return false;
  if (!product.releasePaths.some((prefix) => underPrefix(file, prefix)))
    return false;
  return !product.excludePaths.some((pattern) =>
    new Bun.Glob(pattern).match(file),
  );
}

/** Whether a changed path matches `product.notePaths` (respecting `excludePaths`). */
export function matchesProductNotePaths(
  file: string,
  product: ProductConfig,
): boolean {
  if (file === product.file) return false;
  if (!product.notePaths.some((prefix) => underPrefix(file, prefix)))
    return false;
  return !product.excludePaths.some((pattern) =>
    new Bun.Glob(pattern).match(file),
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
    return {
      release: null,
      products: null,
      breaksOlderReaders: false,
      authors: null,
    };
  }
  if (doc === null || doc === undefined)
    return {
      release: null,
      products: null,
      breaksOlderReaders: false,
      authors: null,
    };
  if (!isMapping(doc)) {
    errors.push(`${file}: front matter must be a YAML mapping`);
    return {
      release: null,
      products: null,
      breaksOlderReaders: false,
      authors: null,
    };
  }
  const allowed = format.credits
    ? ["release", "breaks_older_readers", "authors"]
    : ["release", "breaks_older_readers"];
  for (const key of Object.keys(doc)) {
    if (!allowed.includes(key))
      errors.push(
        `${file}: front matter takes only ${allowed.map((k) => `\`${k}\``).join(", ")}, found \`${key}\``,
      );
  }

  let release: Bump | null = null;
  let products: Record<string, Bump> | null = null;
  if ("release" in doc && doc.release !== undefined) {
    if (typeof doc.release === "string") {
      if ((BUMPS as readonly string[]).includes(doc.release)) {
        release = doc.release as Bump;
      } else {
        errors.push(
          `${file}: release is one of ${BUMPS.join(", ")}, not \`${doc.release}\``,
        );
      }
    } else if (isMapping(doc.release)) {
      const entries = Object.entries(doc.release);
      if (!entries.length) {
        errors.push(
          `${file}: \`release:\` must name at least one product (${productNames.join(", ")})`,
        );
      } else {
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
        if (Object.keys(map).length) products = map;
      }
    } else {
      errors.push(
        `${file}: \`release:\` must map product names (${productNames.join(", ")}) to ${BUMPS.join(", ")}`,
      );
    }
  }

  let breaksOlderReaders = false;
  if ("breaks_older_readers" in doc && doc.breaks_older_readers !== undefined) {
    if (typeof doc.breaks_older_readers !== "boolean") {
      errors.push(`${file}: \`breaks_older_readers\` must be true or false`);
    } else {
      breaksOlderReaders = doc.breaks_older_readers;
    }
  }
  if (breaksOlderReaders && release === null && products === null) {
    errors.push(
      `${file}: \`breaks_older_readers: true\` requires \`release:\``,
    );
  }

  let authors: string[] | null = null;
  if (format.credits && "authors" in doc && doc.authors !== undefined) {
    if (Array.isArray(doc.authors)) {
      authors = parseAuthors(
        file,
        `[${doc.authors.map((a) => String(a)).join(", ")}]`,
        errors,
      );
    } else if (typeof doc.authors === "string") {
      authors = parseAuthors(file, doc.authors, errors);
    } else {
      errors.push(
        `${file}: \`authors\` must be a list or comma-separated text`,
      );
    }
  }

  return { release, products, breaksOlderReaders, authors };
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
