import { ok, type Outcome } from "../../shared/outcome.ts";
import { DRAIN_MS } from "./claim-operations.ts";
import { quarantineStatus } from "./claims.ts";
import { hashText } from "./host-crypto.ts";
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
  keepOwnerEpoch,
  observeOwnerUndo,
  pendingOwnerUndos,
  readOwnerUndo,
  type OwnerDecision,
  type OwnerDisable,
  type OwnerUndo,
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
  const pending = await ownerUndoRequests(
    ports,
    context,
    auth.host,
    reports.releaseEpoch,
  );
  if (!pending.ok) return pending;
  const reportsByRepo = new Map(
    reports.repositories.map((row) => [row.repository, row]),
  );
  const echoes = new Map(reports.challenges.map((row) => [row.token, row]));
  const challenges: OwnerChallenge[] = [];
  const scope = new Set(auth.scope.repositories);
  for (const undo of pending.value) {
    const { repository, token } = undo;
    const report = reportsByRepo.get(repository);
    const claimed = report?.local === true || report?.running === true;
    const scoped = scope.has(repository);
    const challenge = await undoChallenge(undo, auth.host, scoped);
    const observation = undoObservation(
      {
        scoped,
        claimed,
        complete: reports.complete,
        designated: undo.designatedHost === auth.host,
      },
      echoes.get(challenge.token),
      challenge,
    );
    if (observation === null || !scoped) challenges.push(challenge);
    if (observation === null) continue;
    const observed = await ports.storage.run(
      context,
      DIRECTORY_PARTITION,
      observeOwnerUndo,
      {
        repository,
        token,
        host: auth.host,
        now,
        state: observation,
      },
    );
    if (!observed.ok) return observed;
    if (observation === "claimed" && observed.value)
      ownerControl(ports, context, now, "undo-cancelled");
  }
  return ok(challenges);
}

function undoObservation(
  report: {
    scoped: boolean;
    claimed: boolean;
    complete: boolean;
    designated: boolean;
  },
  echo: OwnerChallenge | undefined,
  challenge: OwnerChallenge,
): "claimed" | "unclean" | "clean" | null {
  if (report.claimed) return report.scoped ? "claimed" : "unclean";
  if (report.designated && !report.scoped) return "unclean";
  return report.complete &&
    echo?.token === challenge.token &&
    echo.repository === challenge.repository &&
    echo.releaseGeneration === challenge.releaseGeneration
    ? "clean"
    : null;
}

async function ownerUndoRequests(
  ports: OwnerPorts,
  context: UnitContext,
  host: string,
  epoch: string | undefined,
): Promise<Outcome<OwnerUndo[]>> {
  if (epoch !== undefined) {
    const saved = await ports.storage.run(
      context,
      DIRECTORY_PARTITION,
      keepOwnerEpoch,
      { host, epoch },
    );
    if (!saved.ok) return saved;
  }
  return ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    pendingOwnerUndos,
    null,
  );
}

async function undoChallenge(
  { repository, token, designatedHost, generation }: OwnerUndo,
  host: string,
  scoped: boolean,
): Promise<OwnerChallenge> {
  if (!scoped) {
    const opaque = await hashText(
      JSON.stringify(["jig-owner-undo-v1", token, host]),
    );
    return { token: opaque };
  }
  return {
    repository,
    token,
    ...(designatedHost === host ? { releaseGeneration: generation - 1 } : {}),
  };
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
  const quarantined = quarantine.value.active;
  const allowed = ownerAware && !quarantined;
  for (const repository of repositories) {
    const result = await repositoryOwnerAnswer(ports, context, {
      repository,
      external: records.get(repository),
      host: auth.host,
      now,
      claim: allowed && call === "hello" && claims.has(repository),
      renew: allowed,
      quarantined,
    });
    if (!result.ok) return result;
    const { answer, outcome } = result.value;
    counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
    answers.push(answer);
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

interface RepositoryOwnerRequest {
  repository: string;
  external: OwnerDisable | undefined;
  host: string;
  now: number;
  claim: boolean;
  renew: boolean;
  quarantined: boolean;
}

async function repositoryOwnerAnswer(
  ports: OwnerPorts,
  context: UnitContext,
  {
    repository,
    external,
    host,
    now,
    claim,
    renew,
    quarantined,
  }: RepositoryOwnerRequest,
): Promise<Outcome<{ answer: OwnerLeaseAnswer; outcome: string }>> {
  if (external !== undefined) {
    const synced = await syncOwnerDisable(ports, context, external);
    if (!synced.ok) return synced;
  }
  const decision = await ports.storage.run(
    context,
    repositoryPartition(repository),
    decideOwner,
    { host, now, claim, renew },
  );
  if (!decision.ok) return decision;
  const disabled = await ownerDisabledStatus(
    ports,
    context,
    decision.value.disable,
    external,
    now,
  );
  if (!disabled.ok) return disabled;
  return ok(
    ownerReply(repository, decision.value, quarantined, disabled.value),
  );
}

function ownerReply(
  repository: string,
  { lease, outcome }: OwnerDecision,
  quarantine: boolean,
  disabled: OwnerStatus | null,
): { answer: OwnerLeaseAnswer; outcome: string } {
  const status =
    disabled ??
    (quarantine ? "quarantine" : lease === null ? "none" : "leased");
  const visible = status === "leased" ? lease : null;
  return {
    outcome: disabled ?? (quarantine ? "quarantine" : outcome),
    answer: {
      repository,
      owner: visible?.host ?? null,
      leaseUntil: visible?.leaseUntil ?? null,
      drainMs: DRAIN_MS,
      status,
    },
  };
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
