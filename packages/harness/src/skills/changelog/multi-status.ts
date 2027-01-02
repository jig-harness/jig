// Multi-product status report: shows each product's current version, next
// version (respecting `first_version` and `held`), waiting notes, release run,
// and untagged releases across all non-held products.
import { integrationBranch } from "../../../../../plugin/shared/changelog/branches.ts";
import {
  type Bump,
  nextVersion,
} from "../../../../../plugin/shared/changelog/change-notes.ts";
import type { Resolved } from "../../../../../plugin/shared/changelog/config.ts";
import type {
  Hosting,
  ReleaseRun,
} from "../../../../../plugin/shared/changelog/hosting.ts";
import {
  currentVersionOf,
  readNotes,
} from "../../../../../plugin/shared/changelog/notes-dir.ts";
import { nextVersionWithFirst } from "../../../../../plugin/shared/changelog/products.ts";
import { banner } from "../../shared/changelog/banner.ts";
import { pluginVersion } from "../../shared/plugin-version.ts";
import type { PlanSources, TagState } from "./tag-plan.ts";

export type Env = Record<string, string | undefined>;

/** A released version that waits for its tag. */
export interface UntaggedVersion {
  version: string;
  tag: string;
  state: TagState;
  detail: string;
  /** The releasing commit. */
  commit: string;
  /** The required checks that failed on it, for state `failed`. */
  failing: string[];
  failureLinks?: { name: string; detail: string; url: string }[];
}

export type TagPicture =
  | { known: true; untagged: UntaggedVersion[] }
  | { known: false; detail: string };

export interface MultiStatusDeps {
  unknownRun: ReleaseRun;
  tagPicture: (root: string, sources: PlanSources, env: Env) => TagPicture;
}

export interface ProductStatus {
  format: string;
  changelog: string;
  tagPrefix: string;
  held: boolean;
  current: string;
  next: string | null;
  releasing: { file: string; release: Bump }[];
}

export interface MultiStatus {
  plugin: string | null;
  configured: boolean;
  products: Record<string, ProductStatus>;
  waiting: string[];
  legacyNotes: string[];
  errors: string[];
  integrationBranch: string | null;
  releaseRun: ReleaseRun;
  tags: TagPicture;
}

export function multiStatus(
  resolved: Resolved,
  hosting: Hosting | null,
  deps: MultiStatusDeps,
  env: Env = process.env,
  tags: PlanSources["tags"] = undefined,
): MultiStatus {
  const products = resolved.products ?? [];
  const productNames = products.map((p) => p.name);
  const { notes, errors } = readNotes(resolved, { products: productNames });
  const legacyNotes = notes
    .filter((n) => n.release !== null && !n.products)
    .map((n) => n.file);
  const waiting = notes
    .filter((n) => n.release === null && !n.products)
    .map((n) => n.file);

  const productMap: Record<string, ProductStatus> = {};
  for (const p of products) {
    const current = currentVersionOf(p);
    const releasing = notes.flatMap((n) => {
      const bump = n.products?.[p.name];
      return bump ? [{ file: n.file, release: bump }] : [];
    });
    const next = p.held
      ? null
      : nextVersionWithFirst(
          current,
          releasing.map((r) => r.release),
          p.firstVersion,
          nextVersion,
        );
    productMap[p.name] = {
      format: p.format.id,
      changelog: p.changelog,
      tagPrefix: p.tagPrefix,
      held: p.held,
      current,
      next,
      releasing,
    };
  }

  const branch = integrationBranch(resolved.root, env, hosting);
  const run =
    hosting && branch ? hosting.lastReleaseRun(branch) : deps.unknownRun;
  return {
    plugin: pluginVersion(),
    configured: true,
    products: productMap,
    waiting,
    legacyNotes,
    errors,
    integrationBranch: branch,
    releaseRun: run,
    tags: deps.tagPicture(
      resolved.root,
      { hosting, ...(tags ? { tags } : {}) },
      env,
    ),
  };
}

export function releaseRunLine(
  integrationBranch: string | null,
  releaseRun: ReleaseRun,
): string {
  return `release run${integrationBranch ? ` on ${integrationBranch}` : ""}: ${releaseRun.state} (${releaseRun.detail})${releaseRun.url ? ` ${releaseRun.url}` : ""}`;
}

export function describeMultiStatus(
  s: MultiStatus,
  describeTags: (tags: TagPicture) => string[],
): string[] {
  const lines = [banner("status")];
  for (const [name, p] of Object.entries(s.products)) {
    lines.push(
      `product ${name} (${p.tagPrefix}, ${p.format}${p.held ? ", held" : ""}): released version ${p.current}`,
    );
    if (p.held) {
      lines.push(
        `  held back (${p.releasing.length} note(s) waiting for its release)`,
      );
    } else if (p.releasing.length) {
      lines.push(
        `  next release: ${p.next ?? "unknown"}, from ${p.releasing.length} note(s):`,
        ...p.releasing.map((r) => `    ${r.file} (${r.release})`),
      );
    } else {
      lines.push("  next release: none");
    }
  }
  for (const e of s.errors) lines.push(`unreadable note: ${e}`);
  if (s.legacyNotes.length)
    lines.push(
      `unsorted single-product notes (${s.legacyNotes.length}): waiting to be assigned to products`,
    );
  if (s.waiting.length)
    lines.push(
      "waiting notes naming no product:",
      ...s.waiting.map((f) => `  ${f}`),
    );
  lines.push(
    releaseRunLine(s.integrationBranch, s.releaseRun),
    ...describeTags(s.tags),
  );
  return lines;
}
