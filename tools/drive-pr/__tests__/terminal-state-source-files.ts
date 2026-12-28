import { readdirSync } from "node:fs";
import { join, sep } from "node:path";

/** Discover phase modules instead of keeping a list that can silently omit an extraction. */
export function driverSourceFiles(scriptsDir: string): string[] {
  const directory = join(scriptsDir, "lib", "driver");
  return [
    join(scriptsDir, "drive.ts"),
    ...readdirSync(directory, { recursive: true, encoding: "utf8" })
      .filter((path) => path.endsWith(".ts"))
      .sort()
      .map((path) => join(directory, path)),
  ];
}

/** Discover lease modules instead of keeping a list that can silently omit an
 * extraction: every `.ts` file under `lib/state` whose path names `lease`
 * (`lease.ts`, `lease-*.ts`, or any file inside a `lease`/`lease-*` directory). */
export function leaseSourceFiles(scriptsDir: string): string[] {
  const directory = join(scriptsDir, "lib", "state");
  return readdirSync(directory, { recursive: true, encoding: "utf8" })
    .filter(
      (path) =>
        path.endsWith(".ts") &&
        path
          .split(sep)
          .some((segment) => /^lease(-[^/]+)?(\.ts)?$/.test(segment)),
    )
    .sort()
    .map((path) => join(directory, path));
}
