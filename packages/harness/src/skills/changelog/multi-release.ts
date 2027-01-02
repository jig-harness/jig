// Multi-product release step: computes and writes independent releases for
// every unheld product whose waiting notes name it, leaves held products
// untouched, rewrites mixed notes so held products keep their entries, and
// reports per-product `consumerAction` and `breaksOlderReaders` for the
// signed release list.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix } from "node:path";
import {
  type Bump,
  type ChangeNote,
  nextVersion,
  rebaseLinks,
} from "../../../../../plugin/shared/changelog/change-notes.ts";
import type { Resolved } from "../../../../../plugin/shared/changelog/config.ts";
import { ChangelogError } from "../../../../../plugin/shared/changelog/errors.ts";
import { releasedVersions } from "../../../../../plugin/shared/changelog/formats.ts";
import {
  currentVersionOf,
  readNotes,
  tagsOf,
  tryGit,
} from "../../../../../plugin/shared/changelog/notes-dir.ts";
import {
  nextVersionWithFirst,
  noteRequiresConsumerAction,
  productSummaryPath,
  type ResolvedProduct,
  rewriteNoteForProducts,
} from "../../../../../plugin/shared/changelog/products.ts";
import { compareVersions } from "../../../../../plugin/shared/changelog/versions.ts";
import { errnoCode } from "../../../../../plugin/shared/errors.ts";
import { banner } from "../../shared/changelog/banner.ts";
import {
  applyCommonChangelog,
  credited,
} from "../../shared/changelog/common-changelog.ts";
import { creditOf, originLinks } from "../../shared/changelog/history.ts";
import { applyKeepAChangelog } from "../../shared/changelog/keep-a-changelog.ts";
import { pluginVersion } from "../../shared/plugin-version.ts";
import { recordUpdate } from "./consumer-actions-record.ts";
import {
  MalformedNotes,
  type ReleaseOptions,
  releaseDateOf,
  requireAfterVersionAllowed,
  requireOneNotice,
  runAfterVersion,
  stampPlaceholders,
  versionFileWrites,
} from "./release-shared.ts";

export interface ProductReleaseResult {
  version: string | null;
  previous: string;
  tag: string | null;
  tagPrefix: string;
  changelog: string;
  held: boolean;
  notes: string[];
  stamped: string[];
  consumerAction: boolean;
  breaksOlderReaders: boolean;
}

export interface MultiReleaseResult {
  products: Record<string, ProductReleaseResult>;
  /** Notes deleted because all products they named were released. */
  notes: string[];
  /** Notes left untouched (held products only, or no release). */
  waiting: string[];
  /** Notes rewritten in place to retain only remaining held products. */
  kept: string[];
  /** All files stamped across all released products. */
  stamped: string[];
}

interface MultiPlan {
  result: MultiReleaseResult;
  writes: Map<string, string>;
  deleted: ChangeNote[];
  deletedSummaries: string[];
  rewritten: Map<string, string>;
  afterVersion: string | null;
}

const UNFILLED_SUMMARY_PLACEHOLDER = /\[\[[^\]\n]+\]\]/;
const PLAIN_VERSION = /^\d+\.\d+\.\d+$/;

function isFirstSummaryRelease(
  product: ResolvedProduct,
  changelog: string,
  previous: string,
): boolean {
  if (product.firstVersion !== null)
    return (
      PLAIN_VERSION.test(previous) &&
      compareVersions(previous, product.firstVersion) < 0
    );
  return isFirstProductRelease(product, changelog, previous);
}

function readFirstReleaseSummary(
  root: string,
  product: ResolvedProduct,
  changelog: string,
  previous: string,
): { path: string; text: string } | null {
  if (!isFirstSummaryRelease(product, changelog, previous)) return null;
  const rel = productSummaryPath(product.notes, product.name);
  const full = join(root, rel);
  if (!existsSync(full)) return null;
  if (product.format.credits)
    throw new MalformedNotes(
      `${rel}: first-release summaries are only supported with keep-a-changelog`,
    );
  const text = readFileSync(full, "utf8").replace(/\r\n/g, "\n").trim();
  const placeholder = UNFILLED_SUMMARY_PLACEHOLDER.exec(text);
  if (placeholder)
    throw new MalformedNotes(
      `${rel}: summary still contains unfilled placeholder \`${placeholder[0]}\`; replace it before releasing`,
    );
  return text ? { path: rel, text } : null;
}

function requireHistory(root: string): void {
  if (
    tryGit(root, ["rev-parse", "--is-shallow-repository"])?.trim() !== "false"
  )
    throw new ChangelogError(
      `${root} is not a git repository with its whole history, so the order the notes merged in cannot be told: run \`git fetch --unshallow\` first`,
    );
}

function isFirstProductRelease(
  product: ResolvedProduct,
  changelog: string,
  previous: string,
): boolean {
  return (
    !releasedVersions(changelog, product.format).length &&
    !tagsOf(product.root).includes(`${product.tagPrefix}${previous}`)
  );
}

function creditForProduct(product: ResolvedProduct, note: ChangeNote) {
  const credit = creditOf(product.root, note.file);
  if (
    product.product.authors &&
    note.authors === null &&
    credit.committed &&
    !credit.authors.length
  )
    throw new MalformedNotes(
      `${note.file}: every commit that wrote it is by a bot, and a release credits people only: name them with \`authors:\` in the note's front matter`,
    );
  return {
    ...credit,
    authors: product.product.authors ? (note.authors ?? credit.authors) : [],
  };
}

function productChangelogWith(
  product: ResolvedProduct,
  before: string,
  notesForProduct: ChangeNote[],
  version: string,
  previous: string,
  date: string,
  summary: string | null,
): string {
  const { format } = product;
  const links = format.credits ? originLinks(product.root) : null;
  const toChangelog = notesForProduct.map((n) => {
    const moved = rebaseLinks(
      n,
      product.notes,
      posix.dirname(product.changelog),
    );
    return format.credits
      ? credited(moved, creditForProduct(product, n), links)
      : moved;
  });
  const settings = {
    version,
    date,
    tagPrefix: product.tagPrefix,
    unreleased: product.unreleased,
    links,
  };
  if (!format.credits)
    return applyKeepAChangelog(before, toChangelog, {
      ...settings,
      previous,
      firstRelease: isFirstProductRelease(product, before, previous),
      summary,
    });
  requireOneNotice(notesForProduct);
  return applyCommonChangelog(before, toChangelog, {
    ...settings,
    previous: releasedVersions(before, format)[0] ?? null,
  });
}

function productRecordWrite(
  product: ResolvedProduct,
  changelog: string,
): [string, string][] {
  const path = product.product.consumerActionsRecord;
  if (path === null) return [];
  const update = recordUpdate(product.root, path, changelog, product.format);
  if (!update.ok) throw new MalformedNotes(update.failure.reason);
  return update.value === null
    ? []
    : [[join(product.root, path), update.value]];
}

function emptyProductResult(
  product: ResolvedProduct,
  previous: string,
): ProductReleaseResult {
  return {
    version: null,
    previous,
    tag: null,
    tagPrefix: product.tagPrefix,
    changelog: product.changelog,
    held: product.held,
    notes: [],
    stamped: [],
    consumerAction: false,
    breaksOlderReaders: false,
  };
}

function planProductRelease(
  root: string,
  product: ResolvedProduct,
  notes: readonly ChangeNote[],
  date: string,
  writes: Map<string, string>,
  allStamped: Set<string>,
  deletedSummaries: string[],
): ProductReleaseResult {
  const previous = currentVersionOf(product);
  if (product.held) return emptyProductResult(product, previous);
  const forProduct = notes
    .filter((n) => n.products?.[product.name] !== undefined)
    .map((n) => ({ ...n, release: n.products?.[product.name] as Bump }));
  if (!forProduct.length) return emptyProductResult(product, previous);
  const version = nextVersionWithFirst(
    previous,
    forProduct.map((n) => n.release),
    product.firstVersion,
    nextVersion,
  );
  if (!version)
    throw new ChangelogError(
      `product \`${product.name}\`: could not compute next version from ${previous}`,
    );
  const changelogPath = join(root, product.changelog);
  const before = readFileSync(changelogPath, "utf8");
  const summary = readFirstReleaseSummary(root, product, before, previous);
  if (summary) deletedSummaries.push(summary.path);
  const changelog = productChangelogWith(
    product,
    before,
    forProduct,
    version,
    previous,
    date,
    summary?.text ?? null,
  );
  const computed = new Map<string, string>([
    ...versionFileWrites(
      product.root,
      product.version,
      previous,
      version,
      writes,
    ),
    [changelogPath, changelog],
    ...productRecordWrite(product, changelog),
  ]);
  const stamped = stampPlaceholders(
    root,
    product.product.placeholders,
    version,
    new Map([...writes, ...computed]),
  );
  for (const [full, text] of computed) writes.set(full, text);
  for (const [rel, text] of stamped) {
    writes.set(join(root, rel), text);
    allStamped.add(rel);
  }
  return {
    version,
    previous,
    tag: `${product.tagPrefix}${version}`,
    tagPrefix: product.tagPrefix,
    changelog: product.changelog,
    held: false,
    notes: forProduct.map((n) => n.file),
    stamped: [...stamped.keys()],
    consumerAction: forProduct.some(noteRequiresConsumerAction),
    breaksOlderReaders: forProduct.some((n) => n.breaksOlderReaders === true),
  };
}

function partitionNotesAfterRelease(
  root: string,
  notes: readonly ChangeNote[],
  releasedProductNames: ReadonlySet<string>,
): {
  deleted: ChangeNote[];
  rewritten: Map<string, string>;
  waiting: string[];
} {
  const deleted: ChangeNote[] = [];
  const rewritten = new Map<string, string>();
  const waiting: string[] = [];
  for (const note of notes) {
    const entries = note.products ? Object.entries(note.products) : [];
    const releasedHere = entries.filter(([name]) =>
      releasedProductNames.has(name),
    );
    if (!releasedHere.length) {
      waiting.push(note.file);
      continue;
    }
    const remaining = Object.fromEntries(
      entries.filter(([name]) => !releasedProductNames.has(name)),
    );
    if (!Object.keys(remaining).length) {
      deleted.push(note);
    } else {
      const original = readFileSync(join(root, note.file), "utf8");
      rewritten.set(note.file, rewriteNoteForProducts(original, remaining));
    }
  }
  return { deleted, rewritten, waiting };
}

function readValidMultiNotes(
  options: ReleaseOptions,
  products: readonly ResolvedProduct[],
): ChangeNote[] {
  const productNames = products.map((p) => p.name);
  const { notes, errors } = readNotes(options, { products: productNames });
  if (errors.length)
    throw new MalformedNotes(
      `change notes the release cannot read:\n  ${errors.join("\n  ")}`,
    );
  const legacy = notes.filter((n) => n.release !== null && !n.products);
  if (legacy.length)
    throw new MalformedNotes(
      `change notes using single-product \`release:\` without naming a product (${productNames.join(", ")}):\n  ${legacy.map((n) => n.file).join("\n  ")}`,
    );
  if (
    notes.length > 1 ||
    (notes.length && products.some((p) => p.format.credits))
  )
    requireHistory(options.root);
  return notes;
}

function planMulti(
  options: ReleaseOptions,
  withAfterVersion: boolean,
): MultiPlan {
  const date = releaseDateOf(options.date);
  const products = options.products ?? [];
  const notes = readValidMultiNotes(options, products);
  const writes = new Map<string, string>();
  const productResults: Record<string, ProductReleaseResult> = {};
  const allStamped = new Set<string>();
  const releasedProductNames = new Set<string>();
  const deletedSummaries: string[] = [];
  for (const product of products) {
    const res = planProductRelease(
      options.root,
      product,
      notes,
      date,
      writes,
      allStamped,
      deletedSummaries,
    );
    productResults[product.name] = res;
    if (res.version !== null) releasedProductNames.add(product.name);
  }
  const { deleted, rewritten, waiting } = partitionNotesAfterRelease(
    options.root,
    notes,
    releasedProductNames,
  );
  const afterVersion =
    releasedProductNames.size > 0 && withAfterVersion
      ? options.config.afterVersion
      : null;
  if (afterVersion && !options.dryRun) requireAfterVersionAllowed(options.env);
  return {
    result: {
      products: productResults,
      notes: deleted.map((n) => n.file),
      waiting,
      kept: [...rewritten.keys()],
      stamped: [...allStamped].sort((a, b) => a.localeCompare(b)),
    },
    writes,
    deleted,
    deletedSummaries,
    rewritten,
    afterVersion,
  };
}

function applyWrites(options: ReleaseOptions, planned: MultiPlan): void {
  if (options.dryRun) return;
  for (const [path, text] of planned.writes) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
}

function finalizeNotes(options: ReleaseOptions, planned: MultiPlan): void {
  if (options.dryRun) return;
  for (const [rel, text] of planned.rewritten)
    writeFileSync(join(options.root, rel), text);
  for (const note of planned.deleted) rmSync(join(options.root, note.file));
  for (const rel of planned.deletedSummaries) rmSync(join(options.root, rel));
}

async function releaseMulti(
  options: ReleaseOptions,
): Promise<MultiReleaseResult> {
  const planned = planMulti(options, true);
  applyWrites(options, planned);
  if (planned.afterVersion && !options.dryRun)
    await runAfterVersion(options.root, planned.afterVersion, options.env);
  finalizeNotes(options, planned);
  return planned.result;
}

export function releaseMultiWithoutAfterVersion(
  options: ReleaseOptions,
): MultiReleaseResult {
  const planned = planMulti(options, false);
  applyWrites(options, planned);
  finalizeNotes(options, planned);
  return planned.result;
}

function multiSummary(
  options: ReleaseOptions,
  result: MultiReleaseResult,
): string {
  const released = Object.entries(result.products).filter(
    ([, p]) => p.version !== null,
  );
  if (!released.length)
    return result.waiting.length
      ? `release: no unheld product has notes to release; ${result.waiting.length} note(s) waiting`
      : "release: no change notes to write";
  const verb = options.dryRun ? "would release" : "released";
  const parts = released.map(
    ([name, p]) =>
      `${name} ${p.tag} (from ${p.previous}, ${p.notes.length} note(s))`,
  );
  return `release: ${verb} ${parts.join(", ")}`;
}

export async function runMultiRelease(
  options: ReleaseOptions,
  json: boolean,
): Promise<number> {
  let result: MultiReleaseResult;
  try {
    result = await releaseMulti(options);
  } catch (error) {
    if (errnoCode(error) !== undefined) throw error;
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  if (json)
    console.log(
      JSON.stringify({
        plugin: pluginVersion(),
        configured: true,
        products: result.products,
        notes: result.notes,
        waiting: result.waiting,
        kept: result.kept,
        stamped: result.stamped,
        release: options.config.release,
      }),
    );
  else console.log(`${banner("release")}\n${multiSummary(options, result)}`);
  return 0;
}

export const isMultiResolved = (resolved: Resolved): boolean =>
  resolved.products !== undefined;
