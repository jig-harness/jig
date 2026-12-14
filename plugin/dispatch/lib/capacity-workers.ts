/**
 * The capacity report's worker section (`WorkerSummary` in
 * `shared/capacity/snapshot.ts`): what `jig worker` briefs spent and how
 * they ended, from the worker telemetry file (`telemetry.jsonl` in the
 * workers' state directory), grouped by role and by account, provider and
 * model.
 *
 * The section stands beside the stages and accounts and is never added to
 * them. A brief is counted from its telemetry record alone, never from the
 * `pass_usage` row the worker may also write, so no brief is counted twice
 * within the section; and a brief whose session also lands in an account's
 * session files stays out of the section's sums with the stages.
 *
 * Unknown is never zero: a token count no brief of a group reported is
 * `null`, a cost no brief was priced at is `null`, and a file that is there
 * and does not read makes the section `unreadable`. An absent file, or one
 * with nothing in the window, leaves the section out, so the report reads
 * as it did before workers existed. A line whose time does not read may be
 * in the window, so it is counted as left out whatever the window.
 */
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { modelLabel } from "../../shared/agent-harness/token-anatomy.ts";
import { modelTier } from "../../shared/capacity/model-tier.ts";
import {
  NAME_SHAPE,
  WORKER_STATUSES,
  WORKER_USAGE_READS,
  type WorkerModelSpend,
  type WorkerRoleSpend,
  type WorkerSpend,
  type WorkerOutcome,
  type WorkerSummary,
  type WorkerTokenTotals,
  type WorkerUsageRead,
} from "../../shared/capacity/snapshot.ts";
import { isMapping } from "../../shared/config-layers.ts";
import { attempt } from "../../shared/outcome.ts";
import { parseMs } from "../../shared/time.ts";
import type { CapacityWindow } from "./capacity-core.ts";
import { forEachLine } from "./capacity-sessions.ts";

/** The workers' state directory beside a dispatcher state directory (`workerStateRoot` in `worker/types.ts`). */
export function workersDirectory(root: string): string {
  return join(dirname(root), "workers");
}

/** The worker telemetry file in the workers' state directory (`workerStateRoot` in `worker/types.ts`). */
export function workerTelemetryPath(dir: string): string {
  return join(dir, "telemetry.jsonl");
}

/** One brief as its telemetry record reads. */
export interface WorkerBrief {
  role: string;
  status: WorkerOutcome;
  usage: WorkerUsageRead;
  account: string | null;
  provider: string | null;
  model: string;
  tokens: WorkerTokenTotals;
  costMicros: number | null;
  wallMs: number;
}

/** What the telemetry file held in the window. */
export type WorkerRead =
  | { file: "absent" }
  | { file: "unreadable"; cause: string }
  | { file: "read"; briefs: WorkerBrief[]; leftOut: number };

const TOKEN_FIELDS = [
  ["input", "input_tokens"],
  ["cacheWrite", "cache_write_tokens"],
  ["cacheRead", "cache_read_tokens"],
  ["output", "output_tokens"],
] as const;

/**
 * A count: a finite number at least 0, or `null` when absent; `undefined`
 * when it does not read. Tokens are whole (`integer`), while a duration or a
 * cost may be fractional.
 */
function countOrNull(
  value: unknown,
  integer = false,
): number | null | undefined {
  if (value === null) return null;
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    (!integer || Number.isInteger(value))
    ? value
    : undefined;
}

/** A name the report may carry, under the account's report name where it has one; `null` for none or one of another shape. */
function nameOrNull(
  value: unknown,
  names: ReadonlyMap<string, string> = new Map(),
): string | null {
  if (typeof value !== "string") return null;
  const name = names.get(value) ?? value;
  return NAME_SHAPE.test(name) ? name : null;
}

function tokensOf(record: Record<string, unknown>): WorkerTokenTotals | null {
  const tokens: Partial<WorkerTokenTotals> = {};
  for (const [field, key] of TOKEN_FIELDS) {
    const value = countOrNull(record[key], true);
    if (value === undefined) return null;
    tokens[field] = value;
  }
  return tokens as WorkerTokenTotals;
}

/** The brief a parsed line records, or why it is not a worker record. */
function briefOf(
  record: Record<string, unknown>,
  names: ReadonlyMap<string, string>,
): WorkerBrief | string {
  const { role, status, usage } = record;
  if (typeof role !== "string" || !NAME_SHAPE.test(role))
    return "names no role";
  if (!WORKER_STATUSES.includes(status as WorkerOutcome))
    return "has no worker status";
  if (!WORKER_USAGE_READS.includes(usage as WorkerUsageRead))
    return "does not say how its usage was read";
  const tokens = tokensOf(record);
  const cost = countOrNull(record.cost_micros);
  const wall = countOrNull(record.wall_ms);
  if (tokens === null || cost === undefined || wall === undefined)
    return "holds a count that is not a count";
  if (wall === null) return "has no wall time";
  return {
    role,
    status: status as WorkerOutcome,
    usage: usage as WorkerUsageRead,
    account: nameOrNull(record.account, names),
    provider: nameOrNull(record.provider),
    model: modelLabel(record.model),
    tokens,
    costMicros: cost,
    wallMs: wall,
  };
}

/**
 * The briefs the telemetry file at `path` recorded in the window, and the
 * lines in it that are not a worker record. A line whose time is outside
 * the window is passed over, whatever its shape; one with no time that
 * reads is left out, since it may be in the window.
 */
export function readWorkerTelemetry(
  path: string,
  window: CapacityWindow,
  names: ReadonlyMap<string, string>,
  onLeftOut: (cause: string) => void = () => undefined,
): WorkerRead {
  const found = attempt("unreadable", "it could not be looked up", () =>
    statSync(path, { throwIfNoEntry: false }),
  );
  if (!found.ok) return { file: "unreadable", cause: found.failure.reason };
  if (found.value === undefined) return { file: "absent" };
  const briefs: WorkerBrief[] = [];
  let leftOut = 0;
  const leave = (cause: string) => {
    leftOut++;
    onLeftOut(cause);
  };
  const read = forEachLine(path, (line) => {
    if (line.trim() === "") return;
    const parsed = attempt("unreadable", "a line is not JSON", () =>
      JSON.parse(line),
    );
    if (!parsed.ok) return leave(parsed.failure.reason);
    if (!isMapping(parsed.value)) return leave("a line is not a JSON object");
    const record = parsed.value;
    const atMs = typeof record.ts === "string" ? parseMs(record.ts) : NaN;
    if (!Number.isFinite(atMs)) return leave("a line has no time that reads");
    if (atMs < window.sinceMs || atMs >= window.untilMs) return;
    const brief = briefOf(record, names);
    if (typeof brief === "string") return leave(`a line ${brief}`);
    briefs.push(brief);
  });
  if (!read.ok) return { file: "unreadable", cause: read.failure.reason };
  return { file: "read", briefs, leftOut };
}

function emptySpend(): WorkerSpend {
  return {
    briefs: 0,
    outcomes: { ok: 0, blocked: 0, failed: 0, timeout: 0, refused: 0 },
    usage: { complete: 0, partial: 0, unavailable: 0 },
    tokens: { input: null, cacheWrite: null, cacheRead: null, output: null },
    costMicros: null,
    pricedBriefs: 0,
    wallMs: 0,
  };
}

function plus(sum: number | null, add: number | null): number | null {
  if (add === null) return sum;
  return (sum ?? 0) + add;
}

function addBrief(into: WorkerSpend, brief: WorkerBrief): void {
  into.briefs++;
  into.outcomes[brief.status]++;
  into.usage[brief.usage]++;
  for (const [field] of TOKEN_FIELDS)
    into.tokens[field] = plus(into.tokens[field], brief.tokens[field]);
  into.costMicros = plus(into.costMicros, brief.costMicros);
  if (brief.costMicros !== null) into.pricedBriefs++;
  into.wallMs += brief.wallMs;
}

/** Most briefs first, then by key, so a report reads the same each run. */
function ordered<T extends WorkerSpend>(groups: Map<string, T>): T[] {
  return [...groups.entries()]
    .sort(([a, x], [b, y]) => y.briefs - x.briefs || (a < b ? -1 : 1))
    .map(([, group]) => group);
}

/** The report's worker section from what the file held; `undefined` when it holds nothing to report. */
export function summarizeWorkers(read: WorkerRead): WorkerSummary | undefined {
  if (read.file === "absent") return undefined;
  if (read.file === "unreadable") return { telemetry: "unreadable" };
  if (read.briefs.length === 0 && read.leftOut === 0) return undefined;
  const total = emptySpend();
  const roles = new Map<string, WorkerRoleSpend>();
  const models = new Map<string, WorkerModelSpend>();
  for (const brief of read.briefs) {
    addBrief(total, brief);
    const role = roles.get(brief.role) ?? {
      role: brief.role,
      ...emptySpend(),
    };
    roles.set(brief.role, role);
    addBrief(role, brief);
    const key = JSON.stringify([brief.account, brief.provider, brief.model]);
    const model = models.get(key) ?? {
      account: brief.account,
      provider: brief.provider,
      model: brief.model,
      tier: modelTier(brief.model),
      ...emptySpend(),
    };
    models.set(key, model);
    addBrief(model, brief);
  }
  return {
    telemetry: "read",
    total,
    roles: ordered(roles),
    models: ordered(models),
    recordsLeftOut: read.leftOut,
  };
}
