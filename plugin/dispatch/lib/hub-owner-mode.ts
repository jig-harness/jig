import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errnoCode } from "../../shared/errors.ts";
import { log } from "../../shared/log.ts";
import { attempt, ok, type Outcome } from "../../shared/outcome.ts";

const marker = (root: string, fingerprint: string) =>
  join(root, `hub-owner-leases-${fingerprint}`);

/** Once the pinned hub has governed owner effects, a downgrade holds them. */
export function ownerModeKnown(root: string, fingerprint: string): boolean {
  const path = marker(root, fingerprint);
  const found = attempt("unavailable", "cannot read the hub owner mode", () =>
    lstatSync(path),
  );
  if (found.ok) return true;
  const code = errnoCode(found.failure.cause);
  if (code === "ENOENT") return false;
  log.warn(found.failure.reason, { path, code });
  return true;
}

export function keepOwnerMode(
  root: string,
  fingerprint: string,
): Outcome<void> {
  const saved = attempt("unavailable", "cannot keep the hub owner mode", () => {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    writeFileSync(marker(root, fingerprint), "", { flag: "wx", mode: 0o600 });
  });
  return !saved.ok && errnoCode(saved.failure.cause) === "EEXIST"
    ? ok(undefined)
    : saved;
}
