// A build of the real storage with one guard broken, for proving that a
// replay notices the break. The storage entry point is bundled with a loader
// that replaces exact source text in named files; every replaced text must
// occur exactly once, or the build is refused. The bundle is written to a
// temporary directory, imported and removed.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { StorageModule } from "./storage-world.ts";

export const STORAGE_ENTRY = "packages/hub/src/storage/index.ts";

/** One exact replacement in one source file. */
export interface Replacement {
  /** Repository-relative path of the file. */
  file: string;
  find: string;
  replace: string;
}

export class MutationError extends Error {
  readonly code = "mutation-invalid";
}

function occurrences(text: string, find: string): number {
  return find === "" ? 0 : text.split(find).length - 1;
}

/** The text of a file with its replacements applied, each exactly once. */
export function mutatedText(
  file: string,
  text: string,
  replacements: readonly Replacement[],
): string {
  let result = text;
  for (const entry of replacements.filter((r) => r.file === file)) {
    const count = occurrences(result, entry.find);
    if (count !== 1)
      throw new MutationError(
        `${file}: the text to replace occurs ${count} times, not once: ${entry.find.slice(0, 80)}`,
      );
    result = result.replace(entry.find, () => entry.replace);
  }
  return result;
}

export interface MutatedStorage {
  module: StorageModule;
  cleanup(): void;
}

/** Build and import the storage with the replacements applied. */
export async function buildMutatedStorage(
  root: string,
  replacements: readonly Replacement[],
): Promise<MutatedStorage> {
  const out = mkdtempSync(join(tmpdir(), "jig-mutated-storage-"));
  const cleanup = () => rmSync(out, { recursive: true, force: true });
  try {
    const touched = new Map(
      replacements.map((r) => [resolve(root, r.file), r.file]),
    );
    const seen = new Set<string>();
    const built = await Bun.build({
      entrypoints: [resolve(root, STORAGE_ENTRY)],
      outdir: out,
      target: "bun",
      plugins: [
        {
          name: "replace-guard",
          setup(build) {
            build.onLoad(
              { filter: /packages\/hub\/src\/storage\/.*\.ts$/ },
              async ({ path }) => {
                const file = touched.get(path);
                const text = await Bun.file(path).text();
                if (file === undefined) return { contents: text, loader: "ts" };
                seen.add(file);
                return {
                  contents: mutatedText(file, text, replacements),
                  loader: "ts",
                };
              },
            );
          },
        },
      ],
    });
    if (!built.success)
      throw new MutationError(
        `the mutated storage did not build: ${built.logs.join("; ")}`,
      );
    for (const file of touched.values())
      if (!seen.has(file))
        throw new MutationError(`${file} is not part of the storage build`);
    const module = (await import(join(out, "index.js"))) as StorageModule;
    return { module, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
