// Scope: which PostgreSQL versions the host operator has enabled and can
// supply to an attempt's isolation.
import { accessSync, constants, statSync } from "node:fs";
import { swallow } from "../../../../plugin/shared/errors.ts";
import type { HostConfig } from "./config.ts";

export function availableTestPostgres({
  testPostgresMajors,
}: Pick<HostConfig, "testPostgresMajors">): number[] {
  if (process.platform !== "linux" || process.getuid?.() === 0) return [];
  return (testPostgresMajors ?? []).filter((major) => {
    try {
      for (const program of ["initdb", "postgres", "pg_isready"]) {
        const path = `/usr/lib/postgresql/${major}/bin/${program}`;
        // An executable directory is not a program the harness can launch.
        if (!statSync(path).isFile()) return false;
        accessSync(path, constants.X_OK);
      }
      return true;
    } catch (error) {
      swallow(error, "A configured PostgreSQL program is not executable");
      return false;
    }
  });
}
