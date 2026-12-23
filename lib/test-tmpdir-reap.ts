// Next-run reaping for test temp-dir scopes. A test run killed before its
// suite teardown leaves its scoped root behind; the next run removes such a
// root when the recorded owner is gone and the durable fixture registration
// proves every holder has exited. Missing or unreadable ownership evidence,
// an incomplete registration, or a live or unverified fixture child keeps the
// root, so a concurrent run stays protected.
//
// The scheduled `jig gc` scratch collector also reaps eligible roots, but only
// after its idle guard. This sweep has no idle guard: it removes a root only
// when the recorded owner and the closed fixture membership both prove every
// holder gone, under the same exclusive scratch admission the collector uses.
import { type Dirent, lstatSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { collectFixtureScratch } from "../packages/harness/src/gc/kinds/fixture-scratch.ts";
import { exclusiveGcLock } from "../packages/harness/src/shared/gc-lock.ts";
import { readScratchOwner } from "../packages/harness/src/shared/scratch-owner.ts";
import {
  fixtureScopeInventory,
  proveFixtureScope,
  testFixtureRegistryRoot,
  type FixtureScope,
} from "../packages/harness/src/shared/test-fixture-registry.ts";
import { swallow } from "../plugin/shared/errors.ts";
import { isAliveSync, ownIdentity } from "../plugin/shared/liveness.ts";
import { log } from "../plugin/shared/log.ts";
import { TEST_TMPDIR_PREFIX } from "./test-tmpdir.ts";

export interface ReapTestTmpdirsOptions {
  /** Directory-name prefix of the scoped roots; defaults to the test scope prefix. */
  prefix?: string;
  /** Durable fixture registry root; defaults to the host's test fixture store. */
  registryRoot?: string;
  /** Scratch admission lock root; defaults beside the fixture registry root. */
  lockRoot?: string;
}

/** Whether `root`'s recorded owner is proven dead; missing or inconclusive evidence is not proof. */
function ownerGone(root: string): boolean {
  let owner: ReturnType<typeof readScratchOwner>;
  try {
    owner = readScratchOwner(root);
  } catch (error) {
    swallow(error, "an unreadable test scratch owner keeps its scope");
    return false;
  }
  if (owner.start === null) return false;
  const verdict = isAliveSync({
    ...ownIdentity(),
    pid: owner.pid,
    start: owner.start,
  });
  return verdict.ok && verdict.value.state === "dead";
}

function scopeRoots(systemTmpdir: string, prefix: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(systemTmpdir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const roots: string[] = [];
  for (const entry of entries)
    if (entry.name.startsWith(prefix) && entry.isDirectory())
      roots.push(join(systemTmpdir, entry.name));
  return roots;
}

function scopesByRoot(scopes: FixtureScope[]): Map<string, FixtureScope[]> {
  const grouped = new Map<string, FixtureScope[]>();
  for (const scope of scopes) {
    const key = resolve(scope.root);
    const list = grouped.get(key);
    if (list) list.push(scope);
    else grouped.set(key, [scope]);
  }
  return grouped;
}

/**
 * Removes abandoned scopes under `systemTmpdir` whose prefix matches and whose
 * owner and fixture membership both prove every holder gone. Returns the roots
 * it removed. Admission the sweep cannot take leaves the roots for the next run
 * or for scheduled collection.
 */
export async function reapAbandonedTestTmpdirs(
  systemTmpdir: string,
  options: ReapTestTmpdirsOptions = {},
): Promise<string[]> {
  const prefix = options.prefix ?? TEST_TMPDIR_PREFIX;
  const registryRoot = options.registryRoot ?? testFixtureRegistryRoot();
  const lockRoot = options.lockRoot ?? join(dirname(registryRoot), "gc-locks");
  try {
    const candidates = scopeRoots(systemTmpdir, prefix).filter((root) =>
      ownerGone(root),
    );
    if (candidates.length === 0) return [];
    return await exclusiveGcLock(
      "scratch",
      async () => {
        const inventory = fixtureScopeInventory(registryRoot);
        if (!inventory.ok) {
          log.debug("abandoned test scope sweep skipped: fixture inventory", {
            reason: inventory.failure.reason,
          });
          return [];
        }
        const grouped = scopesByRoot(inventory.value);
        const reaped: string[] = [];
        for (const root of candidates) {
          try {
            const stat = lstatSync(root, { throwIfNoEntry: false });
            if (!stat?.isDirectory()) continue;
            if (!ownerGone(root)) continue;
            const scopes = grouped.get(resolve(root));
            if (!scopes) continue;
            let dead = true;
            for (const scope of scopes) {
              const proof = await proveFixtureScope(root, scope.registry);
              if (proof.state !== "dead") {
                dead = false;
                break;
              }
            }
            if (!dead) continue;
            const collected = collectFixtureScratch(root, scopes);
            if (collected.outcome === "collected") reaped.push(root);
          } catch (error) {
            swallow(error, "an abandoned test scope could not be inspected");
          }
        }
        return reaped;
      },
      lockRoot,
    );
  } catch (error) {
    // A concurrent creator or collector holds scratch admission; no scope is
    // removed here, and the run goes on to take its own fresh scope.
    swallow(error, "abandoned test scope sweep could not take admission");
    return [];
  }
}
