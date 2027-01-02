// Scope: the product changelog(s), the change notes under changes/, and any
// version files named by the `changelog:` section of .config/jig.yaml. For
// file-versioned products, every current manifest version has a section; for
// tag-versioned products, the newest `<tag_prefix>x.y.z` git tag (when one
// exists) has a section in that product's changelog, so every shipped release
// says what changed and what a consumer must do. A branch adds a change note
// rather than editing a changelog or version, which the release step
// (scripts/release.ts) writes after the merge. The branch is held to the
// section its base holds and is compared with its merge base with
// $JIG_CHANGE_NOTES_BASE, else the base of the pull request that started the
// CI job, else main.
// Exit 1 when the current or newest tagged version has no section, version
// files disagree, a note is malformed or a branch rule fails; 2 when a file
// cannot be read.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cli } from "../lib/cli.ts";
import { prose } from "../lib/files.ts";
import { checkBase } from "../plugin/shared/changelog/branches.ts";
import { checkBranch } from "../packages/harness/src/skills/changelog/check.ts";
import {
  loadResolved,
  type Resolved,
} from "../plugin/shared/changelog/config.ts";
import {
  currentVersionOf,
  readNotes,
  tryGit,
} from "../plugin/shared/changelog/notes-dir.ts";
import type { ResolvedProduct } from "../plugin/shared/changelog/products.ts";

export const BASE_ENV = "JIG_CHANGE_NOTES_BASE";

/**
 * The `## [x.y.z]` section headings of a Keep a Changelog file, in order. A
 * heading inside a fenced code block is an example, not a section.
 */
export function changelogVersions(content: string): string[] {
  return [...prose(content).matchAll(/^## \[([^\]]+)\]/gm)].map(
    (m) => m[1] ?? "",
  );
}

function readMergedTags(root: string): string[] | null {
  const output = tryGit(root, ["tag", "--list", "--merged", "HEAD"]);
  if (output === null) {
    console.error(
      "could not list merged git tags (`git tag --list --merged HEAD` failed); cannot verify tag-versioned changelog sections",
    );
    return null;
  }
  return output.split("\n").filter(Boolean);
}

function checkProductVersionSection(
  root: string,
  product: ResolvedProduct,
  mergedTags: readonly string[] | null,
): boolean {
  const headings = changelogVersions(
    readFileSync(join(root, product.changelog), "utf8"),
  );
  if (product.version.kind === "files") {
    let version: string;
    try {
      version = currentVersionOf(product);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return false;
    }
    if (!headings.includes(version)) {
      console.error(
        `${product.changelog} has no "## [${version}]" section for product \`${product.name}\`: the release step (scripts/release.ts) writes it from the change notes`,
      );
      return false;
    }
    return true;
  }
  if (mergedTags === null) return false;
  const newestTagged = mergedTags
    .filter((tag) => tag.startsWith(product.tagPrefix))
    .map((tag) => tag.slice(product.tagPrefix.length))
    .filter((ver) => /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(ver))
    .toSorted((a, b) => Bun.semver.order(b, a))[0];
  if (newestTagged !== undefined && !headings.includes(newestTagged)) {
    console.error(
      `${product.changelog} has no "## [${newestTagged}]" section for product \`${product.name}\` (tag ${product.tagPrefix}${newestTagged}): the release step (scripts/release.ts) writes it from the change notes`,
    );
    return false;
  }
  return true;
}

function checkMultiProductChangelogs(
  root: string,
  products: readonly ResolvedProduct[],
): string | null {
  const needsTags = products.some((p) => p.version.kind !== "files");
  const mergedTags = needsTags ? readMergedTags(root) : [];
  if (mergedTags === null) return null;
  for (const product of products) {
    if (!checkProductVersionSection(root, product, mergedTags)) return null;
  }
  return products.map((p) => p.name).join(", ");
}

function checkSingleProductChangelog(
  root: string,
  resolved: Resolved,
): string | null {
  let version: string;
  try {
    version = currentVersionOf(resolved);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return null;
  }
  const headings = changelogVersions(
    readFileSync(join(root, resolved.changelog), "utf8"),
  );
  if (!headings.includes(version)) {
    console.error(
      `${resolved.changelog} has no "## [${version}]" section for the current plugin version: the release step (scripts/release.ts) writes it from the change notes`,
    );
    return null;
  }
  return version;
}

function formatOkSummary(
  resolved: Resolved,
  summaryVersion: string,
  skipped: string | null,
  configured: boolean,
): string {
  const multi = resolved.products !== undefined;
  const branchClause = skipped
    ? ` (branch checks skipped: ${skipped})`
    : configured
      ? multi
        ? "; the branch leaves versions and changelog sections to the release step"
        : "; the branch leaves the version and the changelog's sections to the release step"
      : " (the base does not hold the changelog section yet, so the branch rules start with the merge that adds it)";
  return multi
    ? `changelog: OK — products (${summaryVersion}) and every change note read${branchClause}`
    : `changelog: OK — both plugin manifests carry ${summaryVersion}, ${resolved.changelog} has its section, and every change note reads${branchClause}`;
}

export function checkChangelog(
  root = ".",
  env: Record<string, string | undefined> = process.env,
): number {
  const resolved = loadResolved(root, env);
  if (resolved === null) {
    console.error(
      "the changelog skill is not configured: .config/jig.yaml has no changelog.file or changelog.products",
    );
    return 1;
  }
  const summaryVersion =
    resolved.products !== undefined
      ? checkMultiProductChangelogs(root, resolved.products)
      : checkSingleProductChangelog(root, resolved);
  if (summaryVersion === null) return 1;
  const explicit = env[BASE_ENV] || null;
  const { findings, notices, skipped, configured } = checkBranch(
    root,
    checkBase(root, explicit, env),
    env,
    explicit !== null,
  );
  // Until the base holds the section, the notes are still held to the
  // section the branch proposes.
  if (!configured) {
    const productNames = resolved.products?.map((p) => p.name);
    findings.push(
      ...readNotes(
        resolved,
        productNames ? { products: productNames } : undefined,
      ).errors,
    );
  }
  for (const n of notices) console.log(`note: ${n}`);
  for (const f of findings) console.error(f);
  if (findings.length) return 1;
  console.log(formatOkSummary(resolved, summaryVersion, skipped, configured));
  return 0;
}
if (import.meta.main) cli(() => checkChangelog(process.argv[2]));
