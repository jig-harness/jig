// Scope: portable repository-relative path glob matcher for overlap and
// serialized-area evaluation. Pure TypeScript with zero runtime imports;
// invalid globs fail closed (return false) rather than throwing.

const WILDCARD_RE = /[*?[\]{}]/;
const MAX_CACHED_GLOBS = 1024;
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
  if (glob[pos + 2] === "/") return { part: "(?:[^]*/)?", step: 3 };
  return { part: "[^]*", step: 2 };
}

function parseCharClass(
  glob: string,
  pos: number,
): { readonly part: string; readonly step: number } | null {
  const invert = glob[pos + 1] === "!" || glob[pos + 1] === "^";
  const bodyStart = invert ? pos + 2 : pos + 1;
  const searchFrom = glob[bodyStart] === "]" ? bodyStart + 1 : bodyStart;
  const closePos = glob.indexOf("]", searchFrom);
  if (closePos < 0) return { part: "\\[", step: 1 };
  const raw = glob.slice(bodyStart, closePos);
  if (!hasValidRanges(raw)) return null;
  const escaped = raw.replace(/[\\\]^]/g, "\\$&");
  const prefix = invert ? "^" : "";
  return { part: `(?!/)[${prefix}${escaped}]`, step: closePos - pos + 1 };
}

function stepToken(
  glob: string,
  pos: number,
  braceDepth: number,
): {
  readonly part: string;
  readonly step: number;
  readonly depthDelta: number;
} | null {
  const ch = glob[pos] as string;
  if (ch === "*") return { ...parseStar(glob, pos), depthDelta: 0 };
  if (ch === "[") {
    const parsed = parseCharClass(glob, pos);
    return parsed === null ? null : { ...parsed, depthDelta: 0 };
  }
  if (ch === "?") return { part: "[^/]", step: 1, depthDelta: 0 };
  if (ch === "{") return { part: "(?:", step: 1, depthDelta: 1 };
  if (ch === "}" && braceDepth > 0)
    return { part: ")", step: 1, depthDelta: -1 };
  if (ch === "," && braceDepth > 0)
    return { part: "|", step: 1, depthDelta: 0 };
  return { part: escapeRegexChar(ch), step: 1, depthDelta: 0 };
}

function compileGlob(glob: string): RegExp | null {
  const parts: string[] = ["^"];
  let depth = 0;
  let pos = 0;
  while (pos < glob.length) {
    const token = stepToken(glob, pos, depth);
    if (token === null) return null;
    parts.push(token.part);
    depth += token.depthDelta;
    pos += token.step;
  }
  if (depth !== 0) return null;
  parts.push("$");
  return new RegExp(parts.join(""));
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

/** Whether `glob` can match a path under `dir` (a directory without trailing `/`). */
export function globReachesDir(glob: string, dir: string): boolean {
  const cleanDir = bareDir(dir);
  if (cleanDir === "") return true;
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

/** Whether two globs can match at least one common path. */
export function globsMeet(a: string, b: string): boolean {
  if (!WILDCARD_RE.test(a)) return a === b || matchesGlob(a, b);
  if (!WILDCARD_RE.test(b)) return matchesGlob(b, a);
  const da = staticDir(a);
  const db = staticDir(b);
  if (da === "" || db === "") return true;
  return globReachesDir(a, db) || globReachesDir(b, da);
}
