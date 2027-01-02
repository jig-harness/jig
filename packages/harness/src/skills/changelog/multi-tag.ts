// Multi-product tag planning: plans tags independently for every non-held
// product, sharing the per-commit check reader across products so a release
// commit that advances several products queries its required checks once.
import type { Resolved } from "../../../../../plugin/shared/changelog/config.ts";
import { ChangelogError } from "../../../../../plugin/shared/changelog/errors.ts";
import { releasedVersions } from "../../../../../plugin/shared/changelog/formats.ts";
import type { Hosting } from "../../../../../plugin/shared/changelog/hosting.ts";
import { fileAt } from "../../../../../plugin/shared/changelog/notes-dir.ts";
import { banner } from "../../shared/changelog/banner.ts";
import { pluginVersion } from "../../shared/plugin-version.ts";
import {
  commitChecksReader,
  describeTagEntry,
  entryFor,
  judgeCheck,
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
} from "./tag.ts";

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

export function planMultiTags(
  root: string,
  resolved: Resolved,
  branch: string,
  ref: string,
  sources: PlanSources,
): MultiTagPlan {
  const { hosting } = sources;
  const products = resolved.products ?? [];
  const productPlans: Record<string, ProductTagPlan> = {};
  const perProductOwed: {
    product: (typeof products)[number];
    newest: string | null;
    released: string[];
    owed: string[];
    automatic: Set<string>;
  }[] = [];

  for (const product of products) {
    if (product.held) {
      productPlans[product.name] = {
        tagPrefix: product.tagPrefix,
        changelog: product.changelog,
        held: true,
        newestTag: null,
        versions: [],
        ready: [],
      };
      continue;
    }
    const prefix = product.tagPrefix;
    const changelog = fileAt(root, ref, product.changelog) ?? "";
    const tagged = (sources.tags ?? originTags)(root, prefix);
    const newest = newestTag(tagged, prefix);
    const released = releasedVersions(changelog, product.format);
    const owed = owedVersions(released, tagged, prefix);
    const latest = released.toSorted((a, b) => Bun.semver.order(b, a))[0];
    const automatic = new Set(
      owed.filter((version) =>
        newest === null
          ? version === latest
          : Bun.semver.order(version, newest) > 0,
      ),
    );
    perProductOwed.push({ product, newest, released, owed, automatic });
  }

  const needsChecks = perProductOwed.some((item) => item.automatic.size > 0);
  const required = needsChecks
    ? requiredChecksFor(root, branch, ref, hosting)
    : null;
  const checksOf = commitChecksReader(hosting, required?.checks ?? []);

  const allVersions: TagEntry[] = [];
  const allReady: ReadyTag[] = [];

  for (const { product, newest, owed, automatic } of perProductOwed) {
    const prefix = product.tagPrefix;
    if (!owed.length) {
      productPlans[product.name] = {
        tagPrefix: prefix,
        changelog: product.changelog,
        held: false,
        newestTag: newest === null ? null : `${prefix}${newest}`,
        versions: [],
        ready: [],
      };
      continue;
    }
    const releasing = releasingCommits(
      root,
      ref,
      product.changelog,
      product.format,
      owed,
    );
    const entries: TagEntry[] = owed.map((version) => {
      const tag = `${prefix}${version}`;
      const found = releasing.get(version);
      if (!found)
        throw new ChangelogError(
          `${tag}: no commit on ${ref}'s first-parent line has its heading, which the branch's changelog holds`,
        );
      if (!automatic.has(version))
        return {
          product: product.name,
          version,
          tag,
          commit: found.commit,
          state: "manual",
          detail: "outside automatic tagging eligibility; tag it by hand",
          checks: [],
          rerun: [],
        };
      return {
        product: product.name,
        ...entryFor(version, tag, found, () =>
          (required?.checks ?? []).map((r) =>
            judgeCheck(
              r,
              checksOf(found.commit),
              resolved.config.release.rerunFailedGates,
            ),
          ),
        ),
      };
    });
    const ready = settleEntries(entries);
    productPlans[product.name] = {
      tagPrefix: prefix,
      changelog: product.changelog,
      held: false,
      newestTag: newest === null ? null : `${prefix}${newest}`,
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
    tagPrefix: resolved.tagPrefix,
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

export type { Hosting };
