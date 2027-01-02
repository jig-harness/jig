// Multi-product branch check and release pull-request reproduction: validates
// notes against configured products, checks each product's version files,
// changelog, release_paths (with exclude_paths), consumer actions, and
// reproduces multi-product release pull requests.
import {
  type ChangeNote,
  parseNote,
} from "../../../../../plugin/shared/changelog/change-notes.ts";
import {
  type ChangelogConfig,
  configAtBase,
  type Resolved,
  resolve as resolveConfig,
} from "../../../../../plugin/shared/changelog/config.ts";
import {
  branchRules,
  type NoteEntries,
  twinDeclarations,
} from "../../../../../plugin/shared/changelog/consumer-actions.ts";
import {
  releasedVersions,
  unreleasedSection,
} from "../../../../../plugin/shared/changelog/formats.ts";
import {
  fileAt,
  isNoteFile,
  readNotes,
  workingTree,
} from "../../../../../plugin/shared/changelog/notes-dir.ts";
import {
  matchesProductNotePaths,
  matchesProductReleasePaths,
  productSummaryPath,
  type ResolvedProduct,
} from "../../../../../plugin/shared/changelog/products.ts";
import { swallow } from "../../../../../plugin/shared/errors.ts";
import { ok } from "../../../../../plugin/shared/outcome.ts";
import { currentIso } from "../../../../../plugin/shared/time.ts";
import {
  creditRefusals,
  isBreaking,
} from "../../shared/changelog/common-changelog.ts";
import {
  authorsIn,
  creditOf,
  isBot,
  originLinks,
} from "../../shared/changelog/history.ts";
import {
  addsUnreleased,
  type Branch,
  type CheckResult,
  correctedUnreleasedFor,
  editedNoticesFor,
  paths,
  readBranch,
  versionMoveFindings,
} from "./check-branch.ts";
import { currentVersion } from "../../../../../plugin/shared/changelog/versions.ts";
import {
  readGit,
  tagsOf,
  tryGit,
} from "../../../../../plugin/shared/changelog/notes-dir.ts";
import { releasedIds } from "./consumer-actions-record.ts";
import { releaseMultiWithoutAfterVersion } from "./multi-release.ts";
import {
  compareWorktreeEntries,
  dateRefusal,
  gitCall,
  headingDate,
  newHeadings,
  type ReleasePullRequestCheck,
  worktreeOf,
} from "./release-pr.ts";

const listed = (files: string[]) =>
  `${files.slice(0, 3).join(", ")}${files.length > 3 ? ` and ${files.length - 3} more` : ""}`;

const noteEntries = (note: ChangeNote): NoteEntries => ({
  file: note.file,
  items: [...note.sections.values()].flat(),
});

function productVersionFindings(
  product: ResolvedProduct,
  branch: Branch,
): string[] {
  return versionMoveFindings(
    product.version,
    branch,
    (path, before, after) =>
      `${path}: the branch moves the version of \`${product.name}\` from ${before} to ${String(after)}; the release step sets it after the merge`,
  );
}

function productChangelogFindings(
  product: ResolvedProduct,
  branch: Branch,
): string[] {
  const before = branch.atRelease(product.changelog);
  const after = branch.now(product.changelog);
  if (before === null) return [];
  if (after === null)
    return [
      `${product.changelog}: the branch deletes the changelog of \`${product.name}\`, whose sections the release step writes`,
    ];
  const findings: string[] = [];
  if (
    product.format.hasUnreleased &&
    addsUnreleased(unreleasedSection(before), unreleasedSection(after))
  )
    findings.push(
      `${product.changelog}: the branch adds to Unreleased, which the release step writes; put the change in a note under ${product.notes}/ instead`,
    );
  const versions = (text: string) =>
    releasedVersions(text, product.format).join(" ");
  if (versions(before) !== versions(after))
    findings.push(
      `${product.changelog}: the branch adds or removes a release section, which the release step writes; put the change in a note under ${product.notes}/ with \`release: { ${product.name}: patch|minor|major }\` instead`,
    );
  return findings;
}

function productPathFindings(
  product: ResolvedProduct,
  branch: Branch,
  branchParsedNotes: { file: string; note: ChangeNote }[],
): string[] {
  const findings: string[] = [];
  const released = branch.changed.filter((f) =>
    matchesProductReleasePaths(f, product.product),
  );
  if (
    released.length &&
    !branchParsedNotes.some(
      ({ note }) => note.products?.[product.name] !== undefined,
    )
  ) {
    findings.push(
      `product \`${product.name}\`: ${listed(released)} changed, which ships in \`${product.name}\`, but no change note under ${product.notes}/ names \`${product.name}\` in \`release:\`: add a note with \`release: { ${product.name}: patch|minor|major }\``,
    );
  }
  const noted = branch.changed.filter((f) =>
    matchesProductNotePaths(f, product.product),
  );
  if (noted.length && !branchParsedNotes.length) {
    findings.push(
      `product \`${product.name}\`: ${listed(noted)} changed, which needs a change note, but the branch adds none under ${product.notes}/: add one`,
    );
  }
  return findings;
}

function productVersionAtBase(
  product: ResolvedProduct,
  branch: Branch,
): string | null {
  try {
    return currentVersion(product.version, {
      read: branch.atBase,
      changelog: branch.atBase(product.changelog) ?? "",
      format: product.format,
      tagPrefix: product.tagPrefix,
      tags: () => tagsOf(product.root),
    });
  } catch (err) {
    swallow(err, "unreadable product version at base");
    return null;
  }
}

function productNoticesAtBase(
  root: string,
  notesDir: string,
  product: ResolvedProduct,
  productNames: string[],
  base: string,
): string[] {
  const listing = tryGit(root, [
    "ls-tree",
    "--name-only",
    "-z",
    base,
    `${notesDir}/`,
  ]);
  return paths(listing ?? "").flatMap((file) => {
    if (!isNoteFile(notesDir, file)) return [];
    const text = readGit(root, ["show", `${base}:${file}`]);
    const parsed = parseNote(file, text, product.format, {
      products: productNames,
    }).note;
    return parsed?.lead && parsed.products?.[product.name] !== undefined
      ? [file]
      : [];
  });
}

function botAuthorFinding(
  product: ResolvedProduct,
  branch: Branch,
  squashAuthor: string | null,
  file: string,
  note: ChangeNote,
): string | null {
  if (!product.product.authors || note.authors !== null) return null;
  const names = authorsIn(product.root, `${branch.mergeBase}..HEAD`, file);
  const squashedBot =
    Boolean(squashAuthor && isBot(squashAuthor)) &&
    (branch.atBase(file) === null ||
      !creditOf(product.root, file, branch.mergeBase).authors.length);
  return (names.length && names.every(isBot)) || squashedBot
    ? `${file}: every commit that wrote it is by a bot, and a release credits people only: name them with \`authors:\` in the note's front matter`
    : null;
}

function noteCreditIssues(
  product: ResolvedProduct,
  preStable: boolean,
  waiting: readonly string[],
  branch: Branch,
  squashAuthor: string | null,
  { file, note }: { file: string; note: ChangeNote },
): string[] {
  const findings: string[] = [];
  const bump = note.products?.[product.name] ?? null;
  const breaking = [...note.sections.values()].flat().some(isBreaking);
  const enough = bump === "major" || (preStable && bump === "minor");
  if (breaking && !enough)
    findings.push(
      `${file}: a **Breaking:** entry for \`${product.name}\` needs \`${product.name}: major\`${preStable ? " (or minor before 1.0.0)" : ""}, but the note asks for ${bump ?? "no release"}`,
    );
  const others = waiting.filter((other) => other !== file);
  if (note.lead && others.length)
    findings.push(
      `${file}: a release of \`${product.name}\` has one notice, and ${others.join(", ")} waiting on the base already has a summary: put this one's point in an entry`,
    );
  const botFinding = botAuthorFinding(
    product,
    branch,
    squashAuthor,
    file,
    note,
  );
  if (botFinding !== null) findings.push(botFinding);
  return findings;
}

function productCreditFindings(
  product: ResolvedProduct,
  productNames: string[],
  branch: Branch,
  notes: { file: string; note: ChangeNote }[],
  base: string,
  squashAuthor: string | null,
): string[] {
  if (!product.format.credits) return [];
  const preStable =
    productVersionAtBase(product, branch)?.startsWith("0.") === true;
  const waiting = productNoticesAtBase(
    product.root,
    product.notes,
    product,
    productNames,
    base,
  );
  return notes.flatMap((entry) =>
    noteCreditIssues(product, preStable, waiting, branch, squashAuthor, entry),
  );
}

function checkProductOnBranch(
  product: ResolvedProduct,
  productNames: string[],
  branch: Branch,
  branchParsedNotes: { file: string; note: ChangeNote }[],
  base: string,
  squashAuthor: string | null,
): { findings: string[]; notices: string[] } {
  const findings: string[] = [];
  const notesForProduct = branchParsedNotes.filter(
    ({ note }) => note.products?.[product.name] !== undefined,
  );
  const released =
    product.product.consumerActionsRecord ||
    (product.product.consumerActions && !product.format.credits)
      ? releasedIds(branch.now(product.changelog), product.format)
      : ok(null);
  if (!released.ok)
    findings.push(`${product.changelog}: ${released.failure.reason}`);
  findings.push(
    ...productVersionFindings(product, branch),
    ...productChangelogFindings(product, branch),
    ...productPathFindings(product, branch, branchParsedNotes),
    ...productCreditFindings(
      product,
      productNames,
      branch,
      notesForProduct,
      base,
      squashAuthor,
    ),
    ...branchRules(
      notesForProduct.map(({ note }) => noteEntries(note)),
      {
        required: product.product.consumerActions,
        released: released.ok ? released.value : null,
        unverifiable:
          product.product.consumerActions &&
          !product.product.consumerActionsRecord &&
          product.format.credits,
      },
    ),
  );
  return {
    findings,
    notices: correctedUnreleasedFor(product.changelog, product.format, branch),
  };
}

function collectWholeRepoMultiFindings(
  root: string,
  products: readonly ResolvedProduct[],
  notes: readonly ChangeNote[],
): string[] {
  const findings: string[] = [];
  for (const product of products) {
    const forProduct = notes.filter(
      (n) => n.products?.[product.name] !== undefined,
    );
    if (product.format.credits) {
      const links = originLinks(root);
      findings.push(...forProduct.flatMap((n) => creditRefusals(n, links)));
    }
    findings.push(...twinDeclarations(forProduct.map(noteEntries)));
  }
  return findings;
}

function unclassifiedNoteFindings(
  notes: ChangeNote[],
  productNames: string[],
): string[] {
  return notes.flatMap((n) =>
    n.release === null && !n.products && !n.unreleased
      ? [
          `${n.file}: in a multi-product repository, every note must name at least one product in \`release:\` (${productNames.join(", ")}) or state \`unreleased: <reason>\``,
        ]
      : [],
  );
}

export function checkMultiNotes(
  resolved: Resolved,
  context: {
    base: string | null;
    releases: string | null;
    squashAuthor?: string | null;
  },
): CheckResult {
  const products = resolved.products ?? [];
  const productNames = products.map((p) => p.name);
  const read = readNotes(resolved, { products: productNames });
  const findings: string[] = [
    ...read.errors,
    ...unclassifiedNoteFindings(read.notes, productNames),
    ...collectWholeRepoMultiFindings(resolved.root, products, read.notes),
  ];
  const notices: string[] = [];
  const legacyAll = read.notes.filter((n) => n.release !== null && !n.products);
  const addLegacyNotice = (count: number, onBase: boolean) => {
    if (count > 0)
      notices.push(
        `${count} waiting note(s)${onBase ? " on the base" : ""} still use single-product \`release:\` and wait to be sorted by product`,
      );
  };
  if (!context.base) {
    addLegacyNotice(legacyAll.length, false);
    return { findings, notices, skipped: "no base branch given" };
  }
  const branch = readBranch(resolved.root, context.base, context.releases);
  if ("failed" in branch)
    return { findings: [...findings, branch.failed], notices, skipped: null };
  if ("skipped" in branch) {
    addLegacyNotice(legacyAll.length, false);
    return { findings, notices, skipped: branch.skipped };
  }
  const changedSet = new Set(branch.changed);
  const branchLegacy = legacyAll.filter((n) => changedSet.has(n.file));
  for (const n of branchLegacy)
    findings.push(
      `${n.file}: in a multi-product repository, \`release:\` must map product names (${productNames.join(", ")}) to patch, minor, or major`,
    );
  addLegacyNotice(legacyAll.length - branchLegacy.length, true);
  const branchParsedNotes = branch.changed.flatMap((file) => {
    const text = isNoteFile(resolved.notes, file) ? branch.now(file) : null;
    const note =
      text === null
        ? null
        : parseNote(file, text, resolved.format, { products: productNames })
            .note;
    return note ? [{ file, note }] : [];
  });
  for (const product of products) {
    const part = checkProductOnBranch(
      product,
      productNames,
      branch,
      branchParsedNotes,
      context.base,
      context.squashAuthor ?? null,
    );
    findings.push(...part.findings);
    notices.push(...part.notices);
  }
  notices.push(...editedNoticesFor(resolved.notes, branch));
  return { findings, notices, skipped: null };
}

class MultiRefusal extends Error {}
function refuse(msg: string): never {
  throw new MultiRefusal(msg);
}

/** Reproduce a multi-product release pull request on its merge base. */
export function checkMultiReleasePullRequest(
  root: string,
  base: string,
  today = currentIso().slice(0, 10),
): ReleasePullRequestCheck {
  try {
    return reproduceMulti(root, base, today);
  } catch (error) {
    if (!(error instanceof MultiRefusal)) throw error;
    return {
      findings: [`release pull request: ${error.message}`],
      reproduced: null,
    };
  }
}

function productGainedHeading(
  product: ResolvedProduct,
  atMergeBase: (path: string) => string | null,
  now: (path: string) => string | null,
  today: string,
): { version: string; date: string } | null {
  const headings = newHeadings(
    atMergeBase(product.changelog) ?? "",
    now(product.changelog) ?? "",
    product.format,
  );
  if (headings.length > 1)
    refuse(
      `${product.changelog} gains ${headings.length} release headings; the release step writes at most one per product`,
    );
  const [h] = headings;
  if (!h) return null;
  const date = headingDate(h.title);
  const why = date === null ? "it gives no date" : dateRefusal(date, today);
  if (date === null || why !== null)
    refuse(`the new heading "## ${h.title}" cannot date the release: ${why}`);
  return { version: h.version, date };
}

function collectGainedHeadings(
  products: readonly ResolvedProduct[],
  atMergeBase: (path: string) => string | null,
  now: (path: string) => string | null,
  today: string,
): {
  gained: Map<string, { version: string; date: string }>;
  releaseDate: string;
} {
  const gained = new Map<string, { version: string; date: string }>();
  let releaseDate: string | null = null;
  for (const product of products) {
    const info = productGainedHeading(product, atMergeBase, now, today);
    if (!info) continue;
    if (releaseDate !== null && releaseDate !== info.date)
      refuse(
        `release headings disagree on the release date (${releaseDate} vs ${info.date})`,
      );
    releaseDate = info.date;
    gained.set(product.name, info);
  }
  if (!gained.size || releaseDate === null)
    refuse(
      "no product changelog gains a release heading; the release step opens a release pull request only for a release",
    );
  return { gained, releaseDate };
}

function writtenPathsForMultiRelease(
  resolvedTree: Resolved,
  result: ReturnType<typeof releaseMultiWithoutAfterVersion>,
  gained: ReadonlyMap<string, { version: string; date: string }>,
): Set<string> {
  const writtenSet = new Set<string>(result.stamped);
  for (const product of resolvedTree.products ?? []) {
    writtenSet.add(product.changelog);
    if (product.version.kind === "files")
      for (const vf of product.version.files) writtenSet.add(vf.path);
    if (product.product.consumerActionsRecord !== null)
      writtenSet.add(product.product.consumerActionsRecord);
    const expected = result.products[product.name]?.version ?? null;
    writtenSet.add(productSummaryPath(resolvedTree.notes, product.name));
    const actual = gained.get(product.name)?.version ?? null;
    if (expected !== actual)
      refuse(
        `product \`${product.name}\`: the release step releases ${expected ?? "nothing"} on its merge base, but ${product.changelog} gains ${actual ?? "nothing"}`,
      );
  }
  return writtenSet;
}

function loadMergeBaseMultiConfig(
  root: string,
  base: string,
): { mergeBase: string; config: ChangelogConfig } {
  const mergeBase =
    gitCall(root, ["merge-base", "HEAD", base])?.trim() ||
    refuse(
      `it cannot be compared with ${base} (no merge base): fetch it, or give a base git can find`,
    );
  let config: ChangelogConfig | null;
  try {
    config = configAtBase(root, mergeBase);
  } catch (error) {
    refuse(
      `the changelog configuration at its merge base is invalid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!config?.products)
    refuse("its merge base holds no multi-product changelog configuration");
  return { mergeBase, config };
}

function reproduceMulti(
  root: string,
  base: string,
  today: string,
): ReleasePullRequestCheck {
  const { mergeBase, config } = loadMergeBaseMultiConfig(root, base);
  const atMergeBase = (path: string) => fileAt(root, mergeBase, path);
  const resolvedBase = resolveConfig(root, config, atMergeBase);
  const { gained, releaseDate } = collectGainedHeadings(
    resolvedBase.products ?? [],
    atMergeBase,
    workingTree(root),
    today,
  );
  using tree = worktreeOf(root, mergeBase);
  if (tree === null)
    refuse(`git could not check its merge base ${mergeBase} out`);
  const resolvedTree = resolveConfig(tree.dir, config, workingTree(tree.dir));
  const result = releaseMultiWithoutAfterVersion({
    ...resolvedTree,
    date: releaseDate,
  });
  const writtenSet = writtenPathsForMultiRelease(resolvedTree, result, gained);
  const releasedPairs = Object.values(result.products).flatMap((p) =>
    p.version !== null ? [{ previous: p.previous, version: p.version }] : [],
  );
  const firstReleased = releasedPairs[0];
  const findings = compareWorktreeEntries(root, tree.dir, mergeBase, {
    isWritten: (path) =>
      writtenSet.has(path) || isNoteFile(resolvedTree.notes, path),
    afterVersion: config.afterVersion !== null,
    previous: firstReleased?.previous ?? "",
    version: firstReleased?.version ?? "",
    versions: releasedPairs,
  });
  const label = [...gained.entries()]
    .map(([name, info]) => `${name}=${info.version}`)
    .join(", ");
  return {
    findings: findings.map((f) => `release pull request: ${f}`),
    reproduced: { version: label, date: releaseDate },
  };
}
