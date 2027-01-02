// Scope: what the next release builds. A product gets a new version when an
// input of one of its parts changed since the release that first carried that
// part, and only the changed parts are built again. The list names the others
// once more, as they are. A product that is given a version though nothing of it
// changed is built again whole, so that a version is always one its parts say.
import type {
  PartName,
  ReleaseManifest,
} from "../../../packages/harness/src/manifest.ts";
import { isReleased } from "../../../packages/protocol/src/build-identity.ts";
import { compareVersions } from "../../plugin/channel.ts";
import {
  changedInputs,
  commitTree,
  inputsOf,
  PRODUCT_NAMES,
  PRODUCTS,
  type ProductName,
  type Tree,
} from "./inputs.ts";

/** A release that says something else than what changed. */
export class PlanError extends Error {
  override name = "PlanError";
}

/** The products that get a new version, with that version. */
export type Versions = Readonly<Partial<Record<ProductName, string>>>;

type Parts = ReleaseManifest["parts"];
type Part = NonNullable<Parts[PartName]>;
type Bun = Part["bun"];

export const THIS_BUN: Bun = { version: Bun.version, revision: Bun.revision };

const isSameBun = (a: Bun, b: Bun): boolean =>
  a.version === b.version && a.revision === b.revision;

/** What differs between a released part and a build of it now, by name. */
export function changedSince(
  repo: string,
  part: Part,
  name: PartName,
  now: Tree,
  bun: Bun = THIS_BUN,
): string[] {
  const before = inputsOf(
    commitTree(repo, part.commit),
    name,
    part.bun.version,
  );
  const changed = changedInputs(before, inputsOf(now, name, bun.version));
  return name === "plugin" ||
    changed.includes("bun") ||
    isSameBun(part.bun, bun)
    ? changed
    : ["bun", ...changed];
}

export interface Plan {
  /** The parts that are built now. */
  readonly built: readonly PartName[];
  /** The parts that the earlier release already holds, to be named again. */
  readonly kept: Partial<Parts>;
  /** Every product of the release with its version. */
  readonly versions: Versions;
}

/** `given`, when it can follow the published `before`. */
function versionAbove(
  product: ProductName,
  given: string,
  before: string,
): string {
  if (!isReleased(given))
    throw new PlanError(
      `the ${product}'s ${given} is a build from a checkout, and ${before} is released`,
    );
  if (compareVersions(given, before) <= 0)
    throw new PlanError(`the ${product}'s ${given} is not above ${before}`);
  return given;
}

/** A product's version in this release, held to whether a part of it changed. */
function versionOfProduct(
  product: ProductName,
  given: string | undefined,
  before: string | undefined,
  changed: readonly string[],
): string {
  if (before === undefined) {
    if (given === undefined)
      throw new PlanError(`the ${product}'s first release needs a version`);
    return given;
  }
  if (given !== undefined) return versionAbove(product, given, before);
  if (changed.length > 0)
    throw new PlanError(
      `the ${product} needs a version above ${before}: ${changed.slice(0, 5).join(", ")} changed`,
    );
  return before;
}

/** Refuses a build from a checkout as the earlier release: what is named again from it would go on saying so. */
function checkPublished({ sequence, products, parts }: ReleaseManifest): void {
  if (
    [...Object.values(products), ...Object.values(parts)].some(
      ({ version }) => !isReleased(version),
    )
  )
    throw new PlanError(
      `release ${sequence} holds a build from a checkout, and a release with versions comes after a published one`,
    );
}

/** Plans the release of `now` after `previous`, which is undefined for the first one. */
export function planRelease(
  repo: string,
  now: Tree,
  given: Versions,
  previous: ReleaseManifest | undefined,
  bun: Bun = THIS_BUN,
): Plan {
  if (previous !== undefined) checkPublished(previous);
  const built: PartName[] = [];
  const kept: Record<string, Part> = {};
  const versions: Partial<Record<ProductName, string>> = {};
  for (const product of PRODUCT_NAMES) {
    const before = previous?.products[product]?.version;
    // A release has no hub until the hub's first version.
    if (product === "hub" && before === undefined && given.hub === undefined)
      continue;
    const parts = PRODUCTS[product].map((name: PartName) => {
      const part = previous?.parts[name];
      const differs =
        part === undefined ? [name] : changedSince(repo, part, name, now, bun);
      return { name, part, differs };
    });
    const changed = parts.flatMap(({ differs }) => differs);
    const isWhole = changed.length === 0 && given[product] !== undefined;
    for (const { name, part, differs } of parts)
      if (part !== undefined && differs.length === 0 && !isWhole)
        kept[name] = part;
      else built.push(name);
    versions[product] = versionOfProduct(
      product,
      given[product],
      before,
      changed,
    );
  }
  return { built, kept, versions };
}
