export interface ProtectedPathRule {
  readonly exclude: boolean;
  matches(path: string): boolean;
}

export function protectionRule(
  pattern: string,
  compile: (pattern: string) => ProtectedPathRule["matches"],
): ProtectedPathRule {
  const exclude = pattern.startsWith("!");
  return { exclude, matches: compile(protectionGlob(pattern)) };
}

export function protectionGlob(pattern: string): string {
  return pattern.startsWith("!") ? pattern.slice(1) : pattern;
}

export function canExceptPath(path: string): boolean {
  return (
    !/[^A-Za-z0-9._/-]/.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== "..")
  );
}

/** Fixed protections outrank exclusions. An exclusion requires regular-file evidence. */
export function isProtectedPath(
  path: string,
  fixed: boolean,
  regular: boolean,
  rules: readonly ProtectedPathRule[],
): boolean {
  if (fixed) return true;
  if (!rules.some((rule) => !rule.exclude && rule.matches(path))) return false;
  return (
    !regular ||
    !canExceptPath(path) ||
    !rules.some((rule) => rule.exclude && rule.matches(path))
  );
}
