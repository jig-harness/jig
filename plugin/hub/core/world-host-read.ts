import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  FAILURE_CLASSES,
  type FailureClass,
  type OutboundFailure,
} from "../../shared/outbound/failure.ts";
import { packHostRead } from "./host-read-size.ts";
import type { Authorized } from "./host-operations.ts";
import { asObject, scopeCovers } from "./host-wire.ts";
import { readInFlightRead } from "./operations.ts";
import {
  DIRECTORY_PARTITION,
  hostPartition,
  parsePartition,
  repositoryPartition,
} from "./partitions.ts";
import type { HubPorts } from "./ports.ts";
import { codedResponse } from "./routes.ts";
import type { HubResponse } from "./serving.ts";
import { runUnit, type UnitContext } from "./unit.ts";
import { linearIssueId } from "./world-facts.ts";
import {
  githubIssueTarget,
  issueTarget,
  queueTarget,
  readWorldTargets,
  takeWorldRate,
  type HeldTarget,
  type TargetKind,
} from "./world-operations.ts";
import { withWorldReadLease } from "./world-read-lease.ts";
import { persistWorldRead } from "./world-read-write.ts";
import { pullReadHold, type WorldReader } from "./world-reader.ts";
import { ACTIVE_REPORT_MS, drift } from "./world-refresh.ts";
import { stepWorldInventory } from "./world-inventory.ts";

const MINUTE_MS = 60_000;
const READS_PER_MINUTE = 30;
const MAX_TARGETS = 50;
const REFRESH_MS = 1_000;
const REPLY_MARGIN_MS = 100;

interface ReadTarget {
  readonly partition: string;
  readonly target: string;
  readonly kind: TargetKind;
  readonly queue?: string;
  readonly inventory?: true;
}

type ReadPorts = Pick<HubPorts, "clock" | "storage" | "observability">;

function linearTargetOf(input: Record<string, unknown>): ReadTarget | null {
  const { id, queue } = input;
  const identifier = /^[a-zA-Z0-9_-]{1,128}$/u;
  if (typeof queue !== "string" || !identifier.test(queue)) return null;
  const team = queue.toUpperCase();
  const base = {
    partition: DIRECTORY_PARTITION,
    kind: "linear" as const,
    queue: team,
  };
  if (input.kind === "queue")
    return { ...base, target: queueTarget(team), inventory: true };
  const canonical = linearIssueId(id);
  return canonical === null
    ? null
    : { ...base, target: issueTarget(canonical) };
}

/** The positive whole number `value` is, or null. */
const numbered = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;

/** A target of the repository partition `partition`: the repository, a pull request or a GitHub issue. */
function repositoryTargetOf(
  input: Record<string, unknown>,
  partition: string,
): ReadTarget | null {
  if (input.kind === "repo") return { partition, target: "repo", kind: "repo" };
  if (input.kind !== "pull" && input.kind !== "issue") return null;
  const number = numbered(input[input.kind]);
  if (number === null) return null;
  return input.kind === "pull"
    ? { partition, target: `pull:${number}`, kind: "pull" }
    : { partition, target: githubIssueTarget(number), kind: "issue" };
}

function targetOf(value: unknown): ReadTarget | null {
  const input = asObject(value);
  if (!input) return null;
  if (input.kind === "linear" || input.kind === "queue")
    return linearTargetOf(input);
  if (typeof input.repository !== "string") return null;
  const partition = repositoryPartition(input.repository.toLowerCase());
  return parsePartition(partition).ok
    ? repositoryTargetOf(input, partition)
    : null;
}

function allowed(target: ReadTarget, auth: Authorized): boolean {
  return scopeCovers(auth.scope, target.partition, target.queue);
}

function visible(
  target: ReadTarget,
  held: HeldTarget | undefined,
): HeldTarget | null {
  if (!held) return null;
  if (target.kind !== "linear") return held;
  return !held.departed && held.scope === target.queue ? held : null;
}

interface ReadStatus {
  readonly failure?: FailureClass;
  readonly resetAt?: number;
}

interface ReadResult extends ReadStatus {
  readonly copy: HeldTarget | null;
}

function refreshFailed({
  code,
  until,
}: Pick<OutboundFailure, "code" | "until">): ReadStatus {
  return {
    failure: code,
    ...(code === "rate-limited" && until !== undefined
      ? { resetAt: until }
      : {}),
  };
}

function propagatedFailure(
  results: readonly Outcome<ReadResult>[],
): Outcome<HubResponse> | null {
  let first: Extract<Outcome<ReadResult>, { ok: false }> | undefined;
  for (const result of results) {
    if (result.ok) continue;
    first ??= result;
    if (result.failure.code === "defect") return result;
  }
  return first && results.every((result) => !result.ok) ? first : null;
}

function readResponse(
  results: readonly Outcome<ReadResult>[],
): Outcome<HubResponse> {
  const failure = propagatedFailure(results);
  if (failure) return failure;
  const targets: Array<HeldTarget | null> = [];
  const resets: number[] = [];
  const failures: { index: number; code: FailureClass; resetAt?: number }[] =
    [];
  for (const result of results) {
    const { copy, failure, resetAt } = result.ok
      ? result.value
      : { copy: null, ...refreshFailed({ code: "unreachable" }) };
    if (failure !== undefined)
      failures.push({
        index: targets.length,
        code: failure,
        ...(resetAt === undefined ? {} : { resetAt }),
      });
    targets.push(copy);
    if (resetAt !== undefined) resets.push(resetAt);
  }
  return ok({
    status: 200,
    headers: { "content-type": "application/json" },
    body: packHostRead(targets, {
      ...(failures.length === 0 ? {} : { failures }),
      ...(resets.length === 0 ? {} : { resetAt: Math.max(...resets) }),
    }),
  });
}

async function readQueue(
  ports: ReadPorts,
  reader: WorldReader,
  context: UnitContext,
  team: string,
): Promise<Outcome<ReadStatus>> {
  for (;;) {
    const page = await stepWorldInventory(ports, reader, context, team);
    if (!page.ok) {
      const code = FAILURE_CLASSES.find(
        (candidate) => candidate === page.failure.code,
      );
      if (code === undefined) return page;
      const { failure } = page;
      const until =
        "until" in failure && typeof failure.until === "number"
          ? failure.until
          : undefined;
      return ok(
        refreshFailed(until === undefined ? { code } : { code, until }),
      );
    }
    if (page.value.done) return ok({});
  }
}

export function hostWorldReader(
  ports: ReadPorts,
  reader: WorldReader,
  storageFailure?: (thrown: unknown) => "busy" | "unavailable" | null,
) {
  async function one(
    context: UnitContext,
    host: string,
    target: ReadTarget,
    notOlderThan: number,
    activeNotOlderThan: number,
    refreshUntil: number,
    copyOnly: boolean,
  ): Promise<Outcome<ReadResult>> {
    const { partition } = target;
    const load = (unit: UnitContext) =>
      ports.storage.run(unit, partition, readWorldTargets, {
        targets: [target.target],
        activeSince: Math.max(0, ports.clock.now() - ACTIVE_REPORT_MS),
      });
    const copied = (held: HeldTarget | undefined) => ({
      copy: visible(target, held),
    });
    const currentCopy = async (
      unit: UnitContext,
      status: ReadStatus = {},
    ): Promise<Outcome<ReadResult>> => {
      const current = await load(unit);
      return current.ok
        ? ok({ ...copied(current.value[0]), ...status })
        : current;
    };
    const fresh = (held: HeldTarget | undefined) =>
      held?.confirmedAt != null &&
      held.confirmedAt >=
        (target.kind === "pull" ? activeNotOlderThan : notOlderThan);
    const observeFailure = (code: string) => {
      ports.observability.event(context, {
        name: "hub.world.target-unreadable",
        at: ports.clock.now(),
        code,
        fields: { target: target.target, partition },
      });
    };
    const first = await load(context);
    if (!first.ok) {
      observeFailure(first.failure.code);
      return first;
    }
    const held = first.value[0];
    if (copyOnly || pullReadHold(held) !== null || fresh(held))
      return ok(copied(held));

    let lastHeld = held;
    const stale = () =>
      ok({ ...copied(lastHeld), ...refreshFailed({ code: "unreachable" }) });
    const refreshUnavailable = (code: string) => {
      if (code !== "busy") observeFailure(code);
      return stale();
    };
    if (ports.clock.now() >= refreshUntil) return stale();
    const owner = await ports.storage.run(
      context,
      partition,
      readInFlightRead,
      {
        target: target.target,
      },
    );
    if (!owner.ok) return refreshUnavailable(owner.failure.code);
    if (owner.value !== null && owner.value.deadlineAt > ports.clock.now())
      return stale();

    const refresh = async (unit: UnitContext): Promise<Outcome<ReadResult>> => {
      const current = await load(unit);
      if (!current.ok) return current;
      const latest = current.value[0];
      lastHeld = latest;
      if (pullReadHold(latest) !== null || fresh(latest))
        return ok<ReadResult>(copied(latest));

      const at = ports.clock.now();
      const count = await ports.storage.run(
        unit,
        hostPartition(host),
        takeWorldRate,
        {
          key: "read-through",
          windowAt: Math.floor(at / MINUTE_MS) * MINUTE_MS,
          cap: READS_PER_MINUTE,
        },
      );
      if (!count.ok) return count;
      if (!count.value.taken)
        return ok<ReadResult>({
          ...copied(latest),
          ...refreshFailed({ code: "rate-limited" }),
        });
      if (target.inventory && target.queue !== undefined) {
        const inventory = await readQueue(ports, reader, unit, target.queue);
        if (!inventory.ok) return inventory;
        return currentCopy(unit, inventory.value);
      }
      const answer = await reader.read(unit, {
        partition,
        target: target.target,
        kind: target.kind,
        // A pull read is refreshed at the active bound, so it must also
        // retrieve the active-only facts that bound promises to refresh.
        active: target.kind === "pull" || (latest?.active ?? false),
        ...(latest === undefined ? {} : { held: latest }),
      });
      if (!answer.ok) return currentCopy(unit, refreshFailed(answer.failure));
      const saved = await persistWorldRead(
        ports,
        unit,
        partition,
        target.target,
        answer.value.writes,
        { at, swept: false },
      );
      if (!saved.ok) return saved;
      drift(ports, unit, partition, saved.value.changed.length);
      return currentCopy(unit);
    };

    const attempt = await withWorldReadLease(
      ports,
      context,
      partition,
      target.target,
      async (lease) => {
        const remaining =
          Math.min(refreshUntil, lease.deadlineAt) - ports.clock.now();
        if (remaining <= 0) return stale();
        const refreshed = await runUnit(
          ports,
          { name: context.unit, timeoutMs: remaining, stop: lease.signal },
          async (unit) => {
            try {
              return await refresh(unit);
            } catch (thrown) {
              const code = storageFailure?.(thrown);
              if (code) return failed(code, String(thrown), thrown);
              throw thrown;
            }
          },
        );
        return !refreshed.ok && refreshed.failure.code === "deadline-passed"
          ? stale()
          : refreshed;
      },
      (failure) => {
        ports.observability.event(context, {
          name: "hub.world.read-lease-release-deferred",
          at: ports.clock.now(),
          code: failure.code,
          fields: { target: target.target, partition },
        });
      },
    );
    if (!attempt.ok)
      return attempt.failure.code === "defect"
        ? attempt
        : refreshUnavailable(attempt.failure.code);
    return attempt.value.taken ? ok(attempt.value.value) : stale();
  }

  return async (
    context: UnitContext,
    auth: Authorized,
    body: Record<string, unknown>,
  ): Promise<Outcome<HubResponse>> => {
    const {
      targets,
      notOlderThan,
      activeNotOlderThan = notOlderThan,
      copyOnly = false,
    } = body;
    if (
      !Array.isArray(targets) ||
      targets.length > MAX_TARGETS ||
      typeof notOlderThan !== "number" ||
      !Number.isSafeInteger(notOlderThan) ||
      notOlderThan < 0 ||
      typeof copyOnly !== "boolean" ||
      typeof activeNotOlderThan !== "number" ||
      !Number.isSafeInteger(activeNotOlderThan) ||
      activeNotOlderThan < notOlderThan
    ) {
      return ok(
        codedResponse(
          400,
          "invalid-read",
          "read requires up to 50 targets and confirmation times in epoch milliseconds, with the active bound at least as recent as the default",
        ),
      );
    }
    const parsed: ReadTarget[] = [];
    for (const input of targets) {
      const target = targetOf(input);
      if (!target)
        return ok(
          codedResponse(
            400,
            "invalid-target",
            "read targets must name a repository, pull request, GitHub issue, Linear queue or Linear issue",
          ),
        );
      if (!allowed(target, auth))
        return ok(
          codedResponse(
            403,
            "outside-scope",
            "a requested target is outside the approved scope",
          ),
        );
      parsed.push(target);
    }
    const refreshUntil = Math.min(
      context.deadlineAt - REPLY_MARGIN_MS,
      ports.clock.now() + REFRESH_MS,
    );
    return readResponse(
      await Promise.all(
        parsed.map((target) =>
          one(
            context,
            auth.host,
            target,
            notOlderThan,
            activeNotOlderThan,
            refreshUntil,
            copyOnly,
          ),
        ),
      ),
    );
  };
}
