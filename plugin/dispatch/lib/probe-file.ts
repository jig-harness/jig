/**
 * The change probes' kept files: one JSON document each, read whole and
 * written whole beside itself, then renamed over it, so a reader never
 * sees half of one. Owner-only: the directory `0700`, the file `0600`.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { errnoCode } from "../../shared/errors.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";

/** The JSON at `path`; `null` when there is no file. One that does not read or parse is a failure. */
export function readProbeFile(
  path: string,
): Outcome<unknown | null, "unreadable"> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return ok(null);
    return failed("unreadable", `${path} does not read`, error);
  }
  try {
    return ok(JSON.parse(text) as unknown);
  } catch {
    return failed("unreadable", `${path} is not JSON`);
  }
}

/** Keep `value` at `path`, whole: written beside the file and renamed over it. */
export function writeProbeFile(
  path: string,
  value: unknown,
): Outcome<void, "unwritten"> {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
    return ok(undefined);
  } catch (error) {
    return failed("unwritten", `${path} was not written`, error);
  }
}
