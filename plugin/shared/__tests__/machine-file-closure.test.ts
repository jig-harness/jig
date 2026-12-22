/**
 * The do-item start command reads the machine file through the shared reader
 * (`plugin/shared/machine-file/`), not through a copy of its own.
 */
import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../../..");

/** The relative specifiers of a source file: static, re-exported, side-effect and dynamic imports, in any quote, template literals included. */
const SPECIFIER =
  /(?:\b(?:import|export)\b[^;'"`]*?\bfrom\s*|\bimport\s*\(\s*|(?:^|[;\n])\s*import\s*)(["'`])(\.[^"'`]*)\1/g;

const EXTENSIONS = ["", ".ts", ".tsx", ".js", "/index.ts", "/index.js"];

/** The file a relative specifier names from `from`, by the supported resolution rules, or null. */
function resolveLocal(from: string, specifier: string): string | null {
  const base = resolve(dirname(from), specifier);
  for (const extension of EXTENSIONS) {
    const candidate = `${base}${extension}`;
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

test("the do-item start command reads the machine file through the shared reader", () => {
  const start = join(
    REPO,
    "packages/harness/src/shared/pickup/start-command.ts",
  );
  const direct = [...readFileSync(start, "utf8").matchAll(SPECIFIER)]
    .map((match) => resolveLocal(start, match[2] ?? ""))
    .filter((file): file is string => file !== null);
  expect(direct).toContain(
    join(REPO, "packages/harness/src/shared/machine-file/config.ts"),
  );
});
