// Scope: portable repository-relative path glob matcher for overlap and
// serialized-area evaluation. Pure TypeScript with zero runtime imports;
// exposes `globProblem` so callers fail closed on invalid configured globs.

const WILDCARD_RE = /[*?[\]{}]/;
const MAX_CACHED_GLOBS = 1024;
const MAX_BRACE_DEPTH = 16;
const compiledCache = new Map<string, RegExp | null>();

function cachePattern(glob: string, compiled: RegExp | null): void {
  if (compiledCache.size >= MAX_CACHED_GLOBS) {
    const firstKey = compiledCache.keys().next().value;
    if (firstKey !== undefined) compiledCache.delete(firstKey);
  }
  compiledCache.set(glob, compiled);
}

function escapeRegexChar(ch: string): string {
  return /[.+^${}()|\\/\]]/.test(ch) ? `\\${ch}` : ch;
}

function hasValidRanges(body: string): boolean {
  for (let i = 0; i + 2 < body.length; i++) {
    if (body[i + 1] !== "-") continue;
    if (body.charCodeAt(i) > body.charCodeAt(i + 2)) return false;
    i += 2;
  }
  return true;
}

function parseStar(
  glob: string,
  pos: number,
): { readonly part: string; readonly step: number } {
  if (glob[pos + 1] !== "*") return { part: "[^/]*", step: 1 };
  const atSegmentStart = pos === 0 || glob[pos - 1] === "/";
  if (atSegmentStart && glob[pos + 2] === "/") {
    return { part: "(?:[^]*/)?", step: 3 };
  }
  return { part: "[^]*", step: 2 };
}

function parseCharClass(
  glob: string,
  pos: number,
): { readonly part: string; readonly step: number } | string {
  const invert = glob[pos + 1] === "!" || glob[pos + 1] === "^";
  const bodyStart = invert ? pos + 2 : pos + 1;
  const searchFrom = glob[bodyStart] === "]" ? bodyStart + 1 : bodyStart;
  const closePos = glob.indexOf("]", searchFrom);
  if (closePos < 0) return "unclosed [";
  const raw = glob.slice(bodyStart, closePos);
  if (!hasValidRanges(raw)) return `invalid character range in [${raw}]`;
  const escaped = raw.replace(/[\\\]^]/g, "\\$&");
  const prefix = invert ? "^" : "";
  return { part: `(?!/)[${prefix}${escaped}]`, step: closePos - pos + 1 };
}

function stepBraceToken(
  ch: string,
  braceDepth: number,
):
  | {
      readonly part: string;
      readonly step: number;
      readonly depthDelta: number;
    }
  | string
  | null {
  if (ch === "{") {
    return braceDepth >= MAX_BRACE_DEPTH
      ? "brace nesting exceeds limit"
      : { part: "(?:", step: 1, depthDelta: 1 };
  }
  if (ch === "}" && braceDepth > 0)
    return { part: ")", step: 1, depthDelta: -1 };
  if (ch === "," && braceDepth > 0)
    return { part: "|", step: 1, depthDelta: 0 };
  return null;
}

function stepToken(
  glob: string,
  pos: number,
  braceDepth: number,
):
  | {
      readonly part: string;
      readonly step: number;
      readonly depthDelta: number;
    }
  | string {
  const ch = glob[pos] as string;
  if (ch === "*") return { ...parseStar(glob, pos), depthDelta: 0 };
  if (ch === "[") {
    const parsed = parseCharClass(glob, pos);
    return typeof parsed === "string" ? parsed : { ...parsed, depthDelta: 0 };
  }
  if (ch === "?") return { part: "[^/]", step: 1, depthDelta: 0 };
  const brace = stepBraceToken(ch, braceDepth);
  if (brace !== null) return brace;
  return { part: escapeRegexChar(ch), step: 1, depthDelta: 0 };
}

function buildGlobSource(
  glob: string,
):
  | { readonly ok: true; readonly source: string }
  | { readonly ok: false; readonly problem: string } {
  if (glob.trim() === "")
    return { ok: false, problem: "glob must not be empty" };
  const parts: string[] = ["^"];
  let depth = 0;
  let pos = 0;
  while (pos < glob.length) {
    const token = stepToken(glob, pos, depth);
    if (typeof token === "string") return { ok: false, problem: token };
    parts.push(token.part);
    depth += token.depthDelta;
    pos += token.step;
  }
  if (depth !== 0) return { ok: false, problem: "unclosed {" };
  parts.push("$");
  return { ok: true, source: parts.join("") };
}

/** Explain why `glob` is invalid, or return `null` when it compiles cleanly. */
export function globProblem(glob: string): string | null {
  const built = buildGlobSource(glob);
  return built.ok ? null : built.problem;
}

function compileGlob(glob: string): RegExp | null {
  const built = buildGlobSource(glob);
  if (!built.ok) return null;
  return new RegExp(built.source);
}

function lookupCompiled(glob: string): RegExp | null {
  const hit = compiledCache.get(glob);
  if (hit !== undefined) return hit;
  const compiled = compileGlob(glob);
  cachePattern(glob, compiled);
  return compiled;
}

/** Whether `path` matches `glob` (`**` spans directories, `*`/`?` stay within a segment). */
export function matchesGlob(path: string, glob: string): boolean {
  if (glob.trim() === "") return false;
  if (!WILDCARD_RE.test(glob)) return path === glob;
  return lookupCompiled(glob)?.test(path) ?? false;
}

/** The directory prefix of a glob before its first wildcard segment. */
export function staticDir(glob: string): string {
  const segments = glob.split("/");
  const fixed: string[] = [];
  for (const segment of segments.slice(0, -1)) {
    if (WILDCARD_RE.test(segment)) break;
    fixed.push(segment);
  }
  return fixed.join("/");
}

/** Strip trailing slashes from a directory path. */
export function bareDir(dir: string): string {
  let end = dir.length;
  while (end > 0 && dir[end - 1] === "/") end--;
  return dir.slice(0, end);
}

function splitFirstBraceGroup(glob: string): {
  readonly prefix: string;
  readonly parts: readonly string[];
  readonly suffix: string;
} | null {
  const open = glob.indexOf("{");
  if (open < 0) return null;
  let depth = 0;
  let start = open + 1;
  const parts: string[] = [];
  for (let i = open; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        parts.push(glob.slice(start, i));
        return {
          prefix: glob.slice(0, open),
          parts,
          suffix: glob.slice(i + 1),
        };
      }
    } else if (ch === "," && depth === 1) {
      parts.push(glob.slice(start, i));
      start = i + 1;
    }
  }
  return null;
}

/**
 * Expand top-level `{a,b}` brace groups (bounded) so slashes inside braces split cleanly.
 * Reports truncation so callers can fail closed instead of silently dropping alternatives.
 */
function expandTopLevelBraces(
  glob: string,
  limit = 64,
): { readonly branches: readonly string[]; readonly truncated: boolean } {
  const group = splitFirstBraceGroup(glob);
  if (group === null) return { branches: [glob], truncated: false };
  const branches: string[] = [];
  for (const part of group.parts) {
    if (branches.length >= limit) {
      return { branches: branches.slice(0, limit), truncated: true };
    }
    const expanded = expandTopLevelBraces(
      `${group.prefix}${part}${group.suffix}`,
      limit - branches.length,
    );
    branches.push(...expanded.branches);
    if (expanded.truncated) {
      return { branches: branches.slice(0, limit), truncated: true };
    }
  }
  return { branches, truncated: false };
}

function segmentMatchesLiteral(pattern: string, literal: string): boolean {
  if (!WILDCARD_RE.test(pattern)) return pattern === literal;
  return matchesGlob(literal, pattern);
}

function prefixCompatible(
  pattern: readonly string[],
  dirSegments: readonly string[],
  pi: number,
  di: number,
): boolean {
  if (di >= dirSegments.length) return pi < pattern.length;
  if (pi >= pattern.length) return false;
  const seg = pattern[pi] as string;
  if (seg === "**") {
    return (
      prefixCompatible(pattern, dirSegments, pi + 1, di) ||
      prefixCompatible(pattern, dirSegments, pi, di + 1)
    );
  }
  if (seg.includes("**")) return true;
  if (!segmentMatchesLiteral(seg, dirSegments[di] as string)) return false;
  return prefixCompatible(pattern, dirSegments, pi + 1, di + 1);
}

function singleGlobReachesDir(glob: string, cleanDir: string): boolean {
  if (!WILDCARD_RE.test(glob)) return glob.startsWith(`${cleanDir}/`);
  const fixed = staticDir(glob);
  if (fixed === cleanDir || fixed.startsWith(`${cleanDir}/`)) return true;
  const probes = [
    `${cleanDir}/a`,
    `${cleanDir}/a.ts`,
    `${cleanDir}/a/b`,
    `${cleanDir}/a/b/c.ts`,
    `${cleanDir}/.a`,
    `${cleanDir}/.a/b`,
  ];
  if (probes.some((probe) => matchesGlob(probe, glob))) return true;
  return prefixCompatible(glob.split("/"), cleanDir.split("/"), 0, 0);
}

/** Whether `glob` can match a path under `dir` (a directory without trailing `/`). */
export function globReachesDir(glob: string, dir: string): boolean {
  if (globProblem(glob) !== null) return false;
  const cleanDir = bareDir(dir);
  if (cleanDir === "") return true;
  const expanded = expandTopLevelBraces(glob);
  if (expanded.truncated) return true;
  return expanded.branches.some((branch) =>
    singleGlobReachesDir(branch, cleanDir),
  );
}

/** Whether two globs can match at least one common path. */
export function globsMeet(a: string, b: string): boolean {
  if (globProblem(a) !== null || globProblem(b) !== null) return false;
  if (!WILDCARD_RE.test(a)) return a === b || matchesGlob(a, b);
  if (!WILDCARD_RE.test(b)) return matchesGlob(b, a);
  const expandedA = expandTopLevelBraces(a);
  const expandedB = expandTopLevelBraces(b);
  if (expandedA.truncated || expandedB.truncated) return true;
  return expandedA.branches.some((ba) =>
    expandedB.branches.some((bb) => {
      const da = staticDir(ba);
      const db = staticDir(bb);
      if (da === "" || db === "") return true;
      return singleGlobReachesDir(ba, db) || singleGlobReachesDir(bb, da);
    }),
  );
}
