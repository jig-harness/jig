import { readFileSync } from "node:fs";
import { relative } from "node:path";
import * as ts from "typescript/unstable/ast";

/** Canonical relative specifier used by `lib/state/*.ts` modules importing `fail`. */
export const FAIL_MODULE_SPECIFIER =
  "../../../../../../../plugin/shared/drive/cli.ts";

export const DRIVER_BARE_LITERAL_HINTS = [
  "Use the matching exported constant instead (MAX_ROUNDS_EXIT /",
  "SINGLE_INSTANCE_LOCK_EXIT / WORKTREE_UNCLEAN_EXIT / STALLED_EXIT /",
  "PASS_DEADLINE_EXIT / QUOTA_PARKED_EXIT) — see",
  "skills/drive-pr/lib/status/terminal-states.ts for why this",
  "binding exists.",
] as const;

export const LEASE_BARE_LITERAL_HINTS = [
  "Use the matching exported constant instead (SESSION_LEASE_HELD_EXIT /",
  "DRIVE_HELD_ELSEWHERE_EXIT) — see skills/drive-pr/lib/state/lease-model.ts",
  "for why this binding exists.",
] as const;

export const DRIVE_STATUS_BARE_LITERAL_HINTS = [
  "Use the matching exported constant instead (SESSION_LEASE_HELD_EXIT /",
  "DRIVE_HELD_ELSEWHERE_EXIT) — see skills/drive-pr/lib/",
  "state/lease.ts for why this binding exists.",
] as const;

export interface BareLiteralExit {
  readonly line: number;
  readonly value: number;
  /** Which code-bound shape bypassed the named constant: `return`, `.code`
   * `comparison`, local reporter `call` (`emit(...)`), or imported `fail`. */
  readonly kind: "return" | "comparison" | "call" | "fail";
}

/** Render a `BareLiteralExit` back to the syntax shape it was found in. */
export function describeBareLiteralExit({
  value,
  kind,
}: BareLiteralExit): string {
  switch (kind) {
    case "return":
      return `return ${value};`;
    case "comparison":
      return `.code === ${value}`;
    case "call":
      return `emit(${value})`;
    case "fail":
      return `fail(${value}, ...)`;
  }
}

/** Does an import binding name the real `fail` export of `failModuleSpecifier`? */
export function isFailImportBinding(
  binding: ts.ImportSpecifier | ts.NamespaceImport | undefined,
  failModuleSpecifier: string,
): boolean {
  if (binding === undefined || !ts.isImportSpecifier(binding)) {
    return false;
  }
  const importedName = (binding.propertyName ?? binding.name).text;
  if (importedName !== "fail") {
    return false;
  }
  const importDeclaration = binding.parent.parent.parent;
  return (
    ts.isImportDeclaration(importDeclaration) &&
    ts.isStringLiteral(importDeclaration.moduleSpecifier) &&
    importDeclaration.moduleSpecifier.text === failModuleSpecifier
  );
}

/** Report any bare literal exits using `reportError`. Returns true when clean. */
export function reportBareLiteralExits(
  bareLiterals: readonly (BareLiteralExit & { path: string })[],
  repoRoot: string,
  sourceLabel: string,
  hintLines: readonly string[],
  reportError: (message: string) => void = console.error,
): boolean {
  if (bareLiterals.length === 0) return true;
  reportError(
    `${sourceLabel} uses a bare exit-code literal instead of its named TERMINAL_STATES-derived constant:\n`,
  );
  for (const exit of bareLiterals) {
    reportError(
      `  ${relative(repoRoot, exit.path)}:${exit.line}  ${describeBareLiteralExit(exit)}`,
    );
  }
  reportError("");
  for (const line of hintLines) reportError(line);
  return false;
}

/** Scan `paths` for bare literal exits and report any findings. Returns true when clean. */
export async function checkBareLiteralFiles(
  paths: readonly string[],
  repoRoot: string,
  sourceLabel: string,
  hintLines: readonly string[],
  findExits: (sourceText: string, path: string) => Promise<BareLiteralExit[]>,
): Promise<boolean> {
  const bareLiterals: Array<BareLiteralExit & { path: string }> = [];
  for (const path of paths) {
    const exits = await findExits(readFileSync(path, "utf8"), path);
    bareLiterals.push(...exits.map((exit) => ({ ...exit, path })));
  }
  return reportBareLiteralExits(bareLiterals, repoRoot, sourceLabel, hintLines);
}
