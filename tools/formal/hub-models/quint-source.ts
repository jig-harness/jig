/**
 * What the index needs from a Quint model: its module name and the names of
 * its top-level actions, values and variables. A scan for declaration
 * keywords is enough because the checks only compare names; Apalache remains
 * the judge of whether the model is well formed.
 */

export interface QuintSource {
  /** Names after `module`, in file order. */
  readonly modules: readonly string[];
  /** Names after `action`, in file order. */
  readonly actions: readonly string[];
  /** Names after `val`, in file order. */
  readonly vals: readonly string[];
  /** Names after `var`, in file order. */
  readonly vars: readonly string[];
}

/** A declaration keyword, anywhere a declaration can begin: at a line start or
    after another declaration's `;`, `{` or `}` on the same line. */
const DEFINITION =
  /(?:^|[\s;{}])(module|action|val|var|def|pure val|pure def)\s+([A-Za-z_][A-Za-z0-9_]*)/g;

/** The source with `//` line comments and block comments blanked. */
export function stripComments(text: string): string {
  const withoutBlocks = text.replace(/\/\*[\s\S]*?\*\//g, (m) =>
    m.replace(/[^\n]/g, " "),
  );
  return withoutBlocks
    .split("\n")
    .map((line) => {
      const at = line.indexOf("//");
      return at === -1 ? line : line.slice(0, at);
    })
    .join("\n");
}

/** The source with string literals blanked, so a keyword inside one is not a
    declaration. */
function withoutStrings(text: string): string {
  return text.replace(/"(?:[^"\\\n]|\\.)*"/g, (m) => m.replace(/[^\n]/g, " "));
}

/** The declarations of `text`. With `module`, only those inside the module of
    that name (up to the next `module` declaration), so a property or action
    another module declares never stands in for this one's. */
export function readQuintSource(text: string, module?: string): QuintSource {
  const found: Record<string, string[]> = {
    module: [],
    action: [],
    val: [],
    var: [],
  };
  let current: string | undefined;
  for (const match of withoutStrings(stripComments(text)).matchAll(
    DEFINITION,
  )) {
    const kind = match[1]?.replace(/^pure /, "");
    const name = match[2];
    if (kind === undefined || name === undefined) continue;
    if (kind === "module") {
      current = name;
      found.module?.push(name);
    } else if (module === undefined || current === module)
      found[kind]?.push(name);
  }
  return {
    modules: found.module ?? [],
    actions: found.action ?? [],
    vals: found.val ?? [],
    vars: found.var ?? [],
  };
}
