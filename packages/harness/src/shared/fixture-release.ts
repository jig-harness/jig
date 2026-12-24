/** A test process that ends normally takes its own fixture registration with it. */
import { readdirSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { errnoCode, failureFields } from "../../../../plugin/shared/errors.ts";
import {
  encodeIdentity,
  isAliveSync,
  ownIdentity,
  type ProcessIdentity,
} from "../../../../plugin/shared/liveness.ts";
import { log } from "../../../../plugin/shared/log.ts";
import { attempt, ok } from "../../../../plugin/shared/outcome.ts";
import {
  recordFixtureNameChange,
  removeFixtureRegistration,
  scopeName,
  visitFixtureRegistryNames,
  withFixtureNameIndex,
} from "./fixture-registry-index.ts";
import { exclusiveFixtureGcLock, retryFixtureGcAdmission } from "./gc-lock.ts";
import {
  type FixtureEnclosureIndex,
  fixtureLockRoot,
  type FixtureMembership,
  fixtureRegistryScopes,
  fixtureRetirementProof,
  readClosedFixtureMembership,
} from "./test-fixture-registry.ts";

/** A run's exit waits no longer than this; what it leaves is a collection's. */
const RELEASE_WAIT_MS = 2000;
const ENCLOSURE_MS = 1000;
const SCOPE_NAME = /^scope-[0-9a-f]{64}\.json/;

function ancestors(directory: string): string[] {
  const parent = dirname(directory);
  return parent === directory ? [directory] : [directory, ...ancestors(parent)];
}

/**
 * Which registrations hold a root at or above `roots`, read from the names of
 * their scope files, which carry a hash of the root. A folder that cannot be
 * listed, or a read past its bound, leaves the answer incomplete.
 */
function registeredAround(
  store: string,
  roots: string[],
  deadline = performance.now() + ENCLOSURE_MS,
): FixtureEnclosureIndex {
  const wanted = new Map(
    roots
      .flatMap((root) => ancestors(resolve(root)))
      .map((directory) => [scopeName(directory), directory]),
  );
  const around: FixtureEnclosureIndex = {
    roots: new Map(),
    held: new Map(),
    complete: true,
  };
  const holds = (registry: string): void => {
    for (const entry of readdirSync(registry)) {
      const root = wanted.get(SCOPE_NAME.exec(entry)?.[0] ?? "");
      if (root === undefined) continue;
      const holders = around.roots.get(root) ?? new Set<string>();
      around.roots.set(root, holders.add(registry));
    }
  };
  const listed = visitFixtureRegistryNames(store, (name) => {
    if (performance.now() > deadline) return false;
    try {
      holds(join(store, name));
      return true;
    } catch (error) {
      const code = errnoCode(error);
      return code === "ENOENT" || code === "ENOTDIR";
    }
  });
  around.complete = listed;
  return around;
}

/**
 * Retire the registration this process made, once its scope is removed. The
 * collector's own proof decides, with this process counted as ended: a root
 * that exists, a child that still runs or a launch without its child's
 * acknowledgement keeps it. `closed` says that every launch was accounted for.
 */
export function releaseFixtureRegistration(
  root: string,
  { registry }: FixtureMembership,
): { retired: boolean; closed: boolean } {
  const kept = { retired: false, closed: false };
  const store = dirname(registry);
  const own = encodeIdentity(ownIdentity());
  const check = (identity: ProcessIdentity) =>
    encodeIdentity(identity) === own
      ? ok({ state: "dead" as const, reason: "this process has ended its run" })
      : isAliveSync(identity);
  try {
    // Read before the lock: a scope root is always a new directory, so none
    // registered after this one ended can enclose it.
    let around: FixtureEnclosureIndex | undefined;
    const scopes = fixtureRegistryScopes(registry);
    const roots = scopes.ok ? scopes.value.map((scope) => scope.root) : [];
    const ended = (): boolean =>
      fixtureRetirementProof(
        registry,
        check,
        () => (around ??= registeredAround(store, roots)),
      ).state === "dead";
    if (!ended()) return kept;
    const isolated: string[] = [];
    const released = retryFixtureGcAdmission(
      () =>
        withFixtureNameIndex(
          store,
          (index) => {
            if (!ended()) return kept;
            const closed = readClosedFixtureMembership(root, registry).ok;
            removeFixtureRegistration(registry, (path) => isolated.push(path));
            index.remove(basename(registry));
            recordFixtureNameChange(index, store);
            return { retired: true, closed };
          },
          (body) => exclusiveFixtureGcLock(fixtureLockRoot(store), body),
          RELEASE_WAIT_MS,
        ),
      RELEASE_WAIT_MS,
    );
    // Out of the store already: what cannot be deleted is a collection's remainder.
    for (const path of isolated)
      attempt("fixture-retirement", "Cannot remove a registration", () =>
        rmSync(path, { recursive: true, force: true }),
      );
    if (released.ok) return released.value;
    log.debug("A finished test run left its fixture registration", {
      registry,
      reason: released.failure.reason,
    });
  } catch (error) {
    log.debug("A finished test run left its fixture registration", {
      registry,
      ...failureFields(error),
    });
  }
  return kept;
}
