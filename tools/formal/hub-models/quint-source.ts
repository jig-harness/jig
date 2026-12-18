/**
 * What the index needs from a Quint model: its module name and the names of
 * its top-level actions, values and variables. A line scan is enough because
 * the models keep one definition per line start and the checks only compare
 * names; Apalache remains the judge of whether the model is well formed.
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

const DEFINITION =
  /^\s*(module|action|val|var|def|pure val|pure def)\s+([A-Za-z_][A-Za-z0-9_]*)/;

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

export function readQuintSource(text: string): QuintSource {
  const found: Record<string, string[]> = {
    module: [],
    action: [],
    val: [],
    var: [],
  };
  for (const line of stripComments(text).split("\n")) {
    const match = DEFINITION.exec(line);
    const kind = match?.[1]?.replace(/^pure /, "");
    const name = match?.[2];
    if (kind === undefined || name === undefined) continue;
    found[kind]?.push(name);
  }
  return {
    modules: found.module ?? [],
    actions: found.action ?? [],
    vals: found.val ?? [],
    vars: found.var ?? [],
  };
}
