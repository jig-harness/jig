// Multi-product release step: computes and writes independent releases for
// every unheld product whose waiting notes name it, leaves held products
// untouched, rewrites mixed notes so held products keep their entries, and
// reports per-product `consumerAction` and `breaksOlderReaders` for the
// signed release list.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import {
  type Bump,
  type ChangeNote,
  nextVersion,
  rebaseLinks,
} from "../../../../../plugin/shared/changelog/change-notes.ts";
import type {
  Placeholder,
  Resolved,
} from "../../../../../plugin/shared/changelog/config.ts";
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
  type ResolvedProduct,
  rewriteNoteForProducts,
} from "../../../../../plugin/shared/changelog/products.ts";
import { withVersion } from "../../../../../plugin/shared/changelog/versions.ts";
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
  runAfterVersion,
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
  rewritten: Map<string, string>;
  afterVersion: string | null;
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
    });
  const withNotice = notesForProduct.filter((n) => n.lead);
  if (withNotice.length > 1)
    throw new MalformedNotes(
      `a release has one notice, a single sentence, but ${withNotice.map((n) => n.file).join(" and ")} each have a summary: keep one and put the other's point in an entry`,
    );
  return applyCommonChangelog(before, toChangelog, {
    ...settings,
    previous: releasedVersions(before, format)[0] ?? null,
  });
}

function productVersionWrites(
  product: ResolvedProduct,
  previous: string,
  version: string,
): [string, string][] {
  if (product.version.kind !== "files") return [];
  const texts = new Map<string, string>();
  for (const file of product.version.files) {
    const path = join(product.root, file.path);
    const text = texts.get(path) ?? readFileSync(path, "utf8");
    texts.set(path, withVersion(file, text, previous, version));
  }
  return [...texts];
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

function stampProduct(
  root: string,
  placeholders: Placeholder[],
  version: string,
  computed: Map<string, string>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const { files, from, to } of placeholders) {
    const matched = files.flatMap((pattern) =>
      [...new Bun.Glob(pattern).scanSync({ cwd: root })].map((f) =>
        f.replaceAll("\\", "/"),
      ),
    );
    const workflow = matched.find((f) => f.startsWith(".github/workflows/"));
    if (workflow)
      throw new ChangelogError(
        `${workflow}: a placeholder is never filled in a workflow, which the release may not change`,
      );
    for (const file of matched) {
      const full = join(root, file);
      const text =
        out.get(file) ?? computed.get(full) ?? readFileSync(full, "utf8");
      const replaced = text.replaceAll(
        from,
        to.replaceAll("{version}", version),
      );
      if (replaced !== text) out.set(file, replaced);
    }
  }
  return new Map([...out].sort(([a], [b]) => a.localeCompare(b)));
}

function planMulti(
  options: ReleaseOptions,
  withAfterVersion: boolean,
): MultiPlan {
  const date = releaseDateOf(options.date);
  const products = options.products ?? [];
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

  const writes = new Map<string, string>();
  const productResults: Record<string, ProductReleaseResult> = {};
  const allStamped = new Set<string>();
  const releasedProductNames = new Set<string>();

  for (const product of products) {
    const previous = currentVersionOf(product);
    if (product.held) {
      productResults[product.name] = {
        version: null,
        previous,
        tag: null,
        tagPrefix: product.tagPrefix,
        changelog: product.changelog,
        held: true,
        notes: [],
        stamped: [],
        consumerAction: false,
        breaksOlderReaders: false,
      };
      continue;
    }
    const forProduct = notes
      .filter((n) => n.products?.[product.name] !== undefined)
      .map((n) => ({
        ...n,
        release: n.products?.[product.name] as Bump,
      }));
    if (!forProduct.length) {
      productResults[product.name] = {
        version: null,
        previous,
        tag: null,
        tagPrefix: product.tagPrefix,
        changelog: product.changelog,
        held: false,
        notes: [],
        stamped: [],
        consumerAction: false,
        breaksOlderReaders: false,
      };
      continue;
    }
    const bumps = forProduct.map((n) => n.release);
    const version = nextVersionWithFirst(
      previous,
      bumps,
      product.firstVersion,
      nextVersion,
    );
    if (!version)
      throw new ChangelogError(
        `product \`${product.name}\`: could not compute next version from ${previous}`,
      );
    releasedProductNames.add(product.name);
    const changelogPath = join(options.root, product.changelog);
    const before = readFileSync(changelogPath, "utf8");
    const changelog = productChangelogWith(
      product,
      before,
      forProduct,
      version,
      previous,
      date,
    );
    const computed = new Map<string, string>([
      ...productVersionWrites(product, previous, version),
      [changelogPath, changelog],
      ...productRecordWrite(product, changelog),
    ]);
    const stamped = stampProduct(
      options.root,
      product.product.placeholders,
      version,
      new Map([...writes, ...computed]),
    );
    for (const [full, text] of computed) writes.set(full, text);
    for (const [rel, text] of stamped) {
      writes.set(join(options.root, rel), text);
      allStamped.add(rel);
    }
    productResults[product.name] = {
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
      const full = join(options.root, note.file);
      const original = readFileSync(full, "utf8");
      rewritten.set(note.file, rewriteNoteForProducts(original, remaining));
    }
  }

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
