// Scope: the change areas of a pull request, as the repository's own
// change-area catalog declares them at the comparison's base commit. The Hub
// reads only the fields it counts with: each area's `paths` globs and an
// optional `reviewRisk: high`. Everything else in the catalog is the plugin's.
import { globProblem, matchesGlob } from "../../../../plugin/shared/glob.ts";
import { load } from "../../../../plugin/shared/yaml.ts";

/** The catalog path of the plugin's generic change-areas skill. */
export const CHANGE_AREA_CATALOG = ".config/change-areas.yaml";

const MAX_AREAS = 256;
const MAX_GLOBS = 512;
const MAX_NAME = 128;

export interface AreaLines {
  readonly area: string;
  readonly additions: number;
  readonly deletions: number;
  readonly highRisk: boolean;
}

/** Why the areas of one comparison are not known. Never zero areas. */
export type ChangeAreaGap =
  | "no-declaration"
  | "invalid-declaration"
  | "declaration-unread";

export type ChangeAreaFacts =
  | {
      readonly state: "known";
      /** The commit whose catalog declared the areas: the comparison's base. */
      readonly revision: string;
      readonly areas: readonly AreaLines[];
      /** Each file in a high-risk area counts once, whatever its other areas. */
      readonly highRisk: {
        readonly additions: number;
        readonly deletions: number;
      };
    }
  | { readonly state: "unknown"; readonly reason: ChangeAreaGap };

interface DeclaredArea {
  readonly name: string;
  readonly globs: readonly string[];
  readonly highRisk: boolean;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function declaredArea(name: string, value: unknown): DeclaredArea | undefined {
  const area = record(value);
  const paths = area?.paths;
  if (
    !area ||
    name.length === 0 ||
    name.length > MAX_NAME ||
    !Array.isArray(paths) ||
    paths.length === 0 ||
    paths.length > MAX_GLOBS ||
    !paths.every(
      (glob) =>
        typeof glob === "string" &&
        glob.length > 0 &&
        globProblem(glob) === null,
    ) ||
    (area.reviewRisk !== undefined && area.reviewRisk !== "high")
  )
    return undefined;
  return { name, globs: paths, highRisk: area.reviewRisk === "high" };
}

/** The areas a catalog text declares, in its order, or undefined when the
 * text is not a catalog the Hub can count with. */
function declaredAreas(text: string): readonly DeclaredArea[] | undefined {
  let doc: unknown;
  try {
    doc = load(text);
  } catch (error) {
    // A catalog the parser refuses declares nothing the Hub can count with.
    if (error instanceof Error && error.name === "YAMLException")
      return undefined;
    throw error;
  }
  const areas = record(record(doc)?.areas);
  if (!areas) return undefined;
  const entries = Object.entries(areas);
  if (entries.length === 0 || entries.length > MAX_AREAS) return undefined;
  const declared = entries.map(([name, value]) => declaredArea(name, value));
  return declared.every((area) => area !== undefined) ? declared : undefined;
}

interface ChangedFile {
  readonly path: string;
  readonly previousPath?: string;
  readonly additions: number;
  readonly deletions: number;
}

/** Lines per declared area. A renamed file belongs to the areas of both of
 * its names, and its lines count once in each of them. */
function areaLines(
  files: readonly ChangedFile[],
  areas: readonly DeclaredArea[],
  revision: string,
): ChangeAreaFacts {
  const totals = new Map<string, { additions: number; deletions: number }>();
  const highRisk = { additions: 0, deletions: 0 };
  for (const file of files) {
    const names = file.previousPath
      ? [file.path, file.previousPath]
      : [file.path];
    const matched = areas.filter(({ globs }) =>
      names.some((name) => globs.some((glob) => matchesGlob(name, glob))),
    );
    for (const { name } of matched) {
      const total = totals.get(name) ?? { additions: 0, deletions: 0 };
      total.additions += file.additions;
      total.deletions += file.deletions;
      totals.set(name, total);
    }
    if (matched.some((area) => area.highRisk)) {
      highRisk.additions += file.additions;
      highRisk.deletions += file.deletions;
    }
  }
  return {
    state: "known",
    revision,
    areas: areas.flatMap(({ name, highRisk: risky }) => {
      const total = totals.get(name);
      return total ? [{ area: name, ...total, highRisk: risky }] : [];
    }),
    highRisk,
  };
}

/** What one read of the catalog declares: its areas, or why there are none
 * to count with. The text is `null` when the base commit has no catalog, and
 * `undefined` when the read failed. */
export type Declaration = readonly DeclaredArea[] | ChangeAreaGap;

export function declaration(catalog: string | null | undefined): Declaration {
  if (catalog === undefined) return "declaration-unread";
  if (catalog === null) return "no-declaration";
  return declaredAreas(catalog) ?? "invalid-declaration";
}

/** The facts of one comparison against a catalog's declaration. */
export function changeAreaFacts(
  declared: Declaration,
  files: readonly ChangedFile[],
  revision: string,
): ChangeAreaFacts {
  return typeof declared === "string"
    ? { state: "unknown", reason: declared }
    : areaLines(files, declared, revision);
}
