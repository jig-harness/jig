export const BUILD_ROOTS = ["scripts", "modules", "tools"];
export const BUILD_IGNORED_DIRS = ["fixtures", "node_modules"];
export const BUILD_IGNORED_FILES = ["scripts/build.ts", "scripts/gates.ts"];
export const BUILD_TEST_SUFFIX = ".test.ts";

export function hasMainGuard(source: string): boolean {
  return source.includes(["import.meta", "main"].join("."));
}
