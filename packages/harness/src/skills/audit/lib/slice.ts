/**
 * Module-scoped slicing of an audit draft YAML so each parallel survey
 * subagent receives only the criteria of its assigned modules, preserving the
 * `# snapshot:` header, metadata, probe decisions, ceilings and prior comments
 * so sliced drafts remain directly compatible with `record.ts fill` and
 * `record.ts merge`.
 */
import { declinedEntryLines, parseRecord } from "./record.ts";

/** A draft whose layout the slicer cannot take: refused, never returned whole. */
class SliceError extends Error {
  override name = "SliceError";
}

export interface SurveySliceSpec {
  id: string;
  file: string;
  prompt: string;
  modules: readonly string[];
}

/** The 4 canonical survey prompts and the modules each owns (`references/survey-prompts/`). */
export const SURVEY_SLICES: readonly SurveySliceSpec[] = [
  {
    id: "01",
    file: "survey-01.yaml",
    prompt: "01-agent-scaffolding.md",
    modules: ["M0"],
  },
  {
    id: "02",
    file: "survey-02.yaml",
    prompt: "02-docs-governance.md",
    modules: ["M4", "M5", "M6"],
  },
  {
    id: "03",
    file: "survey-03.yaml",
    prompt: "03-automation-enforcement.md",
    modules: ["M1", "M2", "M3", "M10", "M12", "M13", "M14", "M15", "M16"],
  },
  {
    id: "04",
    file: "survey-04.yaml",
    prompt: "04-review-learning-loop.md",
    modules: ["M7", "M8", "M9", "M11"],
  },
];

const MODULE_COMMENT = /^\s+#\s+(M\d+)\b/;
/** The `criteria:` section's key, tolerating quotes and a trailing comment. */
const CRITERIA_SECTION = /^\s*["']?criteria["']?\s*:(?:\s*#.*)?\s*$/;
const CRITERIA_ANY = /^\s*["']?criteria["']?\s*:/;
const DECLINED_ANY = /^\s*["']?declined["']?\s*:/;
const CRITERION_KEY = /^ +["']?(M\d+)\/[a-z0-9-]+["']?\s*:/;
const TOP_LEVEL_KEY = /^[A-Za-z_][\w-]*:/;

function lineModuleId(line: string): string | null {
  return (
    MODULE_COMMENT.exec(line)?.[1] ?? CRITERION_KEY.exec(line)?.[1] ?? null
  );
}

function sliceCriteriaSection(
  lines: readonly string[],
  start: number,
  allowed: ReadonlySet<string>,
): { kept: string[]; nextIndex: number } {
  const kept: string[] = [];
  let keepCurrent = false;
  let i = start;
  for (; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (TOP_LEVEL_KEY.test(line)) break;
    const mod = lineModuleId(line);
    if (mod !== null) keepCurrent = allowed.has(mod);
    if (keepCurrent) kept.push(line);
  }
  return { kept, nextIndex: i };
}

function skipDeclinedSection(lines: readonly string[], start: number): number {
  let i = start + 1;
  while (i < lines.length && !TOP_LEVEL_KEY.test(lines[i] ?? "")) i++;
  return i;
}

/**
 * Slice a draft YAML string to keep only criteria belonging to `moduleIds`.
 * Preserves top-level comments (`# snapshot:`), metadata, and per-criterion
 * comments/ceilings so the slice parses as a valid partial draft for `merge`.
 */
export function sliceDraftText(
  source: string,
  moduleIds: readonly string[],
  file: string,
): string {
  // Validate the source draft first so malformed inputs fail loudly.
  const record = parseRecord(source, file);
  const allowed = new Set(moduleIds);
  const lines = source.split("\n");
  const criteriaAt = lines.findIndex((line) => CRITERIA_SECTION.test(line));
  if (criteriaAt < 0) {
    // A criteria mapping the line slicer cannot see is refused, never
    // returned whole: that would hand a worker criteria it does not own.
    if (record.criteria.size > 0 || lines.some((l) => CRITERIA_ANY.test(l)))
      throw new SliceError(
        `${file}: unsupported draft layout: criteria is not a block mapping`,
      );
    return source;
  }

  const { kept, nextIndex } = sliceCriteriaSection(
    lines,
    criteriaAt + 1,
    allowed,
  );
  const out = [...lines.slice(0, criteriaAt + 1), ...kept];
  let rest = nextIndex;
  if (DECLINED_ANY.test(lines[rest] ?? "")) {
    // A decline the slice does not cover is dropped; one whose refs all
    // belong to the kept modules is carried over, so the slice never
    // resets the team's decisions for every module.
    const keptDeclined = record.declined.filter((entry) =>
      entry.refs.every((ref) => {
        const module = /^(M\d+)\//.exec(ref)?.[1];
        return module === undefined || allowed.has(module);
      }),
    );
    out.push(
      ...(keptDeclined.length === 0
        ? ["declined: []"]
        : ["declined:", ...keptDeclined.flatMap((e) => declinedEntryLines(e))]),
    );
    rest = skipDeclinedSection(lines, rest);
  }
  out.push(...lines.slice(rest));

  const sliced = `${out.join("\n").trimEnd()}\n`;
  // Verify the sliced draft parses cleanly as a partial audit record and
  // that the criteria it emits are exactly the selected modules': a layout
  // the slicer missed must fail rather than hand a worker a foreign criterion.
  const reparsed = parseRecord(sliced, file);
  for (const key of reparsed.criteria.keys()) {
    const module = /^(M\d+)\//.exec(key)?.[1];
    if (module === undefined || !allowed.has(module))
      throw new SliceError(
        `${file}: unsupported draft layout: slicing kept ${key}, which ${moduleIds.join(",")} does not own`,
      );
  }
  return sliced;
}

export interface SlicedSurvey {
  id: string;
  file: string;
  prompt: string;
  modules: readonly string[];
  criteria: number;
  unscored: number;
  bytes: number;
  text: string;
}

/** Slice `source` into one partial draft per canonical survey prompt. */
export function sliceDraftForSurveys(
  source: string,
  file: string,
): SlicedSurvey[] {
  return SURVEY_SLICES.map((spec) => {
    const text = sliceDraftText(source, spec.modules, file);
    const parsed = parseRecord(text, `${file}:${spec.id}`);
    let unscored = 0;
    for (const entry of parsed.criteria.values()) {
      if (entry.score === null) unscored++;
    }
    return {
      id: spec.id,
      file: spec.file,
      prompt: spec.prompt,
      modules: spec.modules,
      criteria: parsed.criteria.size,
      unscored,
      bytes: Buffer.byteLength(text, "utf8"),
      text,
    };
  });
}
