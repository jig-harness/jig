/**
 * Who tests each changed path, by the change-area catalog of its commit. A
 * path has a test owner when one of its areas names its own tests. A path
 * without one is owed every test, as Jig's router has it, unless all its
 * areas are prose. An area that asks for every test itself, by the deepest
 * profile, made that choice, so its paths lack no owner.
 */
import {
  ownTestDirs,
  untestedFiles,
} from "../../../scripts/area-validation.ts";
import {
  type Catalog,
  deepestProfile,
} from "../../../plugin/skills/change-areas/scripts/lib/catalog.ts";
import { matchSeedAreas } from "../../../plugin/skills/change-areas/scripts/lib/resolve.ts";
import { byCodeUnit } from "../../../plugin/dispatch/lib/progress-review-digest.ts";
import type { Routing } from "./routing.ts";

/** In the order the groups are listed. */
const OWNERS = [
  /** An area of the path names its own tests. */
  "own-tests",
  /** None does, and nothing says that was meant. */
  "missing",
  /** None does, and an area asks for every test instead. */
  "every-test",
  /** Every area of the path is prose, or only a generator reads it. */
  "not-needed",
  /** No area holds the path. */
  "no-area",
] as const;

export type Owner = (typeof OWNERS)[number];

/** The changed paths that share their areas, and so their owner. */
export interface OwnershipGroup {
  owner: Owner;
  areas: string[];
  /** The directories of the areas' own tests; absent when there are none. */
  tests?: string[];
  /** How many changed paths. */
  paths: number;
  /** Where they are. For paths without an owner these are places that could be given one. */
  under: string[];
}

/** Answers for one catalog and one tree. */
export class Ownership {
  private readonly routing: Routing;
  /** The catalog without its generators: a generator's source makes a file no part of its area. */
  private readonly members: Catalog;
  private readonly deepest: string | undefined;
  private readonly owned = new Map<string, boolean>();

  constructor(routing: Routing) {
    this.routing = routing;
    this.members = {
      ...routing.catalog,
      areas: Object.fromEntries(
        Object.entries(routing.catalog.areas).map(
          ([id, { generated: _, ...area }]) => [id, area],
        ),
      ),
    };
    this.deepest = deepestProfile(routing.catalog);
  }

  private areasOf(path: string): string[] {
    return [...matchSeedAreas([path], this.members)];
  }

  private testsOf(areas: string[]): string[] {
    const dirs = areas.flatMap((id) => ownTestDirs(this.members.areas[id]));
    return [...new Set(dirs)].sort(byCodeUnit);
  }

  /** Whether an area of `areas` asks for every test itself. */
  private asksForAll(areas: string[]): boolean {
    return areas.some(
      (id) => this.members.areas[id]?.validation?.profile === this.deepest,
    );
  }

  private ownerOf(path: string, areas: string[]): Owner {
    if (this.routing.resolution.unmatched.includes(path)) return "no-area";
    if (this.testsOf(areas).length > 0) return "own-tests";
    if (this.asksForAll(areas)) return "every-test";
    return untestedFiles([path], this.routing.catalog).length > 0
      ? "missing"
      : "not-needed";
  }

  /** Whether `path`, changed or not, has tests by its areas' own word. */
  private isOwned(path: string): boolean {
    const known = this.owned.get(path);
    if (known !== undefined) return known;
    const areas = this.areasOf(path);
    const owned = this.testsOf(areas).length > 0 || this.asksForAll(areas);
    this.owned.set(path, owned);
    return owned;
  }

  /**
   * The largest directory around `path` in which nothing has a test owner, or
   * the path itself. It depends on the catalog and the tree and not on what
   * else the change holds, so one gap has one name in every case.
   */
  private placeOf(path: string): string {
    const { tracked } = this.routing;
    for (
      let end = path.indexOf("/");
      end >= 0;
      end = path.indexOf("/", end + 1)
    ) {
      const dir = path.slice(0, end + 1);
      if (!tracked.some((file) => file.startsWith(dir) && this.isOwned(file)))
        return dir;
    }
    return path;
  }

  /** The changed paths in groups, and how many there are. */
  groups(): OwnershipGroup[] {
    const groups = new Map<string, { group: OwnershipGroup; held: string[] }>();
    for (const path of this.routing.names) {
      const areas = this.areasOf(path);
      const owner = this.ownerOf(path, areas);
      const key = [owner, ...areas].join(" ");
      const tests = this.testsOf(areas);
      const known = groups.get(key) ?? {
        group: {
          owner,
          areas,
          ...(tests.length > 0 ? { tests } : {}),
          paths: 0,
          under: [],
        },
        held: [],
      };
      known.group.paths += 1;
      known.held.push(path);
      groups.set(key, known);
    }
    return [...groups.values()]
      .map(({ group, held }) => ({ ...group, under: this.under(group, held) }))
      .sort(
        (a, b) =>
          OWNERS.indexOf(a.owner) - OWNERS.indexOf(b.owner) ||
          (a.areas.join() < b.areas.join() ? -1 : 1),
      );
  }

  private under({ owner }: OwnershipGroup, held: string[]): string[] {
    return owner === "missing" || owner === "no-area"
      ? [...new Set(held.map((path) => this.placeOf(path)))].sort(byCodeUnit)
      : [commonPlace(held)];
  }
}

/** The closest directory that holds all of `paths`, `./` when only the root does, or the one path itself. */
function commonPlace(paths: string[]): string {
  const [first = "", ...others] = paths;
  if (others.length === 0) return first;
  let end = first.length;
  while (
    end > 0 &&
    (first[end - 1] !== "/" ||
      !others.every((path) => path.startsWith(first.slice(0, end))))
  )
    end--;
  return end === 0 ? "./" : first.slice(0, end);
}
