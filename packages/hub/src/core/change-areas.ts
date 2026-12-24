// Scope: the change areas of a pull request, as the repository's own
// change-area catalog declares them at the comparison's base commit. The
// repository names its catalog in `.config/jig.yaml` as
// `drive.change_areas_catalog`; a repository that names none declares no
// areas. The Hub reads only the fields it counts with: each area's `paths`
// globs and an optional `reviewRisk: high`. Everything else is the plugin's.
import { globToRegExp } from "../../../../plugin/shared/glob.ts";
import { load } from "../../../../plugin/shared/yaml.ts";

const MAX_AREAS = 256;
/** Across the whole catalog, so a comparison's matching work stays bounded:
 * at most 1,024 compiled globs for each name of each changed file. */
const MAX_GLOBS = 1024;
const MAX_NAME = 128;
const MAX_PATH = 512;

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
  readonly matchers: readonly RegExp[];
  readonly highRisk: boolean;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Whether a glob's compiled pattern matches in bounded time: one `*` within
 * a path segment, `**` only as a whole segment and only once, and one brace
 * group of plain alternatives. Wider shapes backtrack on long names, and the
 * plugin's own catalogs need none. */
function boundedShape(glob: string): boolean {
  const braces = glob.split("{").length - 1;
  if (braces > 1 || (braces === 1 && /\{[^}]*[*{]/.test(glob))) return false;
  let spans = 0;
  for (const segment of glob.split("/")) {
    if (segment === "**") spans += 1;
    else if (segment.indexOf("*") !== segment.lastIndexOf("*")) return false;
  }
  return spans <= 1;
}

function compiled(glob: unknown): RegExp | undefined {
  if (
    typeof glob !== "string" ||
    glob.length === 0 ||
    glob.length > MAX_PATH ||
    !boundedShape(glob)
  )
    return undefined;
  try {
    return globToRegExp(glob);
  } catch (error) {
    // The plugin's compiler refuses a glob that compiles to no pattern.
    if (error instanceof Error) return undefined;
    throw error;
  }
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
    (area.reviewRisk !== undefined && area.reviewRisk !== "high")
  )
    return undefined;
  const matchers = paths.map(compiled);
  return matchers.every((matcher) => matcher !== undefined)
    ? { name, matchers, highRisk: area.reviewRisk === "high" }
    : undefined;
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
  const globs = entries.reduce((sum, [, value]) => {
    const paths = record(value)?.paths;
    return sum + (Array.isArray(paths) ? paths.length : 0);
  }, 0);
  if (globs > MAX_GLOBS) return undefined;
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
    const matched = areas.filter(({ matchers }) =>
      names.some((name) => matchers.some((matcher) => matcher.test(name))),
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

/** The catalog path that a `.config/jig.yaml` text names: a repository-relative
 * path, or why there is no catalog to read. A repository without the file or
 * the setting declares no areas. */
export function catalogPath(
  config: string | null | undefined,
): { readonly path: string } | ChangeAreaGap {
  if (config === undefined) return "declaration-unread";
  if (config === null) return "no-declaration";
  let doc: unknown;
  try {
    doc = load(config);
  } catch (error) {
    if (error instanceof Error && error.name === "YAMLException")
      return "invalid-declaration";
    throw error;
  }
  const root = record(doc);
  const drive = root?.drive;
  if (!root || (drive !== undefined && !record(drive)))
    return "invalid-declaration";
  const named = record(drive)?.change_areas_catalog;
  if (named === undefined) return "no-declaration";
  const path = typeof named === "string" ? named.replace(/^\.\//, "") : "";
  return path.length > 0 &&
    path.length <= MAX_PATH &&
    !path.includes("\0") &&
    path
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
    ? { path }
    : "invalid-declaration";
}
