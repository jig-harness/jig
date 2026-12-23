import {
  registeredFixtureResources,
  fixtureScopeWithinBounds,
} from "./fixture-scratch-inventory.ts";
import { type Dirent, lstatSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { exclusiveGcLock } from "../../shared/gc-lock.ts";
import {
  processTable,
  type ProcessRow,
} from "../../../../../plugin/shared/process-table.ts";
import {
  readScratchOwner,
  SCRATCH_OWNER_FILE,
} from "../../shared/scratch-owner.ts";
import {
  type Failure,
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import { swallow } from "../../../../../plugin/shared/errors.ts";
import type { CollectionKind, Proof, Resource } from "../types.ts";
import { goneProof, unlessVanished } from "../vanished.ts";
import { currentMs } from "../../../../../plugin/shared/time.ts";
import {
  fixtureRegistryScopes,
  fixtureScopeInventory,
  nextFixtureRegistryPage,
  testFixtureRegistryRoot,
  type FixtureScope,
  withinFixtureRoot,
} from "../../shared/test-fixture-registry.ts";
import { fixtureRetirement } from "./fixture-retirement.ts";
import {
  collectFixtureScratch,
  fixtureScratchProof,
  recordFixtureFailure,
} from "./fixture-scratch.ts";
import {
  orphanFixtureProof,
  reapFixtureScope,
} from "../../shared/test-fixture-reap.ts";

/** Why a scratch scan stopped short. */
type ScanFailure = {
  ok: false;
  failure: Failure<"timed-out" | "unreadable-owner">;
};
function ownerRootsOf(proof: Proof): string[] {
  if (
    typeof proof.details !== "object" ||
    proof.details === null ||
    !("ownerRoots" in proof.details)
  )
    return [];
  const { ownerRoots } = proof.details as { ownerRoots?: unknown };
  return Array.isArray(ownerRoots) &&
    ownerRoots.every((root) => typeof root === "string")
    ? ownerRoots
    : [];
}
async function proveRegisteredFixtureScratch(
  root: string,
  registryRoot: string | undefined,
  idleDays: number,
  memberships: Map<string, FixtureScope[]>,
): Promise<Proof> {
  const legacy = await legacyScratchProof(root, idleDays);
  const veto = legacyFixtureVeto(legacy);
  if (veto) return veto;
  const registered = fixtureScopeInventory(registryRoot);
  if (!registered.ok)
    return {
      state: "unverified",
      reason: recordFixtureFailure(registered.failure),
    };
  const scopes = registered.value.filter((scope) =>
    withinFixtureRoot(root, scope),
  );
  if (!scopes.some((scope) => scope.root === root))
    return {
      state: "unverified",
      reason: "fixture scope registration disappeared",
    };
  const ownerRoots = legacy ? ownerRootsOf(legacy) : [];
  if (
    !ownerRoots.every((ownerRoot) =>
      scopes.some(
        (scope) =>
          scope.root === ownerRoot &&
          scopeOwnerMatchesRegistration(scope, ownerRoot),
      ),
    )
  )
    return {
      state: "unverified",
      reason:
        "legacy owner scope lacks a matching durable fixture registration",
    };
  memberships.set(root, scopes);
  return fixtureScratchProof(root, scopes, idleDays);
}
async function legacyScratchProof(
  root: string,
  idleDays: number,
): Promise<Proof | null> {
  if (!lstatSync(root, { throwIfNoEntry: false })) return null;
  try {
    const legacy = scratchProof(root, await processTable(), idleDays);
    return legacy.ok
      ? legacy.value
      : { state: "unverified", reason: legacy.failure.reason };
  } catch (error) {
    return {
      state: "unverified",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
function scopeOwnerMatchesRegistration(
  scope: FixtureScope,
  root: string,
): boolean {
  try {
    const owner = readScratchOwner(root);
    return (
      owner.pid === scope.registeredBy.pid &&
      owner.start !== null &&
      owner.start === scope.registeredBy.start
    );
  } catch (error) {
    swallow(
      error,
      "Cannot compare a scratch owner to its fixture registration",
    );
    return false;
  }
}
function legacyFixtureVeto(legacy: Proof | null): Proof | null {
  if (
    legacy === null ||
    legacy.state === "dead" ||
    legacy.state === "gone" ||
    (legacy.state === "finding" &&
      legacy.reason === "scratch scope has no owner record")
  )
    return null;
  return legacy;
}
/**
 * Walk without following links; a scope is live when ANY nested owner lives.
 * A walk past its deadline fails `timed-out`, and an owner record that is no
 * file fails `unreadable-owner`: the kind records either as unverified.
 * A root deleted since the inventory is `gone`; an entry deleted during the
 * walk is skipped, and counts as activity now.
 */
export function scratchProof(
  root: string,
  rows: ProcessRow[] | null,
  idleDays: number,
  now = currentMs(),
  deadline = currentMs() + 30_000,
): Outcome<Proof, "timed-out" | "unreadable-owner"> {
  const top = unlessVanished(() => lstatSync(root));
  if (top === null) return ok(goneProof("scratch root"));
  if (rows === null)
    return ok({ state: "unverified", reason: "process table unavailable" });
  if (top.isSymbolicLink())
    return ok({ state: "finding", reason: "scratch root is a symbolic link" });
  let owners = 0;
  const ownerRoots: string[] = [];
  let newest = 0;
  let live = false;
  let unknown = false;
  const seen = (changed: number | null): void => {
    newest = Math.max(newest, changed ?? now);
  };
  const inspectOwner = (path: string): void => {
    const owner = unlessVanished(() => readScratchOwner(path));
    if (owner === null) {
      seen(null);
      return;
    }
    owners++;
    ownerRoots.push(path);
    const current = rows.find((row) => row.pid === owner.pid);
    if (owner.start === null || (current && !current.start)) unknown = true;
    else if (current?.start === owner.start && !current.stat.startsWith("Z"))
      live = true;
  };
  // The scan holds the kind's lock; an unbounded tree, or one flat directory
  // of many files, must not stall it.
  const late = () =>
    currentMs() > deadline
      ? failed("timed-out", "Scratch scan exceeded its deadline")
      : null;
  // An entry deleted during the walk is skipped, and is activity now.
  const visit = (path: string, entry: Dirent): ScanFailure | null => {
    const child = join(path, entry.name);
    const changed = unlessVanished(() => lstatSync(child).mtimeMs);
    seen(changed);
    if (changed === null) return null;
    if (entry.name !== SCRATCH_OWNER_FILE)
      return entry.isDirectory() ? walk(child) : null;
    if (!entry.isFile())
      return failed("unreadable-owner", `Unreadable owner record: ${child}`);
    inspectOwner(path);
    return null;
  };
  const walk = (path: string): ScanFailure | null => {
    const entering = late();
    if (entering) return entering;
    const opened = unlessVanished(() => ({
      changed: lstatSync(path).mtimeMs,
      entries: readdirSync(path, { withFileTypes: true }),
    }));
    seen(opened?.changed ?? null);
    for (const entry of opened?.entries ?? []) {
      const failure = late() ?? visit(path, entry);
      if (failure) return failure;
    }
    return null;
  };
  const walked = walk(root);
  if (walked) return walked;
  const remaining = unlessVanished(() => readdirSync(root));
  if (remaining === null) return ok(goneProof("scratch root"));
  if (live)
    return ok({
      state: "live",
      reason: "a scope owner in the subtree is alive",
      details: { ownerRoots },
    });
  if (unknown)
    return ok({
      state: "unverified",
      reason: "a scope owner's process identity is unreadable",
      details: { ownerRoots },
    });
  // A nested scope cannot supply the missing registration of its parent.
  if (!remaining.includes(SCRATCH_OWNER_FILE))
    return ok({
      state: "finding",
      reason: "scratch scope has no owner record",
      details: { ownerRoots },
    });
  if (now - newest < idleDays * 86_400_000)
    return ok({
      state: "live",
      reason: "scratch idle guard has not elapsed",
      details: { ownerRoots },
    });
  return ok({
    state: "dead",
    reason: `${owners} recorded scope owner(s) exited; idle guard elapsed`,
    reportOnly:
      "scratch is report-only until fixture registration proves every holder gone",
    details: { ownerRoots },
  });
}
export function scratchKind(
  repository: string,
  prefixes: string[],
  declaration: string,
  idleDays: number,
  registryRoot?: string,
  bounds: { pageSize?: number; batchSize?: number; advance?: boolean } = {},
): CollectionKind {
  let memberships = new Map<string, FixtureScope[]>();
  let processResources = new Map<string, FixtureScope>();
  const retirement = fixtureRetirement(
    registryRoot ?? testFixtureRegistryRoot(),
    bounds.batchSize,
  );
  return {
    name: "scratch",
    repository,
    declaration,
    inventory: async () => {
      memberships.clear();
      processResources.clear();
      const resources = new Map<string, Resource>();
      // A bounded page, resumed by the next run: removing a root that exists
      // still proves against the whole inventory, read again in `prove`.
      const page = nextFixtureRegistryPage(registryRoot, {
        limit: bounds.pageSize,
        advance: bounds.advance,
      });
      if (!page.ok) {
        recordFixtureFailure(page.failure);
        return page;
      }
      const registered = retirement.list(page.value);
      for (const prefix of prefixes) {
        const absolute = resolve(repository, prefix);
        let entries: Dirent[];
        try {
          entries = readdirSync(dirname(absolute), { withFileTypes: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        for (const entry of entries)
          if (
            entry.name.startsWith(basename(absolute)) &&
            (entry.isDirectory() || entry.isSymbolicLink())
          ) {
            const id = join(dirname(absolute), entry.name);
            resources.set(id, { id });
          }
      }
      const inventory = registeredFixtureResources(
        repository,
        prefixes,
        registered.present,
        resources,
      );
      memberships = inventory.memberships;
      processResources = inventory.processes;
      return ok([...inventory.resources, ...registered.resources]);
    },
    prove: async (resource) => {
      if (retirement.owns(resource.id)) return retirement.prove(resource);
      const processScope = processResources.get(resource.id);
      if (processScope) {
        const registered = fixtureRegistryScopes(processScope.registry);
        if (!registered.ok)
          return {
            state: "unverified",
            reason: recordFixtureFailure(registered.failure),
          };
        if (
          registered.value.some(
            (scope) =>
              !fixtureScopeWithinBounds(scope.root, repository, prefixes),
          )
        )
          return {
            state: "unverified",
            reason:
              "fixture membership includes scopes outside declared scratch prefixes",
          };
        return orphanFixtureProof(processScope.root, processScope.registry);
      }
      if (memberships.has(resource.id)) {
        // A durable registration replaces the root owner record, not the
        // ownership vetoes below it. A recreated registered root may omit its
        // legacy owner file, but a live, unreadable, or malformed nested
        // legacy owner still prevents recursive removal.
        return proveRegisteredFixtureScratch(
          resource.id,
          registryRoot,
          idleDays,
          memberships,
        );
      }
      const proof = scratchProof(resource.id, await processTable(), idleDays);
      return proof.ok
        ? proof.value
        : { state: "unverified", reason: proof.failure.reason };
    },
    collect: async (resource) => {
      if (retirement.owns(resource.id)) return retirement.collect(resource);
      const processScope = processResources.get(resource.id);
      if (processScope) {
        const reaped = await reapFixtureScope(
          processScope.root,
          processScope.registry,
        );
        return {
          outcome: reaped.state === "dead" ? "collected" : "refused",
          reason: reaped.reason,
        };
      }
      const scopes = memberships.get(resource.id);
      return scopes
        ? collectFixtureScratch(resource.id, scopes)
        : {
            outcome: "refused",
            reason: "scratch is report-only until fixture registration",
          };
    },
    describe: (resource) => {
      if (retirement.owns(resource.id)) return retirement.describe(resource);
      const scope = processResources.get(resource.id);
      return scope
        ? `registered fixture processes for ${scope.root}`
        : resource.id;
    },
    exclusive: (body) =>
      exclusiveGcLock(
        "scratch",
        body,
        registryRoot ? join(dirname(registryRoot), "gc-locks") : undefined,
      ),
  };
}
