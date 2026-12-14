/** Owner claims kept by live ticks, across the timer and independently woken processes. */
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type OwnerChallenge,
  type OwnerClaim,
  type OwnerClaims,
  asObject,
  repoSlug,
} from "../../hub/core/host-wire.ts";
import { errnoCode, swallow } from "../../shared/errors.ts";
import {
  decodeIdentity,
  encodeIdentity,
  isAliveSync,
  ownIdentity,
} from "../../shared/liveness.ts";
import { checkoutRepoFresh } from "../../shared/outbound/github-scope.ts";
import { attempt } from "../../shared/outcome.ts";
import { log } from "../../shared/log.ts";
import { currentMs } from "../../shared/time.ts";
import { stateRoot } from "../receipts.ts";
import { type MachineConfig, readMachineConfig } from "./machine-config.ts";
import { pool } from "./pool.ts";
import type { TickBound } from "./sources/bounded.ts";

const claimsDir = (root: string) => join(root, "owner-ticks");

export interface OwnerInventory {
  readonly root: string;
  readonly claims: ReadonlyMap<string, boolean>;
  readonly paths: ReadonlyMap<string, string | null>;
  readonly complete: boolean;
}

/** Resolve the enrollment's checkouts once, within the tick and protocol limits. */
export async function ownerInventory(
  machine: MachineConfig,
  bound?: TickBound,
  root = stateRoot(),
): Promise<OwnerInventory> {
  const claims = new Map<string, boolean>();
  const paths = new Map<string, string | null>();
  const limit = 500;
  let complete = machine.repositories.length <= limit;
  const deadlineAt = Math.min(bound?.deadline ?? Infinity, currentMs() + 2_000);
  const room = pool();
  const inventory = await Promise.all(
    machine.repositories.slice(0, limit).map(({ path, owner }) =>
      room.run(async () => {
        const remote = await checkoutRepoFresh(path, {
          deadlineAt,
          ...(bound === undefined ? {} : { signal: bound.signal }),
        });
        const slug = remote.ok ? repoSlug(remote.value) : null;
        if (owner && slug === null)
          log.warn("the tick could not resolve an owner checkout", {
            path,
            reason: remote.ok
              ? "invalid repository name"
              : remote.failure.reason,
          });
        return { path, owner, slug };
      }),
    ),
  );
  for (const { path, slug, owner } of inventory) {
    paths.set(path, slug);
    if (slug === null && owner) complete = false;
    if (slug !== null) claims.set(slug, owner || claims.get(slug) === true);
  }
  if (!complete)
    log.warn("the tick could not resolve every owner checkout", {
      repositories: machine.repositories.length,
    });
  return { root, claims, paths, complete };
}

/** Read the owner flags again before echoing a challenge, using this tick's resolved checkouts. */
export function refreshOwnerInventory(
  inventory: OwnerInventory,
  machinePath: string,
): OwnerInventory {
  const latest = readMachineConfig(machinePath);
  if (!latest.ok || latest.value === null) {
    log.warn(
      "the dispatcher could not re-read its owner claims before acknowledging undo",
      {
        path: machinePath,
        reason: latest.ok
          ? "the dispatch machine file is missing"
          : latest.failure.reason,
      },
    );
    return { ...inventory, complete: false };
  }
  const claims = new Map<string, boolean>();
  let complete = inventory.complete && latest.value.repositories.length <= 500;
  for (const { path, owner } of latest.value.repositories.slice(0, 500)) {
    const repository = inventory.paths.get(path);
    if (repository == null) {
      if (owner) {
        complete = false;
        log.warn(
          "an owner checkout was not resolved before the undo challenge",
          { path },
        );
      }
      continue;
    }
    claims.set(repository, owner || claims.get(repository) === true);
  }
  return { ...inventory, claims, complete };
}

function remove(path: string): void {
  const removed = attempt(
    "unavailable",
    "cannot remove the tick's owner claims",
    () => rmSync(path, { force: true }),
  );
  if (!removed.ok) swallow(removed.failure.cause, removed.failure.reason);
}

export function trackOwnerTick({ root, claims, complete }: OwnerInventory): {
  kept: boolean;
  release: () => void;
} {
  const repositories = [...claims]
    .filter(([, owner]) => owner)
    .map(([name]) => name);
  if (complete && repositories.length === 0)
    return { kept: true, release: () => undefined };
  const journal = claimsDir(root);
  const file = join(journal, `${randomUUID()}.json`);
  const temporary = `${file}.tmp`;
  const kept = attempt(
    "unavailable",
    "cannot keep the tick's owner claims",
    () => {
      mkdirSync(journal, { recursive: true, mode: 0o700 });
      writeFileSync(
        temporary,
        JSON.stringify({
          version: 1,
          identity: encodeIdentity(ownIdentity()),
          repositories,
          complete,
        }),
        { mode: 0o600, flag: "wx" },
      );
      renameSync(temporary, file);
    },
  );
  if (!kept.ok) {
    remove(temporary);
    swallow(kept.failure.cause, `${kept.failure.reason} at ${file}`);
  }
  return { kept: kept.ok, release: () => remove(file) };
}

export function ownerTickTracker(lifetime: { releaseOwnerTick?: () => void }) {
  return (inventory: OwnerInventory): boolean => {
    const tick = trackOwnerTick(inventory);
    lifetime.releaseOwnerTick = tick.release;
    return tick.kept;
  };
}

function readRunningClaim(file: string) {
  const decoded = attempt(
    "unavailable",
    "cannot read a running tick's owner claims",
    (): unknown => JSON.parse(readFileSync(file, "utf8")),
  );
  if (!decoded.ok) {
    if (errnoCode(decoded.failure.cause) === "ENOENT")
      return { state: "absent" } as const;
    log.warn("a running tick's owner claims could not be read", {
      path: file,
      reason: decoded.failure.reason,
      code: errnoCode(decoded.failure.cause) ?? "invalid-data",
    });
    return { state: "unreadable" } as const;
  }
  const value = asObject(decoded.value);
  const identity = decodeIdentity(value?.identity);
  if (
    identity === null ||
    value?.version !== 1 ||
    !Array.isArray(value.repositories)
  ) {
    log.warn("a running tick's owner claims are invalid", { path: file });
    return { state: "unreadable" } as const;
  }
  return {
    state: "present",
    identity,
    complete: value.complete === true,
    repositories: value.repositories as unknown[],
  } as const;
}

function addRunningClaims(file: string, running: Set<string>): boolean {
  const claim = readRunningClaim(file);
  if (claim.state !== "present") return claim.state === "absent";
  const alive = isAliveSync(claim.identity);
  if (!alive.ok)
    log.warn("the dispatcher could not check an owner tick's liveness", {
      path: file,
      reason: alive.failure.reason,
    });
  if (alive.ok && alive.value.state === "dead") {
    remove(file);
    return true;
  }
  let complete = alive.ok && claim.complete;
  for (const name of claim.repositories) {
    const slug = typeof name === "string" ? repoSlug(name) : null;
    if (slug === null) complete = false;
    else running.add(slug);
  }
  return complete;
}

function runningClaims(state: string): {
  running: Set<string>;
  complete: boolean;
} {
  const running = new Set<string>();
  let complete = true;
  const root = claimsDir(state);
  const found = attempt(
    "unavailable",
    "cannot read the host's running owner claims",
    () => readdirSync(root),
  );
  if (!found.ok) {
    const absent = errnoCode(found.failure.cause) === "ENOENT";
    if (!absent)
      log.warn("the dispatcher could not read its owner tick journal", {
        path: root,
        reason: found.failure.reason,
        code: errnoCode(found.failure.cause),
      });
    return { running, complete: absent };
  }
  const until = performance.now() + 250;
  let checked = 0;
  for (const name of found.value) {
    if (!name.endsWith(".json")) continue;
    if (checked++ >= 500 || performance.now() >= until) {
      log.warn("the owner tick journal could not be read within its budget", {
        path: root,
      });
      return { running, complete: false };
    }
    if (!addRunningClaims(join(root, name), running)) complete = false;
  }
  return { running, complete };
}

export function ownerClaimsOf(
  { root, claims, complete }: OwnerInventory,
  challenges: readonly OwnerChallenge[] = [],
): OwnerClaims {
  const live = runningClaims(root);
  const repositories: OwnerClaim[] = [
    ...new Set([...claims.keys(), ...live.running]),
  ].map((repository) => ({
    repository,
    local: claims.get(repository) === true,
    running: live.running.has(repository),
  }));
  return {
    repositories: repositories.slice(0, 500),
    complete: complete && live.complete && repositories.length <= 500,
    challenges,
  };
}
