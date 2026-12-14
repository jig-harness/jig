import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errnoCode } from "../../shared/errors.ts";
import { attempt, ok, type Outcome } from "../../shared/outcome.ts";

const marker = (root: string, fingerprint: string) =>
  join(root, `hub-owner-leases-${fingerprint}`);

/** Once the pinned hub has governed owner effects, a downgrade holds them. */
export function ownerModeKnown(root: string, fingerprint: string): boolean {
  const found = attempt("unavailable", "cannot read the hub owner mode", () =>
    statSync(marker(root, fingerprint)),
  );
  return found.ok || errnoCode(found.failure.cause) !== "ENOENT";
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
