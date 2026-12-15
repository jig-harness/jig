/**
 * A host's `read` of the hub's copy (`POST /v1/read`): each target's copy,
 * refreshed through to the forge inside the call when no read confirmed it
 * within the host's bound and the caller's read-through allowance for the
 * minute has one left. The host credential has the host's allowance; its
 * drive passes, under the watch credential, read pull requests only and
 * share an allowance of their own, so they cannot spend the host's. A copy
 * whose refresh does not happen inside the call is answered as it is held,
 * with a `failures` entry whose `cause` says why:
 * `refresh-late` when no time was left to start it or it ran out of time,
 * `refresh-in-flight` when another read of it holds it,
 * `refresh-pending` when it already waits on a background read, and
 * `read-through-budget` when the caller's allowance is spent. A late or
 * unbudgeted pull request, GitHub issue or repository is marked to be read
 * in the background (`takeDueRead`), without the call's deadline, so the
 * host's next tick finds it confirmed; one being read is not marked again.
 * When that mark fails, the entry carries `marked: false`, so the answer
 * never promises a background read nothing scheduled.
 */
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  FAILURE_CLASSES,
  type FailureClass,
  type OutboundFailure,
} from "../../shared/outbound/failure.ts";
import { packHostRead } from "./host-read-size.ts";
import type { Authorized } from "./host-operations.ts";
import { asObject, linearTeams, scopeCovers } from "./host-wire.ts";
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
  writeWorld,
  type HeldTarget,
  type TargetKind,
} from "./world-operations.ts";
import { withWorldReadLease } from "./world-read-lease.ts";
import { persistWorldRead } from "./world-read-write.ts";
import { pullReadHold, type WorldReader } from "./world-reader.ts";
import { ACTIVE_REPORT_MS, drift } from "./world-refresh.ts";
import { MARKED_JOB } from "./world-marked.ts";
import { METRIC, type ReadServed } from "./signals.ts";
import { stepWorldInventory } from "./world-inventory.ts";
import {
  type QueueRowsAnswer,
  type QueueRowsRequest,
  queueRowsAnswer,
  teamsAnswer,
} from "./world-rows.ts";

const MINUTE_MS = 60_000;
const READS_PER_MINUTE = 30;
/**
 * A host's drive passes' read-throughs a minute, all passes together: the
 * hub's re-validation keeps an active pull request inside a pass's bound, so
 * a pass reads through only past a late re-validation.
 */
const PASS_READS_PER_MINUTE = 10;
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

type ReadPorts = Pick<HubPorts, "clock" | "storage" | "observability"> & {
  readonly scheduling?:
    | Pick<HubPorts["scheduling"], "wakeAfter" | "runSoon">
    | undefined;
};

/** Who reads: the host itself, or one of its drive passes under the watch credential. */
interface ReadCaller {
  readonly host: string;
  readonly pass: boolean;
}

/** The read-throughs `caller` may cause a minute: the host's own, or its passes' together. */
const allowance = ({ pass }: ReadCaller) =>
  pass
    ? { key: "read-through-pass", cap: PASS_READS_PER_MINUTE }
    : { key: "read-through", cap: READS_PER_MINUTE };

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

/**
 * Why `auth` may not read `target`; null when it may. The watch credential
 * reads pull requests only. A `pending` credential — the host's own, which
 * only `read` admits while its promotion cannot write (`host-routes.ts`,
 * `pendingOnBusy`) — is judged like a host one on purpose: it is the host's
 * session mid-promotion, not a lesser credential, so it may read any target
 * in its scope, exactly as the same host reads once promoted.
 */
function refusal(target: ReadTarget, auth: Authorized): string | null {
  if (!scopeCovers(auth.scope, target.partition, target.queue))
    return "a requested target is outside the approved scope";
  return auth.kind === "watch" && target.kind !== "pull"
    ? "the watch credential reads pull requests only"
    : null;
}

function visible(
  target: ReadTarget,
  held: HeldTarget | undefined,
): HeldTarget | null {
  if (!held) return null;
  if (target.kind !== "linear") return held;
  return !held.departed && held.scope === target.queue ? held : null;
}

/**
 * A copy as an answer packs it: the hub's scheduling and internal freshness
 * state stay inside the hub, which no host reads, and off the answer's byte
 * bound.
 */
function wireCopy(held: HeldTarget | null): HeldTarget | null {
  if (held === null) return null;
  const { readDueAt, openPullsBehind, ...copy } = held;
  void readDueAt;
  void openPullsBehind;
  return copy;
}

/** Why a copy outside its bound was not refreshed inside the call. */
type StaleCause =
  | "refresh-late"
  | "refresh-in-flight"
  | "refresh-pending"
  | "read-through-budget";

interface ReadStatus {
  readonly failure?: FailureClass;
  readonly resetAt?: number;
  readonly cause?: StaleCause;
  /** False when the mark that schedules the background read failed; absent otherwise. */
  readonly marked?: false;
}

interface ReadResult extends ReadStatus {
  readonly copy: HeldTarget | null;
}

/** What a read the copy answers alone returns. */
interface CopyResult {
  readonly copy: QueueRowsAnswer;
  readonly failure?: undefined;
  readonly resetAt?: undefined;
  readonly cause?: undefined;
  readonly marked?: undefined;
}

/** A read the copy answers without reading through: a queue's rows or the teams the application sees. */
type CopyRead =
  | { readonly kind: "teams" }
  | ({ readonly kind: "queue-rows" } & QueueRowsRequest);

const NAME = /^[a-zA-Z0-9_-]{1,128}$/u;
const MOST_NAMES = 100;

/** The names `value` lists, each a string of at most 128 characters; null when it lists none such. */
function names(value: unknown): string[] | null {
  return Array.isArray(value) &&
    value.length <= MOST_NAMES &&
    value.every(
      (name) => typeof name === "string" && name !== "" && name.length <= 128,
    )
    ? [...new Set(value as string[])]
    : null;
}

function copyReadOf(input: Record<string, unknown>): CopyRead | null {
  if (input.kind === "teams") return { kind: "teams" };
  const { queue } = input;
  const assignees = names(input.assignees);
  const states = names(input.states);
  if (
    typeof queue !== "string" ||
    !NAME.test(queue) ||
    assignees === null ||
    states === null
  )
    return null;
  return { kind: "queue-rows", queue: queue.toUpperCase(), assignees, states };
}

/** Why `auth` may not read `read`; null when it may. The watch credential reads pull requests only. */
function copyReadRefusal(read: CopyRead, auth: Authorized): string | null {
  const allowed =
    read.kind === "teams"
      ? linearTeams(auth.scope).length > 0
      : scopeCovers(auth.scope, DIRECTORY_PARTITION, read.queue);
  if (!allowed) return "a requested target is outside the approved scope";
  return auth.kind === "watch"
    ? "the watch credential reads pull requests only"
    : null;
}

/** One target of a host's read, parsed and checked against its scope; the refusal when it is not one. */
function parseTarget(
  input: unknown,
  auth: Authorized,
): ReadTarget | CopyRead | HubResponse {
  const object = asObject(input);
  if (object?.kind === "teams" || object?.kind === "queue-rows") {
    const read = copyReadOf(object);
    if (read === null)
      return codedResponse(
        400,
        "invalid-target",
        "a queue-rows read names a team key, and up to 100 assignees and states",
      );
    const refused = copyReadRefusal(read, auth);
    return refused === null
      ? read
      : codedResponse(403, "outside-scope", refused);
  }
  const target = targetOf(input);
  if (!target)
    return codedResponse(
      400,
      "invalid-target",
      "read targets must name a repository, pull request, GitHub issue, Linear queue or Linear issue",
    );
  const refused = refusal(target, auth);
  return refused === null
    ? target
    : codedResponse(403, "outside-scope", refused);
}

/** A read the copy answers alone: the teams, or a queue's rows. */
async function fromCopy(
  ports: ReadPorts,
  queues: readonly string[],
  context: UnitContext,
  auth: Authorized,
  read: CopyRead,
  notOlderThan: number,
): Promise<Outcome<CopyResult>> {
  // The served teams of the host's approved scope: nothing of another team leaves the hub.
  const visible = linearTeams(auth.scope).filter((team) =>
    queues.includes(team),
  );
  const answer =
    read.kind === "teams"
      ? await teamsAnswer(ports, context, visible)
      : await queueRowsAnswer(ports, context, read, visible);
  const fresh =
    answer.ok &&
    answer.value.confirmedAt !== null &&
    answer.value.confirmedAt >= notOlderThan;
  ports.observability.metric(context, {
    name: METRIC.readTargets,
    value: 1,
    at: ports.clock.now(),
    labels: {
      host: auth.host,
      caller: auth.kind === "watch" ? "pass" : "host",
      served: fresh ? "copy" : "stale",
    },
  });
  return answer.ok ? ok({ copy: answer.value }) : answer;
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
  results: readonly Outcome<ReadResult | CopyResult>[],
): Outcome<HubResponse> | null {
  let first:
    | Extract<Outcome<ReadResult | CopyResult>, { ok: false }>
    | undefined;
  for (const result of results) {
    if (result.ok) continue;
    first ??= result;
    if (result.failure.code === "defect") return result;
  }
  return first && results.every((result) => !result.ok) ? first : null;
}

/** One `failures` entry of a read's answer. */
interface FailureEntry {
  index: number;
  code: FailureClass;
  resetAt?: number;
  cause?: StaleCause;
  marked?: false;
}

/** The `failures` entry of the target at `index`, read as `read`; null when its refresh did not fail. */
function failureEntry(
  index: number,
  { failure, resetAt, cause, marked }: ReadResult | CopyResult,
): FailureEntry | null {
  if (failure === undefined) return null;
  return {
    index,
    code: failure,
    ...(resetAt === undefined ? {} : { resetAt }),
    ...(cause === undefined ? {} : { cause }),
    ...(marked === false ? { marked } : {}),
  };
}

function readResponse(
  results: readonly Outcome<ReadResult | CopyResult>[],
): Outcome<HubResponse> {
  const failure = propagatedFailure(results);
  if (failure) return failure;
  const targets: Array<HeldTarget | QueueRowsAnswer | null> = [];
  const resets: number[] = [];
  const failures: FailureEntry[] = [];
  for (const result of results) {
    const read: ReadResult | CopyResult = result.ok
      ? result.value
      : { copy: null, ...refreshFailed({ code: "unreachable" }) };
    const entry = failureEntry(targets.length, read);
    if (entry !== null) failures.push(entry);
    targets.push(read.copy);
    if (read.resetAt !== undefined) resets.push(read.resetAt);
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

/**
 * Mark `target`, whose refresh did not happen inside the call for `cause`,
 * to be read in the background, and say so. A Linear target is left to the
 * sweep: a queue's inventory is no target the marked-read job reads. A mark
 * that fails is observed and never fails the read; false then, so the answer
 * does not promise a background read nothing scheduled.
 */
async function markLate(
  ports: ReadPorts,
  context: UnitContext,
  target: ReadTarget,
  cause: StaleCause,
): Promise<boolean> {
  const { partition } = target;
  const marked =
    target.kind === "linear"
      ? null
      : await ports.storage.run(context, partition, writeWorld, {
          writes: [
            { target: target.target, kind: target.kind, facts: [], mark: true },
          ],
          now: ports.clock.now(),
          read: null,
          applied: [],
        });
  if (marked?.ok === true)
    void ports.scheduling?.wakeAfter?.(context, MARKED_JOB, 10_000);
  ports.observability.event(context, {
    name: "hub.world.read-through-late",
    at: ports.clock.now(),
    code: cause,
    fields: {
      target: target.target,
      partition,
      marked: marked?.ok === true,
      ...(marked === null || marked.ok
        ? {}
        : {
            markFailure: marked.failure.code,
            reason: marked.failure.reason,
          }),
    },
  });
  return marked === null || marked.ok;
}

/**
 * The confirmation time `held` must meet: the active bound for a pull request
 * the world view holds active (a `drive` label, or a drive a host reported
 * within `ACTIVE_REPORT_MS`), the background bound for any other target.
 */
const bound = (
  target: ReadTarget,
  held: HeldTarget,
  notOlderThan: number,
  activeNotOlderThan: number,
) =>
  target.kind === "pull" && held.active === true
    ? activeNotOlderThan
    : notOlderThan;

/** Whether a copy answered stale for `cause` is read in the background. */
/** Whether a read went through to the forge or the tracker inside the call. */
interface ReadTrace {
  through: boolean;
}

/** A read's arguments after its trace. */
type TraceRest<T> = T extends [ReadTrace, ...infer Rest] ? Rest : never;

/** Counts one target of a host's `read` by how it was served: from the copy, through, or neither. */
function countServed(
  ports: ReadPorts,
  context: UnitContext,
  { host, pass }: ReadCaller,
  answer: Outcome<ReadResult>,
  trace: ReadTrace,
): void {
  // Classified from the outcome, not from what the call attempted: a
  // failed refresh answers from a retained copy or none, and an answer
  // that holds no copy served none, so neither reads as through or from
  // the copy.
  const served: ReadServed = trace.through
    ? "through"
    : answer.ok &&
        answer.value.failure === undefined &&
        answer.value.copy !== null
      ? "copy"
      : "stale";
  ports.observability.metric(context, {
    name: METRIC.readTargets,
    value: 1,
    at: ports.clock.now(),
    labels: { host, caller: pass ? "pass" : "host", served },
  });
}

/** Whether a `repo` target is current (no pending mark and no open pull missing from `openPulls`). */
const repoCurrent = (target: ReadTarget, held: HeldTarget) =>
  target.kind !== "repo" ||
  (held.readDueAt === undefined && held.openPullsBehind !== true);

/** Why a copy-only `repo` copy is stale: a pending mark first, then a lagging listing. */
const repoStaleStatus = (held: HeldTarget): ReadStatus => ({
  ...refreshFailed({ code: "unreachable" }),
  cause: held.readDueAt !== undefined ? "refresh-pending" : "refresh-late",
});

/**
 * The answer a read can give without reading upstream, or null when it must
 * refresh: the copy as held, or — for a copy-only `repo` copy a pending mark
 * or a lagging listing makes stale — the copy with its stale status.
 */
function withoutRefresh(
  target: ReadTarget,
  held: HeldTarget | undefined,
  copyOnly: boolean,
  copied: (held: HeldTarget | undefined) => { copy: HeldTarget | null },
  fresh: (held: HeldTarget | undefined) => boolean,
): ReadResult | null {
  if (!copyOnly && pullReadHold(held) === null && !fresh(held)) return null;
  if (copyOnly && target.kind === "repo" && held !== undefined)
    return {
      ...copied(held),
      ...(repoCurrent(target, held) ? {} : repoStaleStatus(held)),
    };
  return copied(held);
}

/** Settle a refreshed copy: answer stale if a `repo` listing is still behind an applied open pull or a delivery marked it again while the read ran. */
function settledRefresh(
  target: ReadTarget,
  reloaded: Outcome<HeldTarget[]>,
  copied: (held: HeldTarget | undefined) => { copy: HeldTarget | null },
  trace: ReadTrace,
): Outcome<ReadResult> {
  if (!reloaded.ok) return reloaded;
  const updated = reloaded.value[0];
  if (target.kind === "repo" && updated !== undefined) {
    if (updated.readDueAt !== undefined)
      return ok({
        ...copied(updated),
        ...refreshFailed({ code: "unreachable" }),
        cause: "refresh-pending",
      });
    if (updated.openPullsBehind === true)
      return ok({
        ...copied(updated),
        ...refreshFailed({ code: "unreachable" }),
        cause: "refresh-late",
      });
  }
  trace.through = true;
  return ok(copied(updated));
}

const marks = (cause: StaleCause | undefined) =>
  cause === "refresh-late" || cause === "read-through-budget";

export function hostWorldReader(
  ports: ReadPorts,
  reader: WorldReader,
  storageFailure?: (thrown: unknown) => "busy" | "unavailable" | null,
  queues: readonly string[] = [],
) {
  const load = (context: UnitContext, partition: string, targets: string[]) =>
    ports.storage.run(context, partition, readWorldTargets, {
      targets,
      activeSince: Math.max(0, ports.clock.now() - ACTIVE_REPORT_MS),
    });

  function loadPartitions(context: UnitContext, parsed: readonly ReadTarget[]) {
    const groups = new Map<string, Set<string>>();
    for (const { partition, target } of parsed) {
      let group = groups.get(partition);
      if (group === undefined) {
        group = new Set();
        groups.set(partition, group);
      }
      group.add(target);
    }
    return new Map(
      Array.from(groups, ([partition, targets]) => [
        partition,
        load(context, partition, [...targets]).then((result) =>
          result.ok
            ? ok(new Map(result.value.map((held) => [held.target, held])))
            : result,
        ),
      ]),
    );
  }

  /** One target's answer, counted by how it was served; a late or unbudgeted refresh marks it for the background, and says when that mark failed. */
  async function one(
    ...args: TraceRest<Parameters<typeof readOne>>
  ): Promise<Outcome<ReadResult>> {
    const trace: ReadTrace = { through: false };
    const answer = await readOne(trace, ...args);
    countServed(ports, args[0], args[1], answer, trace);
    if (!answer.ok) return answer;
    const { cause } = answer.value;
    if (cause === undefined || !marks(cause)) return answer;
    const marked = await markLate(ports, args[0], args[2], cause);
    return marked ? answer : ok({ ...answer.value, marked: false });
  }

  async function readOne(
    trace: ReadTrace,
    context: UnitContext,
    caller: ReadCaller,
    target: ReadTarget,
    notOlderThan: number,
    activeNotOlderThan: number,
    refreshUntil: number,
    copyOnly: boolean,
    initial: Outcome<HeldTarget | undefined>,
  ): Promise<Outcome<ReadResult>> {
    const { partition } = target;
    const reload = (unit: UnitContext) =>
      load(unit, partition, [target.target]);
    const copied = (held: HeldTarget | undefined) => ({
      copy: wireCopy(visible(target, held)),
    });
    const currentCopy = async (
      unit: UnitContext,
      status: ReadStatus = {},
    ): Promise<Outcome<ReadResult>> => {
      const current = await reload(unit);
      return current.ok
        ? ok({ ...copied(current.value[0]), ...status })
        : current;
    };
    const fresh = (held: HeldTarget | undefined) =>
      held?.confirmedAt != null &&
      held.confirmedAt >=
        bound(target, held, notOlderThan, activeNotOlderThan) &&
      repoCurrent(target, held);
    const observeFailure = (code: string) => {
      ports.observability.event(context, {
        name: "hub.world.target-unreadable",
        at: ports.clock.now(),
        code,
        fields: { target: target.target, partition },
      });
    };
    if (!initial.ok) {
      observeFailure(initial.failure.code);
      return initial;
    }
    const held = initial.value;
    const early = withoutRefresh(target, held, copyOnly, copied, fresh);
    if (early !== null) return ok(early);
    // A background read is already scheduled for it (a pending mark, a claim
    // or a deferral), and that read is the one that refreshes it: another
    // inline refresh would spend the forge's calls only to abort before it
    // could persist them. A mark that failed to schedule still starts one.
    const pending = visible(target, held);
    if (pending?.readDueAt !== undefined)
      return ok({
        copy: wireCopy(pending),
        ...refreshFailed({ code: "unreachable" }),
        cause: "refresh-pending",
      });

    let lastHeld = held;
    const stale = (cause?: StaleCause) =>
      ok({
        ...copied(lastHeld),
        ...refreshFailed({ code: "unreachable" }),
        ...(cause === undefined ? {} : { cause }),
      });
    const refreshUnavailable = (code: string) => {
      if (code !== "busy") observeFailure(code);
      return stale();
    };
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
      return stale("refresh-in-flight");
    if (ports.clock.now() >= refreshUntil) return stale("refresh-late");

    const refresh = async (unit: UnitContext): Promise<Outcome<ReadResult>> => {
      const current = await reload(unit);
      if (!current.ok) return current;
      const latest = current.value[0];
      lastHeld = latest;
      if (pullReadHold(latest) !== null || fresh(latest))
        return ok<ReadResult>(copied(latest));

      const at = ports.clock.now();
      const count = await ports.storage.run(
        unit,
        hostPartition(caller.host),
        takeWorldRate,
        {
          ...allowance(caller),
          windowAt: Math.floor(at / MINUTE_MS) * MINUTE_MS,
        },
      );
      if (!count.ok) return count;
      if (!count.value.taken)
        return ok<ReadResult>({
          ...copied(latest),
          ...refreshFailed({ code: "rate-limited" }),
          cause: "read-through-budget",
        });
      // The read went through only when the upstream answered: a failed
      // refresh that returns a retained copy must not count as through.
      if (target.inventory && target.queue !== undefined) {
        const inventory = await readQueue(ports, reader, unit, target.queue);
        if (!inventory.ok) return inventory;
        trace.through = true;
        return currentCopy(unit, inventory.value);
      }
      const answer = await reader.read(unit, {
        partition,
        target: target.target,
        kind: target.kind,
        // An active target is refreshed at the active bound, so it must also
        // retrieve the active-only facts that bound promises to refresh. A
        // pull request with no confirmed copy yet may be active — one a
        // repository inventory discovered holds no read that says otherwise —
        // so it gets them too.
        active:
          latest !== undefined && latest.confirmedAt != null
            ? (latest.active ?? target.kind === "pull")
            : target.kind === "pull",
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
      return settledRefresh(target, await reload(unit), copied, trace);
    };

    const attempt = await withWorldReadLease(
      ports,
      context,
      partition,
      target.target,
      async (lease) => {
        const remaining =
          Math.min(refreshUntil, lease.deadlineAt) - ports.clock.now();
        if (remaining <= 0) return stale("refresh-late");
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
          ? stale("refresh-late")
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
    return attempt.value.taken
      ? ok(attempt.value.value)
      : stale("refresh-in-flight");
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
    const parsed: Array<ReadTarget | CopyRead> = [];
    for (const input of targets) {
      const target = parseTarget(input, auth);
      if ("status" in target) return ok(target);
      parsed.push(target);
    }
    const refreshUntil = Math.min(
      context.deadlineAt - REPLY_MARGIN_MS,
      ports.clock.now() + REFRESH_MS,
    );
    const readTargets = parsed.filter(
      (target): target is ReadTarget => "partition" in target,
    );
    const partitions = loadPartitions(context, readTargets);
    return readResponse(
      await Promise.all(
        parsed.map(async (target) => {
          if (!("partition" in target))
            return fromCopy(ports, queues, context, auth, target, notOlderThan);
          const loaded = await partitions.get(target.partition);
          return one(
            context,
            { host: auth.host, pass: auth.kind === "watch" },
            target,
            notOlderThan,
            activeNotOlderThan,
            refreshUntil,
            copyOnly,
            loaded === undefined || loaded.ok
              ? ok(loaded?.value.get(target.target))
              : loaded,
          );
        }),
      ),
    );
  };
}
