// Scope: scans a repository checkout or detached worktree for every `x-jig-*`
// request header known to that commit — exported `*_HEADER` constants and
// literals across `packages/protocol/src/`, hub request parsing
// (`packages/hub/src/server/dispatch.ts`), and machine client headers
// (`packages/harness/src/hub/client.ts`).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HubCompatError } from "./types.ts";

const EXPORTED_HEADER_RE =
  /export\s+const\s+[A-Z0-9_]+_HEADER\s*=\s*["']([^"']+)["']/g;
const XJIG_HEADER_RE = /["'](x-jig-[a-z0-9-]+)["']/gi;

const REQUIRED_HEADER_FILES = [
  "packages/hub/src/server/dispatch.ts",
  "packages/harness/src/hub/client.ts",
] as const;

function compareUnits(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

function collectProtocolSourceFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectProtocolSourceFiles(full, out);
      continue;
    }
    if (
      entry.isFile() &&
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts")
    ) {
      out.push(full);
    }
  }
}

function scanHeadersInSource(
  source: string,
  includeExportedConsts: boolean,
  found: Set<string>,
): void {
  for (const match of source.matchAll(XJIG_HEADER_RE)) {
    const value = match[1]?.trim().toLowerCase();
    if (value) found.add(value);
  }
  if (!includeExportedConsts) return;
  for (const match of source.matchAll(EXPORTED_HEADER_RE)) {
    const value = match[1]?.trim().toLowerCase();
    if (value) found.add(value);
  }
}

/**
 * Collect every `x-jig-*` header known to the checkout at `repoRoot`, failing
 * closed if any required protocol, hub, or client source is missing.
 */
export function collectKnownHeadersFromRoot(repoRoot: string): string[] {
  const protocolSrcDir = join(repoRoot, "packages", "protocol", "src");
  if (!existsSync(protocolSrcDir)) {
    throw new HubCompatError(
      `missing required protocol source directory: ${protocolSrcDir}`,
    );
  }
  const found = new Set<string>();
  const protocolFiles: string[] = [];
  collectProtocolSourceFiles(protocolSrcDir, protocolFiles);
  for (const file of protocolFiles) {
    scanHeadersInSource(readFileSync(file, "utf8"), true, found);
  }
  for (const rel of REQUIRED_HEADER_FILES) {
    const full = join(repoRoot, rel);
    if (!existsSync(full)) {
      throw new HubCompatError(`missing required header source file: ${rel}`);
    }
    scanHeadersInSource(readFileSync(full, "utf8"), false, found);
  }
  return [...found].sort(compareUnits);
}
