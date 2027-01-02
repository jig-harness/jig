// Multi-product tag planning: plans tags independently for every non-held
// product, sharing the per-commit check reader across products so a release
// commit that advances several products queries its required checks once.
import type { Resolved } from "../../../../../plugin/shared/changelog/config.ts";
import { releasedVersions } from "../../../../../plugin/shared/changelog/formats.ts";
import { fileAt } from "../../../../../plugin/shared/changelog/notes-dir.ts";
import type { ResolvedProduct } from "../../../../../plugin/shared/changelog/products.ts";
import { banner } from "../../shared/changelog/banner.ts";
import { pluginVersion } from "../../shared/plugin-version.ts";
import {
  automaticOwedVersions,
  buildTagEntries,
  commitChecksReader,
  describeTagEntry,
  newestTag,
  originTags,
  owedVersions,
  type PlanSources,
  type ReadyTag,
  releasingCommits,
  requiredChecksFor,
  settleEntries,
  type TagEntry,
  type TagPlan,
} from "./tag-plan.ts";

export interface ProductTagPlan {
  tagPrefix: string;
  changelog: string;
  held: boolean;
  newestTag: string | null;
  versions: TagEntry[];
  ready: ReadyTag[];
}

export interface MultiTagPlan extends TagPlan {
  products: Record<string, ProductTagPlan>;
}

export function isMultiTagPlan(plan: TagPlan): plan is MultiTagPlan {
  return "products" in plan;
}

interface PendingProductTags {
  product: ResolvedProduct;
  newest: string | null;
  owed: string[];
  automatic: Set<string>;
}

function emptyProductPlan(
  product: ResolvedProduct,
  newest: string | null,
): ProductTagPlan {
  return {
    tagPrefix: product.tagPrefix,
    changelog: product.changelog,
    held: product.held,
    newestTag: newest === null ? null : `${product.tagPrefix}${newest}`,
    versions: [],
    ready: [],
  };
}

function collectPendingProductTags(
  root: string,
  ref: string,
  products: readonly ResolvedProduct[],
  sources: PlanSources,
): {
  productPlans: Record<string, ProductTagPlan>;
  pending: PendingProductTags[];
} {
  const productPlans: Record<string, ProductTagPlan> = {};
  const pending: PendingProductTags[] = [];
  for (const product of products) {
    if (product.held) {
      productPlans[product.name] = emptyProductPlan(product, null);
      continue;
    }
    const prefix = product.tagPrefix;
    const changelog = fileAt(root, ref, product.changelog) ?? "";
    const tagged = (sources.tags ?? originTags)(root, prefix);
    const newest = newestTag(tagged, prefix);
    const released = releasedVersions(changelog, product.format);
    const owed = owedVersions(released, tagged, prefix);
    const automatic = automaticOwedVersions(released, owed, newest);
    pending.push({ product, newest, owed, automatic });
  }
  return { productPlans, pending };
}

export function planMultiTags(
  root: string,
  resolved: Resolved,
  branch: string,
  ref: string,
  sources: PlanSources,
): MultiTagPlan {
  const { hosting } = sources;
  const { productPlans, pending } = collectPendingProductTags(
    root,
    ref,
    resolved.products ?? [],
    sources,
  );
  const needsChecks = pending.some((item) => item.automatic.size > 0);
  const required = needsChecks
    ? requiredChecksFor(root, branch, ref, hosting)
    : null;
  const checksOf = commitChecksReader(hosting, required?.checks ?? []);
  const allVersions: TagEntry[] = [];
  const allReady: ReadyTag[] = [];

  for (const { product, newest, owed, automatic } of pending) {
    if (!owed.length) {
      productPlans[product.name] = emptyProductPlan(product, newest);
      continue;
    }
    const releasing = releasingCommits(
      root,
      ref,
      product.changelog,
      product.format,
      owed,
    );
    const entries = buildTagEntries({
      owed,
      prefix: product.tagPrefix,
      ref,
      releasing,
      automatic,
      requiredChecks: required?.checks ?? [],
      checksOf,
      rerunFailedGates: resolved.config.release.rerunFailedGates,
      product: product.name,
    });
    const ready = settleEntries(entries);
    productPlans[product.name] = {
      ...emptyProductPlan(product, newest),
      versions: entries,
      ready,
    };
    allVersions.push(...entries);
    allReady.push(...ready);
  }

  return {
    plugin: pluginVersion(),
    configured: true,
    branch,
    ref,
    tagPrefix: null,
    newestTag: null,
    requiredChecks: required
      ? {
          source: required.source,
          names: required.checks.map((c) => c.name),
        }
      : null,
    versions: allVersions,
    ready: allReady,
    reruns: [],
    products: productPlans,
  };
}

/** Re-settle every product's entries and rebuild top-level `ready` after `--rerun`. */
export function settleMultiPlan(plan: MultiTagPlan): void {
  const ready: ReadyTag[] = [];
  for (const p of Object.values(plan.products)) {
    p.ready = settleEntries(p.versions);
    ready.push(...p.ready);
  }
  plan.ready = ready;
}

export function describeMultiPlan(plan: MultiTagPlan): string[] {
  const lines = [
    banner("tag"),
    `integration branch: ${plan.branch} (${plan.ref})`,
  ];
  if (plan.requiredChecks)
    lines.push(
      `required checks (${plan.requiredChecks.source}): ${plan.requiredChecks.names.join(", ") || "none"}`,
    );
  for (const [name, p] of Object.entries(plan.products)) {
    if (p.held) {
      lines.push(`product ${name} (${p.tagPrefix}): held`);
      continue;
    }
    lines.push(
      `product ${name} (${p.tagPrefix}): newest tag ${p.newestTag ?? "none"}`,
    );
    if (!p.versions.length) {
      lines.push("  nothing to tag");
      continue;
    }
    lines.push(...p.versions.flatMap(describeTagEntry).map((l) => `  ${l}`));
  }
  for (const r of plan.reruns)
    lines.push(
      r.requested
        ? `re-run requested: workflow run ${r.run}`
        : `re-run refused: workflow run ${r.run} (${r.detail})`,
    );
  return lines;
}
