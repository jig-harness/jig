// The real SQLite storage as a replay layer. Each operation of the model is
// answered by storage, driven by the harness (host, network and clock
// actions, with the storage state read back), or owed by the issue that will
// build it (storage-rules.ts). The storage module is a constructor argument so a mutated build
// can be replayed with the same cases.

import { accessSync, constants, statfsSync } from "node:fs";
import { isRecord } from "../../../lib/record.ts";
import { swallow } from "../../../plugin/shared/errors.ts";
import { recoveryFixture } from "../../design/hub-storage-recovery-fixture.ts";
import type {
  HubEvent,
  Operation,
  StateSummary,
} from "../hub-admission-types.ts";
import { refusal } from "./aliases.ts";
import { ReplayCaseError, type ReplayCase } from "./cases.ts";
import { unhex } from "./identifiers.ts";
import type { DecisionFacet, Observed } from "./compare.ts";
import {
  STORAGE_ALIASES,
  STORAGE_GAPS,
  STORAGE_OPERATIONS,
  STORAGE_PROJECTIONS,
  storageBoundary,
  storageOwed,
} from "./storage-rules.ts";
import type { ReplaySubject, Session, StepContext } from "./subject.ts";
import {
  type Result,
  StorageWorld,
  type StorageModule,
} from "./storage-world.ts";

type Handler = (
  world: StorageWorld,
  ctx: StepContext,
) => Promise<DecisionFacet>;
const need = (value: number | undefined): number => {
  if (value === undefined)
    throw new ReplayCaseError("A recorded event lacks a field");
  return value;
};
const answer = (result: Result, accepted: string, ctx: StepContext) =>
  result.ok ? { kind: accepted } : refusal(STORAGE_ALIASES, result.code, ctx);

/** A field of the reply storage gave, as text. */
const replied = (value: unknown, field: string) =>
  String(isRecord(value) ? value[field] : undefined);

const HANDLERS: Partial<Record<Operation, Handler>> = {
  "grant.issue": async (w, ctx) =>
    answer(await w.issueGrant(need(ctx.step.event.host)), "ack", ctx),
  "grant.revoke": async (w, ctx) =>
    answer(await w.revokeGrant(need(ctx.step.event.host)), "ack", ctx),
  "work.claim": async (w, ctx) => {
    const { event } = ctx.step;
    const attempt = need(event.attempt);
    const result = await w.claim(
      ctx.index,
      need(event.host),
      attempt,
      need(event.grantRevision),
    );
    const named = result.ok && w.claimNamed(attempt, result.value);
    return answer(result, named ? "claimed" : "claimed another attempt", ctx);
  },
  "effect.reserve": async (w, ctx) => {
    const {
      index,
      previous,
      step: { event },
    } = ctx;
    const next = previous.reservations.length;
    const result = await w.reserve(
      index,
      next,
      need(event.host),
      need(event.attempt),
      need(event.grantRevision),
      event.effectKind ?? "launch",
    );
    return result.ok
      ? {
          kind: "reserved",
          reservation: unhex(replied(result.value, "reservationId")),
        }
      : refusal(STORAGE_ALIASES, result.code, ctx);
  },
  "effect.consume": async (w, ctx) => {
    const {
      index,
      step: { event },
    } = ctx;
    const result = await w.consume(
      index,
      need(event.reservation),
      need(event.invocation),
    );
    return result.ok
      ? {
          kind: "admitted",
          invocation: unhex(replied(result.value, "invocationId")),
        }
      : refusal(STORAGE_ALIASES, result.code, ctx);
  },
  "effect.admitted": async (w, ctx) => {
    const {
      boundary,
      step: { event },
    } = ctx;
    const signed = await w.signReceipt(need(event.reservation));
    if (boundary)
      return signed?.ok
        ? { kind: "receipt-issued" }
        : { kind: "withheld", code: String(signed?.code ?? "no-receipt") };
    if (signed === undefined)
      return { kind: "refused", code: "no-reply-right" };
    return signed.ok
      ? { kind: "receipt-issued" }
      : refusal(STORAGE_ALIASES, String(signed.code), ctx);
  },
  "effect.reconcile": async (w, ctx) => {
    const {
      index,
      step: { event },
    } = ctx;
    const result = await w.reconcile(
      index,
      need(event.reservation),
      need(event.invocation),
      need(event.attempt),
      event.evidence ?? "",
    );
    return result.ok
      ? { kind: "settled", state: replied(result.value, "state") }
      : refusal(STORAGE_ALIASES, result.code, ctx);
  },
  "effect.escalate": async (w, ctx) => {
    const {
      index,
      step: { event },
    } = ctx;
    return answer(
      await w.escalate(index, need(event.reservation), need(event.invocation)),
      "escalated",
      ctx,
    );
  },
  "effect.abandon": async (w, ctx) =>
    answer(
      await w.abandon(ctx.index, need(ctx.step.event.reservation)),
      "abandoned",
      ctx,
    ),
  "lease.release": async (w, ctx) => {
    const { event } = ctx.step;
    const result = await w.release(
      ctx.index,
      need(event.leaseId),
      need(event.host),
    );
    return result.ok
      ? {
          kind: "released",
          exclusivityStillHeld: result.value.exclusivityStillHeld,
        }
      : refusal(STORAGE_ALIASES, result.code, ctx);
  },
  "restore.fence": async (w) => {
    const unmoved = await w.restore();
    return { kind: unmoved === undefined ? "ack" : `kept ${unmoved}` };
  },
  "restore.open": async (w, ctx) => {
    const unconsumed = ctx.previous.reservations.some(
      (r) => r.state === "reserved",
    );
    const now = w.reopened(unconsumed);
    if (now === "held")
      return refusal(STORAGE_ALIASES, "quarantine-active", ctx);
    return { kind: now === "open" ? "ack" : now };
  },
  "network.lose-reply": async (w, { step: { event } }) => {
    w.peer.loseReply(need(event.reservation));
    return { kind: "ack" };
  },
  "hub.crash": async (w) => {
    w.crash();
    return { kind: "ack" };
  },
  "hub.recover": async (w) => {
    await w.recover();
    return { kind: "ack" };
  },
  "host.crash": async (w, { step: { event } }) => {
    w.peer.hostCrash(need(event.host));
    return { kind: "ack" };
  },
  "host.record-handoff": async (w, { step: { event } }) =>
    w.peer.recordHandoff(need(event.reservation))
      ? { kind: "handoff-started" }
      : { kind: "refused", code: "receipt-unusable" },
  "host.burn-unused": async (w, { step: { event } }) =>
    w.peer.burn(need(event.reservation), need(event.invocation))
      ? { kind: "burned-unused" }
      : { kind: "refused", code: "handoff-already-decided" },
  "host.launch": async (w, { step: { event } }) => {
    const outcome = w.peer.launch(need(event.reservation));
    return outcome === "launched"
      ? { kind: "launched" }
      : { kind: "refused", code: outcome };
  },
  "lease.expire": async (w) => {
    const ends = w.reader.liveLeaseExpiry();
    if (ends !== undefined) w.nowMs = ends + 1;
    return {
      kind: "released",
      exclusivityStillHeld: w.reader.heldByOpenEffect(),
    };
  },
};

function hostsOf(state: StateSummary, event: HubEvent): number[] {
  const hosts = new Set(state.hosts.map((h) => h.host));
  if (event.host !== undefined) hosts.add(event.host);
  return [...hosts].sort((a, b) => a - b);
}

class StorageSession implements Session {
  private readonly world: StorageWorld;
  private readonly cleanup: () => void;

  constructor(world: StorageWorld, cleanup: () => void) {
    this.world = world;
    this.cleanup = cleanup;
  }

  async act(ctx: StepContext): Promise<Observed> {
    const { world } = this;
    const handler = HANDLERS[ctx.step.event.op];
    if (!handler)
      throw new ReplayCaseError(`No storage handler for ${ctx.step.event.op}`);
    await world.prepare(ctx.step.event);
    const start = world.beginStep();
    const decision = await handler(world, ctx);
    world.assertNoFailure();
    const effects = world.effectsSince(start);
    return {
      decision,
      state: {
        quarantine: world.quarantined(),
        ...world.reader.readState(hostsOf(ctx.step.state, ctx.step.event)),
      },
      durable: world.reader.readDurable(),
      effects,
    };
  }

  close() {
    this.world.close();
    this.cleanup();
  }
}

/** These replays test logical crashes, so their SQLite and WAL files can
 * live on Linux tmpfs without waiting for unrelated writes on the CI disk. */
function replayScratchRoot(): string | undefined {
  if (process.platform !== "linux") return undefined;
  const root = "/dev/shm";
  try {
    accessSync(root, constants.W_OK | constants.X_OK);
    if (statfsSync(root).type === 0x01021994) return root; // TMPFS_MAGIC
  } catch (error) {
    swallow(error, "Linux tmpfs is unavailable for replay scratch");
  }
  return undefined;
}

export function storageSubject(
  module: StorageModule,
  name = "storage",
): ReplaySubject {
  const scratchRoot = replayScratchRoot();
  return {
    name,
    operations: STORAGE_OPERATIONS,
    aliases: STORAGE_ALIASES,
    fieldGaps: STORAGE_GAPS,
    projections: STORAGE_PROJECTIONS,
    owedByContext: storageOwed,
    boundaryAt: storageBoundary,
    async open(replayCase: ReplayCase): Promise<Session> {
      const fixture = recoveryFixture(scratchRoot);
      const world = new StorageWorld(module, fixture);
      try {
        await world.start(replayCase.initial);
        if (replayCase.steps.some((s) => s.event.op === "restore.fence"))
          world.backup();
      } catch (error) {
        world.close();
        fixture[Symbol.dispose]();
        throw error;
      }
      return new StorageSession(world, () => fixture[Symbol.dispose]());
    },
  };
}
