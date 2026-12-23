/**
 * Path patterns a repository declares as derived, generated, vendored or lock
 * files. A pattern without `/` matches a basename at any depth, as a
 * `.gitattributes` pattern does; a leading `/` anchors it at the root.
 */

function escapeChar(ch: string): string {
  return ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function globToken(
  body: string,
  index: number,
): { token: string; step: number } {
  const ch = body[index] as string;
  if (ch === "?") return { token: "[^/]", step: 1 };
  if (ch !== "*") return { token: escapeChar(ch), step: 1 };
  if (body[index + 1] !== "*") return { token: "[^/]*", step: 1 };
  if (body[index + 2] === "/") return { token: "(?:.*/)?", step: 3 };
  return { token: ".*", step: 2 };
}

function toRegExp(pattern: string): RegExp {
  const anchored = pattern.startsWith("/");
  const body = anchored ? pattern.slice(1) : pattern;
  let source = "";
  let i = 0;
  while (i < body.length) {
    const { token, step } = globToken(body, i);
    source += token;
    i += step;
  }
  const prefix = anchored || body.includes("/") ? "^" : "(?:^|.*/)";
  return new RegExp(`${prefix}${source}$`);
}

export function pathMatcher(
  patterns: readonly string[],
  exactPaths: readonly string[] = [],
): (path: string) => boolean {
  const compiled = patterns.map(toRegExp);
  const exact = new Set(exactPaths);
  return (path: string) =>
    exact.has(path) || compiled.some((re) => re.test(path));
}
