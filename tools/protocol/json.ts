/** The committed JSON is formatted with the repository's pinned development formatter. */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Defect } from "../../plugin/shared/errors.ts";

const root = join(import.meta.dir, "..", "..");
const formatted = new Map<string, string>();
const require = createRequire(import.meta.url);

const BIOME_PACKAGES: Record<string, Record<string, string>> = {
  win32: {
    x64: "@biomejs/cli-win32-x64/biome.exe",
    arm64: "@biomejs/cli-win32-arm64/biome.exe",
  },
  darwin: {
    x64: "@biomejs/cli-darwin-x64/biome",
    arm64: "@biomejs/cli-darwin-arm64/biome",
  },
  linux: {
    x64: "@biomejs/cli-linux-x64/biome",
    arm64: "@biomejs/cli-linux-arm64/biome",
  },
};

function resolveBiomeCommand(): string[] {
  const pkg = BIOME_PACKAGES[process.platform]?.[process.arch];
  if (pkg) {
    try {
      const native = require.resolve(pkg);
      if (existsSync(native)) return [native];
    } catch {
      // Fall back to the JS launcher on musl or alternate layouts.
    }
  }
  return [
    process.execPath,
    join(root, "node_modules", "@biomejs", "biome", "bin", "biome"),
  ];
}

const biomeCommand = resolveBiomeCommand();

/** Format generated JSON, including scalar arrays, before it is written or staged. */
export function jsonText(value: unknown): string {
  const raw = `${JSON.stringify(value, null, 2)}\n`;
  const cached = formatted.get(raw);
  if (cached !== undefined) return cached;
  const result = Bun.spawnSync(
    [
      ...biomeCommand,
      "format",
      "--stdin-file-path=plugin/protocol/schemas/shape.json",
    ],
    {
      cwd: root,
      stdin: Buffer.from(raw),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    },
  );
  if (result.exitCode !== 0)
    throw new Defect(
      `the Protocol's JSON formatter failed: ${result.stderr.toString().trim()}`,
    );
  const text = result.stdout.toString();
  formatted.set(raw, text);
  return text;
}
