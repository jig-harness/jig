import { readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import * as ts from "typescript/unstable/ast";

/** Absolute path of the module whose `fail` export lease modules call. */
export const FAIL_MODULE_PATH = resolve(
  import.meta.dir,
  "../../../plugin/shared/drive/cli.ts",
);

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

/** Does `declaration` import the module at `failModulePath`, with its
 * relative or absolute specifier resolved against `importerPath`? Comparing
 * the resolved file rather than the specifier text keeps an equivalent
 * spelling (`./a/../cli.ts`) or a module in a subdirectory in scope. */
function importsFailModule(
  declaration: ts.Node,
  importerPath: string,
  failModulePath: string,
): boolean {
  if (
    !ts.isImportDeclaration(declaration) ||
    !ts.isStringLiteral(declaration.moduleSpecifier)
  ) {
    return false;
  }
  const specifier = declaration.moduleSpecifier.text;
  if (!specifier.startsWith(".") && !isAbsolute(specifier)) {
    return false;
  }
  return (
    resolve(dirname(resolve(importerPath)), specifier) ===
    resolve(failModulePath)
  );
}

/** Does an import binding name the real `fail` export of `failModulePath`? */
export function isFailImportBinding(
  binding: ts.ImportSpecifier | ts.NamespaceImport | undefined,
  importerPath: string,
  failModulePath: string,
): boolean {
  if (binding === undefined || !ts.isImportSpecifier(binding)) {
    return false;
  }
  const importedName = (binding.propertyName ?? binding.name).text;
  return (
    importedName === "fail" &&
    importsFailModule(
      binding.parent.parent.parent,
      importerPath,
      failModulePath,
    )
  );
}

/** Does an import binding name a namespace import of `failModulePath`
 * (`import * as cli from ".../cli.ts"`, called as `cli.fail(...)`)? */
export function isFailNamespaceBinding(
  binding: ts.ImportSpecifier | ts.NamespaceImport | undefined,
  importerPath: string,
  failModulePath: string,
): boolean {
  return (
    binding !== undefined &&
    ts.isNamespaceImport(binding) &&
    importsFailModule(binding.parent.parent, importerPath, failModulePath)
  );
}

/** Callee-resolution helpers the scanner owns, passed in by it. */
export interface CalleeResolvers {
  readonly unwrap: (expr: ts.Expression) => ts.Expression;
  readonly importBinding: (
    identifier: ts.Identifier,
  ) => ts.ImportSpecifier | ts.NamespaceImport | undefined;
}

/**
 * Does `callee` reach the real `fail` export of `failModulePath`: a named
 * import (renamed or through a same-scope CONST alias chain), or a member
 * `ns.fail` / `ns["fail"]` of a namespace import of that module?
 */
export function resolvesToFailCall(
  callee: ts.Expression,
  importerPath: string,
  failModulePath: string,
  { unwrap, importBinding }: CalleeResolvers,
): boolean {
  const unwrapped = unwrap(callee);
  if (ts.isIdentifier(unwrapped)) {
    return isFailImportBinding(
      importBinding(unwrapped),
      importerPath,
      failModulePath,
    );
  }
  let member: { name: string; object: ts.Expression } | undefined;
  if (ts.isPropertyAccessExpression(unwrapped)) {
    member = { name: unwrapped.name.text, object: unwrapped.expression };
  } else if (
    ts.isElementAccessExpression(unwrapped) &&
    ts.isStringLiteralLikeNode(unwrapped.argumentExpression)
  ) {
    member = {
      name: unwrapped.argumentExpression.text,
      object: unwrapped.expression,
    };
  }
  if (member?.name !== "fail") return false;
  const object = unwrap(member.object);
  return (
    ts.isIdentifier(object) &&
    isFailNamespaceBinding(importBinding(object), importerPath, failModulePath)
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
