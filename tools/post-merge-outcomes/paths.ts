/**
 * Path patterns a repository declares as derived, generated, vendored or lock
 * files. A pattern without `/` matches a basename at any depth, as a
 * `.gitattributes` pattern does; a leading `/` anchors it at the root.
 */
function toRegExp(pattern: string): RegExp {
  const anchored = pattern.startsWith("/");
  const body = anchored ? pattern.slice(1) : pattern;
  let source = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] as string;
    if (ch === "*") {
      if (body[i + 1] === "*") {
        i++;
        if (body[i + 1] === "/") {
          i++;
          source += "(?:.*/)?";
        } else source += ".*";
      } else source += "[^/]*";
    } else if (ch === "?") source += "[^/]";
    else source += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  const prefix = anchored || body.includes("/") ? "^" : "(?:^|.*/)";
  return new RegExp(`${prefix}${source}$`);
}

export function pathMatcher(
  patterns: readonly string[],
): (path: string) => boolean {
  const compiled = patterns.map(toRegExp);
  return (path: string) => compiled.some((re) => re.test(path));
}
