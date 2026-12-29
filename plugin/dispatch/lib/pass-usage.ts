/**
 * What each dispatched pass used, one row per launch, written by its wrapper
 * as the launch ends (`provider-pass-end.ts`), on a subscription account and
 * on a provider account alike: the tokens its harness's `usage` operation
 * read from the launch's transcripts, by kind, beside the stage, the account,
 * the harness and the model that ran, how long it took and how it ended.
 *
 * - **Uniform.** A subscription pass is not billed per token: its row says
 *   `billing: subscription` and carries no cost, so a report can price its
 *   tokens from a rate card. A provider pass's row carries its billing and
 *   the cost its settlement found (`provider-cost.ts`).
 * - **Never a false zero.** A pass whose usage could not be read has
 *   `usage: unavailable` and no token counts; one whose harness reports only
 *   its input and output, or whose usage covers only the steps that
 *   finished, has `usage: partial`. A pass with no subagent transcripts has
 *   no subagent count.
 * - **Counters only.** The row keeps numbers and identifiers (the stage,
 *   the account's name, the harness, the model, a subagent's role), never
 *   transcript text.
 * - **Once per launch.** The launch id is the key, and a second settlement
 *   of the same launch writes nothing (`recordPassUsage` says so).
 *
 * Its rows go with their launch's row when the tick prunes it
 * (`pruneLaunches`). Best effort: a row that cannot be written never keeps
 * the launch's exit from being recorded.
 */
import { normalizeRoleKey } from "../../shared/agent-harness/role-key.ts";
import { claudeCode } from "../../shared/agent-harness/claude-code.ts";
import type { PickupDelegation } from "../../shared/closing-report.ts";
import { swallow } from "../../shared/errors.ts";
import type { PassUsage } from "../../shared/outbound/provider-cost.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import { stateRoot } from "../receipts.ts";
import type { LaunchRecord } from "./launches.ts";
import type { SubagentUsage } from "./provider-usage.ts";
import { releaseOf } from "./release.ts";
import type { Ran } from "./run-stage.ts";
import { PASS_USAGE_COLUMNS } from "./pass-usage-schema.ts";
import { stateDb } from "./state.ts";

/** How much of a pass's usage its row holds. */
export type UsageRead = "complete" | "partial" | "unavailable";

/** Whether a pickup delegated its implementation, implemented in its own session, or could not be established. */
export type PassDelegation = "delegated" | "in-session" | "unknown";

/** How a pass ended, as a class a report groups by. */
export type PassOutcome =
  | "succeeded"
  | "failed"
  | "signalled"
  | "timed-out"
  | "interrupted";

/** One pass's row. */
export interface PassUsageRow {
  launch: string;
  repo: string;
  /** The launch's action: `pickup`, `rearm`, `takeover`, `followup`, `steward`. */
  stage: string;
  /** The machine file's name for the account. */
  account: string;
  accountKind: "subscription" | "provider";
  harness: string;
  /** The model the pass's own session ran on, read from its transcript; `null` when unavailable or unnamed, never filled in from the assigned route. */
  model: string | null;
  usage: UsageRead;
  /** The uncached input, or, with `usage: partial` and no cache counts, the whole input. */
  inputTokens: number | null;
  cacheWriteTokens: number | null;
  cacheReadTokens: number | null;
  outputTokens: number | null;
  /** The subagents' share of the four counts above, already counted in them; `null` where no subagent transcript was read. */
  subagentTokens: number | null;
  subagentRoles: Record<string, number> | null;
  billing: "subscription" | "pay-per-token" | "flat-rate";
  /** Micro-dollars; `null` for a subscription pass and a provider pass whose cost is unknown. */
  costMicros: number | null;
  durationMs: number;
  outcome: PassOutcome;
  exitCode: number | null;
  recordedAt: string;
  /** The plugin release the launch ran under (`release.ts`); `null` when unknown or on pre-migration rows. */
  release: string | null;
  /** Optional skill variant identifier for comparing variants under one release; `null` when unset. */
  skillVariant: string | null;
  /** The assigned route's implementer agent (normalized role key), complexity tier, model and effort; `null` when no route was derived. */
  routeAgent: string | null;
  routeTier: string | null;
  routeModel: string | null;
  routeEffort: string | null;
  /** For a pickup: whether it delegated implementation (`delegated`), implemented in its own session (`in-session`), or could not be established (`unknown`); `null` for non-pickups and pre-migration rows. */
  delegation: PassDelegation | null;
  /** Normalized subagent role when `delegation` is `delegated`; `null` otherwise. */
  delegatedRole: string | null;
}

/**
 * How a pass ended. The wrapper stops a pass at its deadline the way it
 * stops one for a forwarded signal, so a pass stopped at its deadline is
 * marked interrupted too: the deadline decides, so a report can tell a pass
 * that ran out its `pass_timeout` from one the host stopped.
 */
export function passOutcome(
  ran: Pick<Ran, "code"> &
    Partial<Pick<Ran, "signal" | "timedOut" | "interrupted">>,
): PassOutcome {
  if (ran.timedOut === true) return "timed-out";
  if (ran.interrupted === true) return "interrupted";
  if (ran.code === 0) return "succeeded";
  return ran.code === null && ran.signal != null ? "signalled" : "failed";
}

/** How long a pass ran: from its start to its exit where the wrapper saw both, else from its record's creation to `nowMs`. */
function durationOf(
  record: Pick<LaunchRecord, "createdAt">,
  ran: Partial<Pick<Ran, "started" | "exited">>,
  nowMs: number,
): number {
  const from = ran.started ?? parseMs(record.createdAt);
  const to = ran.exited ?? nowMs;
  return Number.isFinite(from) && Number.isFinite(to)
    ? Math.max(0, Math.round(to - from))
    : 0;
}

/** The token columns of a usage: `null` each where it was not read. */
function tokenColumns(usage: PassUsage | null, partial: boolean) {
  if (usage === null)
    return {
      usage: "unavailable" as const,
      inputTokens: null,
      cacheWriteTokens: null,
      cacheReadTokens: null,
      outputTokens: null,
    };
  const t = usage.tokens;
  if (t === undefined)
    return {
      usage: "partial" as const,
      inputTokens: usage.inputTokens,
      cacheWriteTokens: null,
      cacheReadTokens: null,
      outputTokens: usage.outputTokens,
    };
  return {
    usage: partial ? ("partial" as const) : ("complete" as const),
    inputTokens: t.input,
    cacheWriteTokens: t.cacheWrite,
    cacheReadTokens: t.cacheRead,
    outputTokens: t.output,
  };
}

function nonEmpty(value: string | null | undefined): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** Delegation columns for one pass: `null` for non-pickups, `unknown` for a pickup that did not report one. */
function delegationColumns(
  action: string,
  delegation: PickupDelegation | null | undefined,
): { delegation: PassDelegation | null; delegatedRole: string | null } {
  if (action !== "pickup") return { delegation: null, delegatedRole: null };
  if (delegation?.mode === "in-session")
    return { delegation: "in-session", delegatedRole: null };
  if (delegation?.mode === "delegated") {
    const role = normalizeRoleKey(delegation.role);
    if (role !== null) return { delegation: "delegated", delegatedRole: role };
  }
  return { delegation: "unknown", delegatedRole: null };
}

/** What a pass's row is built from. */
export interface PassUsageInput {
  record: Pick<
    LaunchRecord,
    "id" | "repo" | "action" | "account" | "vendor" | "model" | "createdAt"
  > &
    Partial<
      Pick<
        LaunchRecord,
        "release" | "effort" | "tier" | "routeAgent" | "skillVariant"
      >
    > & { provider?: unknown };
  ran: Pick<Ran, "code"> &
    Partial<
      Pick<
        Ran,
        "signal" | "timedOut" | "interrupted" | "started" | "exited" | "model"
      >
    >;
  usage: PassUsage | null;
  /** The model the pass's own session transcript named (excluding subagents); falls back to `usage?.model`, never to the assigned route. */
  sessionModel?: string | null;
  subagents: SubagentUsage | null;
  /** Skill variant override; defaults to `record.skillVariant`. */
  skillVariant?: string | null;
  /** For a pickup: the delegation reported in its agent-authored closing report; `null` or omitted records `unknown`. */
  delegation?: PickupDelegation | null;
  billing: PassUsageRow["billing"];
  costMicros: number | null;
  /** The usage covers only part of the pass (steps that did not finish). */
  partial?: boolean;
  nowMs: number;
}

/** A pass's row, from what its end read. */
export function passUsageRow(input: PassUsageInput): PassUsageRow {
  const { record, ran, usage, subagents } = input;
  const ranModel =
    input.sessionModel !== undefined
      ? nonEmpty(input.sessionModel)
      : nonEmpty(usage?.model);
  return {
    launch: record.id,
    repo: record.repo.toLowerCase(),
    stage: record.action,
    account: record.account,
    accountKind: record.provider === undefined ? "subscription" : "provider",
    harness: record.vendor,
    model: ranModel,
    ...tokenColumns(usage, input.partial === true),
    subagentTokens: usage === null ? null : (subagents?.tokens ?? null),
    subagentRoles: usage === null ? null : (subagents?.byRole ?? null),
    billing: input.billing,
    costMicros: input.billing === "subscription" ? null : input.costMicros,
    durationMs: durationOf(record, ran, input.nowMs),
    outcome: passOutcome(ran),
    exitCode: ran.code,
    recordedAt: isoFromMs(input.nowMs),
    release: nonEmpty(record.release) ?? releaseOf() ?? null,
    skillVariant:
      input.skillVariant !== undefined
        ? nonEmpty(input.skillVariant)
        : nonEmpty(record.skillVariant),
    // Stage settings are not a route. Keep every route column empty unless
    // routing actually chose an implementer for this launch.
    ...(normalizeRoleKey(record.routeAgent) === null
      ? {
          routeAgent: null,
          routeTier: null,
          routeModel: null,
          routeEffort: null,
        }
      : {
          routeAgent: normalizeRoleKey(record.routeAgent),
          routeTier: nonEmpty(record.tier),
          routeModel: nonEmpty(record.model),
          routeEffort: nonEmpty(record.effort),
        }),
    ...delegationColumns(record.action, input.delegation),
  };
}

/** Whether a pass's row was written now, was already there, or could not be written. */
export type PassUsageWrite = "recorded" | "already" | "unwritten";

/** Write a pass's row once; a second write for the same launch writes nothing. */
export function recordPassUsage(
  row: PassUsageRow,
  root = stateRoot(),
): PassUsageWrite {
  try {
    const result = stateDb(root)
      .query(
        `INSERT INTO pass_usage (${PASS_USAGE_COLUMNS.join(", ")})
         VALUES (${PASS_USAGE_COLUMNS.map(() => "?").join(", ")})
         ON CONFLICT (launch) DO NOTHING`,
      )
      .run(
        row.launch,
        row.repo,
        row.stage,
        row.account,
        row.accountKind,
        row.harness,
        row.model,
        row.usage,
        row.inputTokens,
        row.cacheWriteTokens,
        row.cacheReadTokens,
        row.outputTokens,
        row.subagentTokens,
        row.subagentRoles === null ? null : JSON.stringify(row.subagentRoles),
        row.billing,
        row.costMicros,
        row.durationMs,
        row.outcome,
        row.exitCode,
        row.recordedAt,
        row.release,
        row.skillVariant,
        row.routeAgent,
        row.routeTier,
        row.routeModel,
        row.routeEffort,
        row.delegation,
        row.delegatedRole,
      );
    return result.changes > 0 ? "recorded" : "already";
  } catch (error) {
    swallow(error, "a pass's usage was not recorded");
    return "unwritten";
  }
}

/** A row's subagent roles as written: each role's token count; `null` for any other value. */
function rolesOf(value: unknown): Record<string, number> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  const roles: Record<string, number> = Object.create(null) as Record<
    string,
    number
  >;
  for (const [role, tokens] of Object.entries(value)) {
    if (typeof tokens !== "number") return null;
    roles[role] = tokens;
  }
  return roles;
}

/** The row recorded for a launch; `null` when none is. */
export function passUsageOf(
  launch: string,
  root = stateRoot(),
): PassUsageRow | null {
  const row = stateDb(root)
    .query(
      `SELECT ${PASS_USAGE_COLUMNS.join(", ")} FROM pass_usage WHERE launch = ?`,
    )
    .get(launch) as Record<(typeof PASS_USAGE_COLUMNS)[number], never> | null;
  if (row === null) return null;
  const roles = row.subagent_roles as string | null;
  return {
    launch: row.launch,
    repo: row.repo,
    stage: row.stage,
    account: row.account,
    accountKind: row.account_kind,
    // Older worker rows used the executable name rather than the canonical
    // vendor name. Normalize on read so historical capacity queries do not
    // split Claude usage into separate buckets.
    harness:
      row.harness === claudeCode.name
        ? claudeCode.name.replace("-code", "")
        : row.harness,
    model: row.model,
    usage: row.usage,
    inputTokens: row.input_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    cacheReadTokens: row.cache_read_tokens,
    outputTokens: row.output_tokens,
    subagentTokens: row.subagent_tokens,
    subagentRoles: roles === null ? null : rolesOf(JSON.parse(roles)),
    billing: row.billing,
    costMicros: row.cost_micros,
    durationMs: row.duration_ms,
    outcome: row.outcome,
    exitCode: row.exit_code,
    recordedAt: row.recorded_at,
    release: row.release,
    skillVariant: row.skill_variant,
    routeAgent: row.route_agent,
    routeTier: row.route_tier,
    routeModel: row.route_model,
    routeEffort: row.route_effort,
    delegation: row.delegation,
    delegatedRole: row.delegated_role,
  };
}
