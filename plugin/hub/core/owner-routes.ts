import { ok, type Outcome } from "../../shared/outcome.ts";
import { DRAIN_MS } from "./claim-operations.ts";
import { quarantineStatus } from "./claims.ts";
import type { Authorized } from "./host-operations.ts";
import type {
  OwnerChallenge,
  OwnerClaims,
  OwnerLeaseAnswer,
  OwnerStatus,
} from "./host-wire.ts";
import { type OwnerPorts, syncOwnerDisable } from "./owner-disables.ts";
import {
  decideOwner,
  observeOwnerUndo,
  pendingOwnerUndos,
  readOwnerUndo,
  type OwnerDisable,
} from "./owner-operations.ts";
import { DIRECTORY_PARTITION, repositoryPartition } from "./partitions.ts";
import { METRIC } from "./signals.ts";
import type { UnitContext } from "./unit.ts";

type LeaseCall = "hello" | "renew";

export function ownerControl(
  ports: Pick<OwnerPorts, "observability">,
  context: UnitContext,
  at: number,
  outcome: "disabled" | "undo-requested" | "undo-cancelled" | "undone",
): void {
  ports.observability.event(context, {
    name: "hub.owner.control",
    at,
    fields: { outcome },
  });
  ports.observability.metric(context, {
    name: METRIC.ownerControls,
    value: 1,
    at,
    labels: { outcome },
  });
}

/**
 * An acknowledgement echoes a challenge the hub only sends after the
 * request is recorded. A delayed pre-request hello cannot acknowledge it.
 */
export async function ownerHello(
  ports: OwnerPorts,
  context: UnitContext,
  auth: Authorized,
  reports: OwnerClaims | undefined,
  now: number,
): Promise<Outcome<OwnerChallenge[]>> {
  if (reports === undefined) return ok([]);
  const pending = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    pendingOwnerUndos,
    null,
  );
  if (!pending.ok) return pending;
  const reportsByRepo = new Map(
    reports.repositories.map((row) => [row.repository, row]),
  );
  const echoes = new Map(
    reports.challenges.map((row) => [row.repository, row.token]),
  );
  const challenges: OwnerChallenge[] = [];
  for (const { repository, token } of pending.value) {
    const report = reportsByRepo.get(repository);
    const claimed = report?.local === true || report?.running === true;
    const echoed = echoes.get(repository) === token;
    if (claimed || (echoed && reports.complete)) {
      const observed = await ports.storage.run(
        context,
        DIRECTORY_PARTITION,
        observeOwnerUndo,
        {
          repository,
          token,
          host: auth.host,
          now,
          state: claimed ? "claimed" : "clean",
        },
      );
      if (!observed.ok) return observed;
      if (claimed && observed.value)
        ownerControl(ports, context, now, "undo-cancelled");
    } else {
      challenges.push({ repository, token });
    }
  }
  return ok(challenges);
}

/**
 * Each repository's state is checked against both stores. SQLite checks the
 * disable again in the same transaction that could grant or extend a lease.
 */
export async function ownerAnswers(
  ports: OwnerPorts,
  context: UnitContext,
  auth: Authorized,
  repositories: readonly string[],
  claims: ReadonlySet<string>,
  now: number,
  call: LeaseCall,
  ownerAware = true,
): Promise<Outcome<OwnerLeaseAnswer[]>> {
  if (repositories.length === 0) return ok([]);
  const outside = await ports.disableRecords.read(context);
  if (!outside.ok) return outside;
  const quarantine = await quarantineStatus(ports.storage, context, now);
  if (!quarantine.ok) return quarantine;
  const records = new Map(outside.value.map((row) => [row.repository, row]));
  const answers: OwnerLeaseAnswer[] = [];
  const counts = new Map<string, number>();
  const allowed = ownerAware && !quarantine.value.active;
  for (const repository of repositories) {
    const external = records.get(repository);
    if (external !== undefined) {
      const synced = await syncOwnerDisable(ports, context, external);
      if (!synced.ok) return synced;
    }
    const decision = await ports.storage.run(
      context,
      repositoryPartition(repository),
      decideOwner,
      {
        host: auth.host,
        now,
        claim: allowed && call === "hello" && claims.has(repository),
        renew: allowed,
      },
    );
    if (!decision.ok) return decision;
    const { disable, lease, outcome } = decision.value;
    const disabled = await ownerDisabledStatus(
      ports,
      context,
      disable,
      external,
      now,
    );
    if (!disabled.ok) return disabled;
    const status =
      disabled.value ??
      (quarantine.value.active
        ? "quarantine"
        : lease === null
          ? "none"
          : "leased");
    const counted =
      disabled.value ?? (status === "quarantine" ? status : outcome);
    counts.set(counted, (counts.get(counted) ?? 0) + 1);
    answers.push({
      repository,
      owner: status === "leased" ? (lease?.host ?? null) : null,
      leaseUntil: status === "leased" ? (lease?.leaseUntil ?? null) : null,
      drainMs: DRAIN_MS,
      status,
      ...(status === "disabled" && disable !== null
        ? { releaseGeneration: disable.generation }
        : {}),
    });
  }
  for (const [outcome, value] of counts)
    ports.observability.metric(context, {
      name: METRIC.ownerLeases,
      value,
      at: now,
      labels: { call, outcome },
    });
  return ok(answers);
}

async function ownerDisabledStatus(
  ports: OwnerPorts,
  context: UnitContext,
  disable: OwnerDisable | null,
  external: OwnerDisable | undefined,
  now: number,
): Promise<Outcome<OwnerStatus | null>> {
  if (disable === null || disable.disabledUntil === null) return ok(null);
  if (
    external?.generation !== disable.generation ||
    now < disable.disabledUntil
  )
    return ok("releasing");
  const undo = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    readOwnerUndo,
    {
      repository: disable.repository,
    },
  );
  if (!undo.ok) return undo;
  const blocks =
    undo.value !== null &&
    undo.value.generation === disable.generation + 1 &&
    undo.value.state !== "cancelled";
  return ok(blocks ? "releasing" : "disabled");
}
