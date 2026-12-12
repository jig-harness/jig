/**
 * The machine file's `workers` section: host defaults (`max_concurrency`,
 * `default_timeout`, `ttl`) and named worker roles (`roles.<role>`), each
 * bound to one or more configured accounts in `accounts[]`.
 */
import { harnessNamed } from "../../shared/agent-harness/index.ts";
import { isMapping } from "../../shared/config-layers.ts";
import { ok } from "../../shared/outcome.ts";
import { MODEL_TOKEN_PATTERN } from "../../skills/do-item/scripts/lib/routing-fields.ts";
import { duration } from "./duration.ts";
import type { MachineAccount } from "./machine-config.ts";
import {
  type Checked,
  count,
  distinct,
  each,
  invalid,
  list,
  only,
  text,
} from "./machine-values.ts";
import { listedProviderModel } from "./provider-account.ts";

export interface WorkerRoleConfig {
  /** Candidate account names from `accounts[]`, in preference order. */
  accounts: string[];
  /** Optional model override; validated against every candidate account's allowlist when set. */
  model?: string;
  /** Optional reasoning effort token (for example `low`, `medium`, `high`). */
  effort?: string;
  /** Optional per-role brief timeout in milliseconds; inherits `workers.defaultTimeoutMs` when absent. */
  timeoutMs?: number;
  /** Optional per-role concurrent worker cap; inherits `workers.maxConcurrency` when absent. */
  maxConcurrency?: number;
}

export interface WorkersSettings {
  /** Host-wide concurrent worker cap across all roles (`workers.max_concurrency`). */
  maxConcurrency: number;
  /** Default per-brief timeout in milliseconds (`workers.default_timeout`). */
  defaultTimeoutMs: number;
  /** Auto-reap TTL for completed run directories in milliseconds (`workers.ttl`). */
  ttlMs: number;
  /** Configured worker roles (`workers.roles.<role>`). */
  roles: Record<string, WorkerRoleConfig>;
}

export const WORKERS_DEFAULTS = {
  maxConcurrency: 4,
  defaultTimeoutMs: 240_000,
  ttlMs: 24 * 3_600_000,
} as const;

const WORKERS_KEYS = ["max_concurrency", "default_timeout", "ttl", "roles"];

export const WORKER_ROLE_KEYS = [
  "account",
  "accounts",
  "model",
  "effort",
  "timeout",
  "max_concurrency",
];

const ROLE_NAME = /^[a-z][a-z0-9_-]*$/;
const EFFORT_TOKEN = /^[a-z][a-z0-9_-]*$/i;

function optionalDurationMs(
  value: unknown,
  where: string,
  fallback: number,
): Checked<number> {
  return value === undefined || value === null
    ? ok(fallback)
    : duration(value, where);
}

function optionalRoleDuration(
  value: unknown,
  where: string,
): Checked<number | undefined> {
  return value === undefined || value === null
    ? ok(undefined)
    : duration(value, where);
}

function optionalRoleCap(
  value: unknown,
  where: string,
): Checked<number | undefined> {
  return value === undefined || value === null
    ? ok(undefined)
    : count(value, where, 1);
}

function parseAccountNames(
  entry: Record<string, unknown>,
  where: string,
): Checked<string[]> {
  const hasOne = entry.account !== undefined && entry.account !== null;
  const hasMany = entry.accounts !== undefined && entry.accounts !== null;
  if (hasOne && hasMany)
    return invalid(`${where} cannot set both account and accounts`);
  if (!hasOne && !hasMany)
    return invalid(`${where} must set account or accounts`);
  if (hasOne) {
    const one = text(entry.account, `${where}.account`);
    return one.ok ? ok([one.value]) : one;
  }
  const raw = list(entry.accounts, `${where}.accounts`);
  if (!raw.ok) return raw;
  if (raw.value.length === 0)
    return invalid(`${where}.accounts must list at least one account`);
  const parsed = each(raw.value, (item, i) =>
    text(item, `${where}.accounts[${i}]`),
  );
  return parsed.ok
    ? distinct(parsed.value, (name) => name, `${where}.accounts`)
    : parsed;
}

function roleAccounts(
  entry: Record<string, unknown>,
  where: string,
  byName: ReadonlyMap<string, MachineAccount>,
): Checked<MachineAccount[]> {
  const names = parseAccountNames(entry, where);
  if (!names.ok) return names;
  const resolved: MachineAccount[] = [];
  for (const name of names.value) {
    const account = byName.get(name);
    if (account === undefined)
      return invalid(`${where}: account ${name} is not listed in accounts`);
    resolved.push(account);
  }
  return ok(resolved);
}

function validateModelForAccount(
  value: string,
  field: string,
  account: MachineAccount,
): Checked<true> {
  const provider = account.provider;
  if (provider === undefined) return ok(true);
  const parseProviderModel = harnessNamed(account.vendor)?.parseProviderModel;
  if (parseProviderModel !== undefined) {
    const named = parseProviderModel(value);
    if (named === null)
      return invalid(
        `${field} must be <provider>/<model> with an optional #<variant> for account ${account.name}`,
      );
    if (named.provider !== provider.provider)
      return invalid(
        `${field}'s provider prefix must match account ${account.name}'s provider ${provider.provider}`,
      );
  }
  if (
    provider.models !== null &&
    listedProviderModel(provider, value) === undefined
  )
    return invalid(
      `${field} must name a model in account ${account.name}'s models list`,
    );
  return ok(true);
}

function roleModel(
  value: unknown,
  where: string,
  candidates: readonly MachineAccount[],
): Checked<string | undefined> {
  if (value === undefined || value === null) return ok(undefined);
  const field = `${where}.model`;
  if (
    typeof value !== "string" ||
    value.trim() !== value ||
    !MODEL_TOKEN_PATTERN.test(value)
  )
    return invalid(`${field} must be a non-empty model identifier`);
  for (const account of candidates) {
    const checked = validateModelForAccount(value, field, account);
    if (!checked.ok) return checked;
  }
  return ok(value);
}

function roleEffort(
  value: unknown,
  where: string,
): Checked<string | undefined> {
  if (value === undefined || value === null) return ok(undefined);
  const field = `${where}.effort`;
  if (
    typeof value !== "string" ||
    value.trim() !== value ||
    !EFFORT_TOKEN.test(value)
  )
    return invalid(`${field} must be a non-empty effort token`);
  return ok(value);
}

function parseRole(
  role: string,
  value: unknown,
  byName: ReadonlyMap<string, MachineAccount>,
): Checked<WorkerRoleConfig> {
  const where = `workers.roles.${role}`;
  if (!ROLE_NAME.test(role))
    return invalid(
      `${where}: role name must start with a lowercase letter and use only lowercase letters, digits, hyphens or underscores`,
    );
  if (!isMapping(value)) return invalid(`${where} must be a mapping`);
  const known = only(value, WORKER_ROLE_KEYS, where);
  if (!known.ok) return known;
  const candidates = roleAccounts(value, where, byName);
  if (!candidates.ok) return candidates;
  const model = roleModel(value.model, where, candidates.value);
  if (!model.ok) return model;
  const effort = roleEffort(value.effort, where);
  if (!effort.ok) return effort;
  const timeoutMs = optionalRoleDuration(value.timeout, `${where}.timeout`);
  if (!timeoutMs.ok) return timeoutMs;
  const maxConcurrency = optionalRoleCap(
    value.max_concurrency,
    `${where}.max_concurrency`,
  );
  if (!maxConcurrency.ok) return maxConcurrency;
  return ok({
    accounts: candidates.value.map((account) => account.name),
    ...(model.value === undefined ? {} : { model: model.value }),
    ...(effort.value === undefined ? {} : { effort: effort.value }),
    ...(timeoutMs.value === undefined ? {} : { timeoutMs: timeoutMs.value }),
    ...(maxConcurrency.value === undefined
      ? {}
      : { maxConcurrency: maxConcurrency.value }),
  });
}

function parseRolesMap(
  rawRoles: unknown,
  accounts: readonly MachineAccount[],
): Checked<Record<string, WorkerRoleConfig>> {
  const roles: Record<string, WorkerRoleConfig> = Object.create(null) as Record<
    string,
    WorkerRoleConfig
  >;
  if (rawRoles === undefined || rawRoles === null) return ok(roles);
  if (!isMapping(rawRoles)) return invalid("workers.roles must be a mapping");
  const byName = new Map(accounts.map((account) => [account.name, account]));
  for (const [role, entry] of Object.entries(rawRoles)) {
    const parsed = parseRole(role, entry, byName);
    if (!parsed.ok) return parsed;
    roles[role] = parsed.value;
  }
  return ok(roles);
}

/** Parse and validate the machine file's optional `workers:` section against `accounts`. */
export function workersSettings(
  value: unknown,
  accounts: readonly MachineAccount[],
): Checked<WorkersSettings | undefined> {
  if (value === undefined || value === null) return ok(undefined);
  if (!isMapping(value)) return invalid("workers must be a mapping");
  const known = only(value, WORKERS_KEYS, "workers");
  if (!known.ok) return known;
  const maxConcurrency = count(
    value.max_concurrency,
    "workers.max_concurrency",
    WORKERS_DEFAULTS.maxConcurrency,
  );
  if (!maxConcurrency.ok) return maxConcurrency;
  const defaultTimeoutMs = optionalDurationMs(
    value.default_timeout,
    "workers.default_timeout",
    WORKERS_DEFAULTS.defaultTimeoutMs,
  );
  if (!defaultTimeoutMs.ok) return defaultTimeoutMs;
  const ttlMs = optionalDurationMs(
    value.ttl,
    "workers.ttl",
    WORKERS_DEFAULTS.ttlMs,
  );
  if (!ttlMs.ok) return ttlMs;
  const roles = parseRolesMap(value.roles, accounts);
  if (!roles.ok) return roles;
  return ok({
    maxConcurrency: maxConcurrency.value,
    defaultTimeoutMs: defaultTimeoutMs.value,
    ttlMs: ttlMs.value,
    roles: roles.value,
  });
}
