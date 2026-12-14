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
import { originRepoOutcome } from "../../shared/outbound/github-scope.ts";
import { attempt } from "../../shared/outcome.ts";
import { stateRoot } from "../receipts.ts";
import type { MachineConfig } from "./machine-config.ts";

const claimsDir = () => join(stateRoot(), "owner-ticks");

function machineClaims(machine: MachineConfig | null) {
  const claims = new Map<string, boolean>();
  let complete = true;
  for (const { path, owner } of machine?.repositories ?? []) {
    const origin = originRepoOutcome(path);
    if (!origin.ok) {
      if (owner) complete = false;
      continue;
    }
    const slug = origin.value === null ? null : repoSlug(origin.value);
    if (slug !== null) claims.set(slug, owner || claims.get(slug) === true);
  }
  return { claims, complete };
}

function remove(path: string): void {
  const removed = attempt(
    "unavailable",
    "cannot remove the tick's owner claims",
    () => rmSync(path, { force: true }),
  );
  if (!removed.ok) swallow(removed.failure.cause, removed.failure.reason);
}

export function trackOwnerTick(machine: MachineConfig | null): {
  kept: boolean;
  release: () => void;
} {
  const { claims, complete } = machineClaims(machine);
  const repositories = [...claims]
    .filter(([, owner]) => owner)
    .map(([name]) => name);
  if (complete && repositories.length === 0)
    return { kept: true, release: () => undefined };
  const root = claimsDir();
  const file = join(root, `${randomUUID()}.json`);
  const temporary = `${file}.tmp`;
  const kept = attempt(
    "unavailable",
    "cannot keep the tick's owner claims",
    () => {
      mkdirSync(root, { recursive: true, mode: 0o700 });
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
    swallow(kept.failure.cause, kept.failure.reason);
  }
  return { kept: kept.ok, release: () => remove(file) };
}

function addRunningClaims(file: string, running: Set<string>): boolean {
  const decoded = attempt(
    "unavailable",
    "cannot read a running tick's owner claims",
    (): unknown => JSON.parse(readFileSync(file, "utf8")),
  );
  if (!decoded.ok) return errnoCode(decoded.failure.cause) === "ENOENT";
  const value = asObject(decoded.value);
  const identity = decodeIdentity(value?.identity);
  if (
    identity === null ||
    value?.version !== 1 ||
    !Array.isArray(value.repositories)
  )
    return false;
  const alive = isAliveSync(identity);
  if (alive.ok && alive.value.state === "dead") {
    remove(file);
    return true;
  }
  let complete = alive.ok && value.complete === true;
  for (const name of value.repositories) {
    const slug = typeof name === "string" ? repoSlug(name) : null;
    if (slug === null) complete = false;
    else running.add(slug);
  }
  return complete;
}

function runningClaims(): { running: Set<string>; complete: boolean } {
  const running = new Set<string>();
  let complete = true;
  const root = claimsDir();
  const found = attempt(
    "unavailable",
    "cannot read the host's running owner claims",
    () => readdirSync(root),
  );
  if (!found.ok)
    return { running, complete: errnoCode(found.failure.cause) === "ENOENT" };
  for (const name of found.value) {
    if (!name.endsWith(".json")) continue;
    if (!addRunningClaims(join(root, name), running)) complete = false;
  }
  return { running, complete };
}

export function ownerClaimsOf(
  machine: MachineConfig,
  challenges: readonly OwnerChallenge[] = [],
): OwnerClaims {
  const { claims, complete } = machineClaims(machine);
  const live = runningClaims();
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
