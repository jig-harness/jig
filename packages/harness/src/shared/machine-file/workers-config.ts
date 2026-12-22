/**
 * The machine file's `workers` section: host defaults (`max_concurrency`,
 * `default_timeout`, `ttl`) and named worker roles (`roles.<role>`), each
 * bound to one or more configured accounts in `accounts[]`.
 */
import { harnessNamed } from "../../../../../plugin/shared/agent-harness/index.ts";
import { isMapping } from "../../../../../plugin/shared/config-layers.ts";
import { ok } from "../../../../../plugin/shared/outcome.ts";
import { MODEL_TOKEN_PATTERN } from "../../../../../plugin/shared/machine-file/routing-tokens.ts";
import { duration, optionalDuration } from "../duration.ts";
import type { MachineAccount } from "./config.ts";
import {
  type Checked,
  count,
  distinct,
  each,
  invalid,
  list,
  only,
  path,
  text,
} from "./values.ts";
import { listedProviderModel } from "./provider-account.ts";

export interface WorkerRoleConfig {
  /** Candidate account names from `accounts[]`, in preference order. */
  accounts: string[];
  /** Absolute path to guidance that takes precedence over any model family. */
  profile?: string;
  /** Optional model override; validated against every candidate account's allowlist when set. */
  model?: string;
  /** Optional reasoning effort token (for example `low`, `medium`, `high`). */
  effort?: string;
  /** Optional per-role brief timeout in milliseconds; inherits `workers.defaultTimeoutMs` when absent. */
  timeoutMs?: number;
  /** Optional per-role concurrent worker cap; inherits `workers.maxConcurrency` when absent. */
  maxConcurrency?: number;
  /** Optional per-role soft turn budget; inherits `workers.defaultMaxTurns` when absent. */
  maxTurns?: number;
}

export interface WorkersSettings {
  /** Host-wide concurrent worker cap across all roles (`workers.max_concurrency`). */
  maxConcurrency: number;
  /** Default per-brief timeout in milliseconds (`workers.default_timeout`). */
  defaultTimeoutMs: number;
  /** Default soft turn budget per brief (`workers.default_max_turns`); unset means no turn budget. */
  defaultMaxTurns?: number;
  /** Auto-reap TTL for completed run directories in milliseconds (`workers.ttl`). */
  ttlMs: number;
  /** Configured worker roles (`workers.roles.<role>`). */
  roles: Record<string, WorkerRoleConfig>;
  /** Exact model identifiers mapped to their family’s profile path. */
  modelProfiles?: Record<string, string>;
}

const WORKERS_DEFAULTS = {
  maxConcurrency: 4,
  defaultTimeoutMs: 240_000,
  ttlMs: 24 * 3_600_000,
} as const;

const WORKERS_KEYS = [
  "max_concurrency",
  "default_timeout",
  "default_max_turns",
  "ttl",
  "roles",
  "model_families",
];

const WORKER_ROLE_KEYS = [
  "profile",
  "account",
  "accounts",
  "model",
  "effort",
  "timeout",
  "max_concurrency",
  "max_turns",
];

const ROLE_NAME = /^[a-z][a-z0-9_-]*$/;
const EFFORT_TOKEN = /^[a-z][a-z0-9_-]*$/i;

function optionalRoleDuration(
  value: unknown,
  where: string,
): Checked<number | undefined> {
  return value === undefined || value === null
    ? ok(undefined)
    : duration(value, where);
}

function optionalPositiveCount(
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

/** A role's prompt settings; `null` is unset, so `dispatch.local.yaml` can clear an inherited profile. */
function rolePrompt(
  value: Record<string, unknown>,
  where: string,
  candidates: readonly MachineAccount[],
): Checked<Pick<WorkerRoleConfig, "profile" | "model" | "effort">> {
  const profile =
    value.profile === undefined || value.profile === null
      ? ok(undefined)
      : path(value.profile, `${where}.profile`);
  if (!profile.ok) return profile;
  const model = roleModel(value.model, where, candidates);
  if (!model.ok) return model;
  const effort = roleEffort(value.effort, where);
  if (!effort.ok) return effort;
  return ok({
    ...(profile.value === undefined ? {} : { profile: profile.value }),
    ...(model.value === undefined ? {} : { model: model.value }),
    ...(effort.value === undefined ? {} : { effort: effort.value }),
  });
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
  const prompt = rolePrompt(value, where, candidates.value);
  if (!prompt.ok) return prompt;
  const timeoutMs = optionalRoleDuration(value.timeout, `${where}.timeout`);
  if (!timeoutMs.ok) return timeoutMs;
  const maxConcurrency = optionalPositiveCount(
    value.max_concurrency,
    `${where}.max_concurrency`,
  );
  if (!maxConcurrency.ok) return maxConcurrency;
  const maxTurns = optionalPositiveCount(value.max_turns, `${where}.max_turns`);
  if (!maxTurns.ok) return maxTurns;
  return ok({
    accounts: candidates.value.map((account) => account.name),
    ...prompt.value,
    ...(timeoutMs.value === undefined ? {} : { timeoutMs: timeoutMs.value }),
    ...(maxConcurrency.value === undefined
      ? {}
      : { maxConcurrency: maxConcurrency.value }),
    ...(maxTurns.value === undefined ? {} : { maxTurns: maxTurns.value }),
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

function parseModelFamily(
  entry: unknown,
  where: string,
): Checked<{ models: string[]; profile: string }> {
  if (!isMapping(entry)) return invalid(`${where} must be a mapping`);
  const known = only(entry, ["models", "profile"], where);
  if (!known.ok) return known;
  const profile = path(entry.profile, `${where}.profile`);
  if (!profile.ok) return profile;
  const models = list(entry.models, `${where}.models`);
  if (!models.ok) return models;
  if (!models.value.length)
    return invalid(`${where}.models must list at least one model`);
  const identifiers = each(models.value, (model) =>
    typeof model === "string" && MODEL_TOKEN_PATTERN.test(model)
      ? ok(model)
      : invalid(`${where}.models must list valid model identifiers`),
  );
  if (!identifiers.ok) return identifiers;
  return ok({ models: identifiers.value, profile: profile.value });
}

function parseModelFamilies(
  raw: unknown,
): Checked<Record<string, string> | undefined> {
  if (raw === undefined) return ok(undefined);
  if (!isMapping(raw))
    return invalid("workers.model_families must be a mapping");
  const profiles: Record<string, string> = Object.create(null);
  for (const [family, entry] of Object.entries(raw)) {
    const where = `workers.model_families.${family}`;
    if (!ROLE_NAME.test(family))
      return invalid(`${where}: invalid family name`);
    const parsed = parseModelFamily(entry, where);
    if (!parsed.ok) return parsed;
    for (const model of parsed.value.models) {
      if (Object.hasOwn(profiles, model))
        return invalid(`${where}.models: model listed twice: ${model}`);
      profiles[model] = parsed.value.profile;
    }
  }
  return ok(profiles);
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
  const defaultTimeoutMs = optionalDuration(
    value.default_timeout,
    "workers.default_timeout",
    WORKERS_DEFAULTS.defaultTimeoutMs,
  );
  if (!defaultTimeoutMs.ok) return defaultTimeoutMs;
  const defaultMaxTurns = optionalPositiveCount(
    value.default_max_turns,
    "workers.default_max_turns",
  );
  if (!defaultMaxTurns.ok) return defaultMaxTurns;
  const ttlMs = optionalDuration(
    value.ttl,
    "workers.ttl",
    WORKERS_DEFAULTS.ttlMs,
  );
  if (!ttlMs.ok) return ttlMs;
  const roles = parseRolesMap(value.roles, accounts);
  if (!roles.ok) return roles;
  const profiles = parseModelFamilies(value.model_families);
  if (!profiles.ok) return profiles;
  return ok({
    maxConcurrency: maxConcurrency.value,
    defaultTimeoutMs: defaultTimeoutMs.value,
    ttlMs: ttlMs.value,
    ...(defaultMaxTurns.value === undefined
      ? {}
      : { defaultMaxTurns: defaultMaxTurns.value }),
    roles: roles.value,
    ...(profiles.value === undefined ? {} : { modelProfiles: profiles.value }),
  });
}
