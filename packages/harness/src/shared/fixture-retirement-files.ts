/** What a retirement leaves behind, and the removal that keeps its marker until last. */
import { randomUUID } from "node:crypto";
import {
  type Dirent,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { errnoCode, failureFields } from "../../../../plugin/shared/errors.ts";
import { isRecord } from "../../../../plugin/shared/guards.ts";
import { log } from "../../../../plugin/shared/log.ts";
import { attempt, type Outcome } from "../../../../plugin/shared/outcome.ts";

export const RETIRING_FILE = "retiring";
const MAX_MARKER_BYTES = 64 * 1024;

export type RetirementMarker = "absent" | "present" | "invalid";

/** A valid marker records that retirement began after the registration was proved retirable. */
export function retirementMarker(registry: string): RetirementMarker {
  try {
    const file = join(registry, RETIRING_FILE);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat === undefined) return "absent";
    if (!stat.isFile() || stat.size > MAX_MARKER_BYTES) return "invalid";
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isRecord(value) && value.version === 1 ? "present" : "invalid";
  } catch (error) {
    const code = errnoCode(error);
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "invalid";
  }
}

function publishMarker(registry: string): void {
  const file = join(registry, RETIRING_FILE);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ version: 1 }), {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Remove node records first and scope files last, with the marker present throughout. */
export function removeFixtureRegistration(registry: string): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(registry, { withFileTypes: true });
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return;
    throw error;
  }
  if (!entries.some((entry) => entry.name === RETIRING_FILE))
    publishMarker(registry);
  rmSync(join(registry, "nodes"), { recursive: true, force: true });
  for (const entry of entries)
    if (
      entry.name !== RETIRING_FILE &&
      entry.name !== "nodes" &&
      !entry.name.startsWith("scope-")
    )
      rmSync(join(registry, entry.name), { recursive: true, force: true });
  for (const entry of entries)
    if (entry.name.startsWith("scope-"))
      rmSync(join(registry, entry.name), { recursive: true, force: true });
  rmSync(registry, { recursive: true, force: true });
}

export function deleteFixtureRegistration(
  registry: string,
  reportFailure = false,
): Outcome<void> {
  const result = attempt(
    "fixture-retirement",
    "Cannot retire fixture registration",
    () => removeFixtureRegistration(registry),
  );
  if (!result.ok && reportFailure)
    log.warn(result.failure.reason, {
      registry,
      ...failureFields(result.failure.cause),
    });
  return result;
}
