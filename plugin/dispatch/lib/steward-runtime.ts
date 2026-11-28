import {
  constants,
  accessSync,
  cpSync,
  mkdtempSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { swallow } from "../../shared/errors.ts";
import { attempt, failed, ok } from "../../shared/outcome.ts";

export const STEWARD_INSTALLATION_FAILURE =
  "steward runtime installation failure";

const REQUIRED = [
  "skills/steward/SKILL.md",
  "skills/steward/scripts/steward.ts",
  "dispatch/bunfig.toml",
  "jig.ts",
];

/** Pin the dispatcher release outside the vendor's replaceable cache. */
export function keepStewardRuntime(source = resolve(import.meta.dir, "../..")) {
  const created = attempt("installation", STEWARD_INSTALLATION_FAILURE, () =>
    mkdtempSync(join(tmpdir(), "jig-steward-")),
  );
  if (!created.ok) return created;
  const directory = created.value;
  const copied = attempt("installation", STEWARD_INSTALLATION_FAILURE, () => {
    cpSync(source, directory, {
      recursive: true,
      dereference: true,
      filter: (path) => basename(path) !== "__tests__",
    });
    for (const path of REQUIRED) {
      const file = join(directory, path);
      if (!statSync(file).isFile())
        return failed(
          "installation",
          `${STEWARD_INSTALLATION_FAILURE}: ${path} is not a regular file`,
        );
      accessSync(file, constants.R_OK);
    }
    return ok(directory);
  });
  const validated = copied.ok ? copied.value : copied;
  if (!validated.ok) releaseStewardRuntime(directory);
  return validated;
}

export function releaseStewardRuntime(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch (error) {
    swallow(error, "could not remove the steward runtime copy");
  }
}
