/** Jira Cloud's hourly points quota. Burst limits use a separate request window. */
import {
  type BudgetGovernor,
  type BudgetRecord,
  type BudgetWindow,
  credentialKey,
  sqliteBudgetStore,
  TrackerRateLimited,
} from "../../../../../../shared/outbound/budget.ts";
import { admitProbeRequest } from "../../../../../../shared/outbound/probe-share.ts";
import { currentMs } from "../../../../../../shared/time.ts";
import { isRecord } from "../../../../../../shared/guards.ts";

const HOUR_SECONDS = 3600;
const HOUR_MS = HOUR_SECONDS * 1000;
const GLOBAL = "global-app-quota";
const TENANT = "tenant-app-quota";
const POINT_POLICIES = [GLOBAL, TENANT] as const;
const budget = sqliteBudgetStore();

export function jiraBudgetKey(base: string, header: string): string {
  return credentialKey("jira", `${base} ${header}`);
}

/** The identity a Jira Authorization header names for the global app pool, or `null` when it names none. */
function headerAppIdentity(header: string): string | null {
  const basic = /^Basic\s+(\S+)$/i.exec(header);
  if (basic !== null) {
    const decoded = Buffer.from(basic[1] ?? "", "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    return colon > 0 ? `basic:${decoded.slice(0, colon).toLowerCase()}` : null;
  }
  const bearer = /^Bearer\s+(\S+)$/i.exec(header);
  return bearer?.[1] === undefined ? null : `bearer:${bearer[1]}`;
}

interface JiraBudgetKeys {
  credential: string;
  app: string;
}

/** Carry the old, host-wide app hold into an identity-specific record once. */
function migrateLegacyAppQuota(keys: JiraBudgetKeys): void {
  const legacy = credentialKey("jira", "app quota");
  if (keys.app === legacy) return;
  const prior = budget.read(legacy);
  if (prior === null) return;
  const current = budget.read(keys.app);
  if (legacyQuotaAlreadyMigrated(current, prior)) return;
  budget.update(keys.app, (existing) => mergeLegacyQuota(existing, prior));
}

const EMPTY_WINDOW: BudgetWindow = {
  limit: null,
  remaining: null,
  resetAt: null,
};

/** The legacy state that can still constrain a request: active windows and a live hold. */
function activeLegacyQuota(prior: BudgetRecord): BudgetRecord | null {
  const now = currentMs();
  const complexity = activeWindow(prior.complexity);
  const requests = activeWindow(prior.requests);
  const limitedUntil =
    prior.limitedUntil !== null && prior.limitedUntil > now
      ? prior.limitedUntil
      : null;
  if (!complexity && !requests && limitedUntil === null) return null;
  return {
    requests: requests ? prior.requests : EMPTY_WINDOW,
    complexity: complexity ? prior.complexity : EMPTY_WINDOW,
    limitedUntil,
    why: limitedUntil === null ? null : prior.why,
    observedAt: prior.observedAt,
  };
}

function legacyQuotaAlreadyMigrated(
  current: BudgetRecord | null,
  prior: BudgetRecord,
): boolean {
  const active = activeLegacyQuota(prior);
  // An expired legacy window and hold can no longer constrain a new identity.
  // Avoid a no-op write on every owner lookup after an upgrade left that row behind.
  if (active === null) return true;
  if (current === null) return false;
  if (!coversLegacyHold(current, active)) return false;
  return (
    !activeWindow(prior.complexity) ||
    (current.complexity.remaining ?? Infinity) <=
      (prior.complexity.remaining ?? Infinity)
  );
}

function coversLegacyHold(
  current: BudgetRecord,
  active: BudgetRecord,
): boolean {
  return (
    active.limitedUntil === null ||
    (current.limitedUntil ?? 0) >= active.limitedUntil
  );
}

/** Keep a legacy hold while old and new plugin processes overlap during an upgrade. */
function mergeLegacyQuota(
  current: BudgetRecord | null,
  legacy: BudgetRecord,
): BudgetRecord | null {
  const active = activeLegacyQuota(legacy);
  if (active === null) return current;
  if (current === null) return active;
  return {
    ...current,
    complexity: restrictiveWindow(current.complexity, legacy.complexity),
    limitedUntil:
      Math.max(current.limitedUntil ?? 0, active.limitedUntil ?? 0) || null,
  };
}

function restrictiveWindow(
  current: BudgetWindow,
  legacy: BudgetWindow,
): BudgetWindow {
  if (!hasLowerRemaining(current, legacy) || !activeWindow(legacy))
    return current;
  return {
    ...legacy,
    resetAt: Math.max(legacy.resetAt ?? 0, current.resetAt ?? 0) || null,
    readAt: Math.max(legacy.readAt ?? 0, current.readAt ?? 0) || null,
  };
}

function activeWindow(window: BudgetWindow): boolean {
  return window.resetAt !== null && window.resetAt > currentMs();
}

function hasLowerRemaining(
  current: BudgetWindow,
  legacy: BudgetWindow,
): boolean {
  return (
    legacy.remaining !== null &&
    (current.remaining === null || legacy.remaining < current.remaining)
  );
}

export function jiraBudgetKeys(
  base: string,
  header: string,
  appIdentity?: string | null,
): JiraBudgetKeys {
  const identity =
    appIdentity === undefined ? headerAppIdentity(header) : appIdentity;
  return {
    credential: jiraBudgetKey(base, header),
    // Jira exposes no stable app id with every credential: share the
    // global app-quota pool across sites for the identity the credential
    // names (a Basic account's email, a token command's words, a Bearer
    // token), keep independent credentials apart, and fall back to one
    // conservative host-wide pool only when it names none.
    app: credentialKey(
      "jira",
      identity === null ? "app quota" : `app quota ${identity}`,
    ),
  };
}

function activeQuotaOwner(
  keys: JiraBudgetKeys,
  governor?: BudgetGovernor,
): string {
  migrateLegacyAppQuota(keys);
  const local = budget.read(keys.credential);
  const tenantAt = local?.complexity.answeredAt;
  const globalAt = local?.windows?.[GLOBAL]?.answeredAt;
  if (tenantAt != null && (globalAt == null || tenantAt > globalAt))
    return keys.credential;
  if (
    globalAt != null ||
    observedJiraQuota(keys.app) !== null ||
    governor?.heldUntil?.(keys.app) != null
  )
    return keys.app;
  return keys.credential;
}

/** A tenant pool belongs to its site. An app pool belongs to the credential's identity across sites. */
export function jiraQuotaOwner(
  base: string,
  header: string,
  appIdentity?: string | null,
): string {
  return activeQuotaOwner(jiraBudgetKeys(base, header, appIdentity));
}

/** Read the last advertised hourly quota, including after its latest reset. */
export function observedJiraQuota(key: string): BudgetWindow | null {
  const window = budget.read(key)?.complexity;
  return window?.limit == null ? null : window;
}

export function jiraQuotaAllowance(key: string): number | null {
  return observedJiraQuota(key)?.limit ?? null;
}

function parameters(header: string | null, policy: string): string[] {
  return (
    header
      ?.split(",")
      .map((entry) => entry.split(";").map((part) => part.trim()))
      .find(([name]) => name === `"${policy}"`) ?? []
  ).slice(1);
}

function integer(parts: readonly string[], name: string): number | null {
  const part = parts.find((value) => value.startsWith(`${name}=`));
  const digits = part?.slice(name.length + 1);
  if (digits === undefined || !/^\d+$/.test(digits)) return null;
  const value = Number(digits);
  return Number.isSafeInteger(value) ? value : null;
}

/** Decode the enforced or informational hourly policy and its matching balance. */
export function jiraQuotaWindow(
  headers: Headers,
  now: number,
):
  | { policy: (typeof POINT_POLICIES)[number]; window: BudgetWindow }
  | undefined {
  for (const prefix of ["", "Beta-"]) {
    for (const policy of POINT_POLICIES) {
      const limits = parameters(
        headers.get(`${prefix}RateLimit-Policy`),
        policy,
      );
      const limit = integer(limits, "q");
      if (limit === null || limit <= 0 || integer(limits, "w") !== HOUR_SECONDS)
        continue;
      const balance = parameters(headers.get(`${prefix}RateLimit`), policy);
      const reset = integer(balance, "t");
      const remaining = integer(balance, "r");
      return {
        policy,
        window: {
          limit,
          remaining:
            remaining !== null && remaining <= limit ? remaining : null,
          resetAt:
            reset !== null && reset <= HOUR_SECONDS ? now + reset * 1000 : null,
        },
      };
    }
  }
  return undefined;
}

interface JiraAdmission {
  keys: JiraBudgetKeys;
  owner: string;
  sentAt: number | undefined;
  reserved: string | null;
}

function releaseAdmission(
  governor: BudgetGovernor | undefined,
  { owner, sentAt, reserved }: JiraAdmission,
): void {
  if (sentAt !== undefined && reserved !== null)
    governor?.release?.(owner, reserved, sentAt);
}

function admitJiraProbe(
  governor: BudgetGovernor | undefined,
  admitted: JiraAdmission,
): void {
  const refusal = admitProbeRequest({
    system: "Jira",
    owner: admitted.owner,
    window: "complexity",
    label: "hourly points",
    allowance: jiraQuotaAllowance(admitted.owner),
  });
  if (refusal === null) return;
  releaseAdmission(governor, admitted);
  throw new TrackerRateLimited(
    "jira",
    refusal.until ?? currentMs(),
    refusal.reason,
    true,
  );
}

function checkSiteHold(governor: BudgetGovernor, key: string): void {
  if (governor.heldUntil === undefined) {
    governor.admit("jira", key, { windows: [], reserve: null });
    return;
  }
  const until = governor.heldUntil(key);
  if (until !== null)
    throw new TrackerRateLimited(
      "jira",
      until,
      budget.read(key)?.why ?? "Jira previously refused this site",
    );
}

export function admitJira(
  governor: BudgetGovernor | undefined,
  keys: JiraBudgetKeys,
  probe: boolean,
): JiraAdmission {
  const owner = activeQuotaOwner(keys, governor);
  if (governor !== undefined && owner !== keys.credential)
    checkSiteHold(governor, keys.credential);
  let reserved: string | null = null;
  const sentAt = governor?.admit("jira", owner, {
    windows: ["complexity"],
    reserve: "complexity",
    rollMs: HOUR_MS,
    onReserved: (window) => {
      reserved = window;
    },
  });
  const admitted = { keys, owner, sentAt, reserved };
  if (probe) admitJiraProbe(governor, admitted);
  return admitted;
}

/** Record the real quota owner, including when a site's first answer names its pool. */
export function observeJiraQuota(
  governor: BudgetGovernor | undefined,
  headers: Headers,
  admitted: JiraAdmission,
): string {
  if (governor === undefined) return admitted.owner;
  const quota = jiraQuotaWindow(headers, currentMs());
  if (quota === undefined) return admitted.owner;

  const { keys, sentAt } = admitted;
  const { policy, window } = quota;
  const owner = policy === GLOBAL ? keys.app : keys.credential;
  if (owner !== admitted.owner) releaseAdmission(governor, admitted);
  governor.observe(
    owner,
    { complexity: window },
    sentAt,
    owner === admitted.owner ? admitted.reserved : null,
  );
  if (policy === GLOBAL)
    governor.observe(
      keys.credential,
      { windows: { [GLOBAL]: window } },
      sentAt,
      null,
    );
  return owner;
}

export function holdJiraQuota(
  governor: BudgetGovernor,
  keys: JiraBudgetKeys,
  headers: Headers,
  until: number,
  why: string,
): void {
  const hold = { limitedUntil: until, why };
  governor.observe(keys.credential, hold);
  if (headers.get("RateLimit-Reason") === "jira-quota-global-based")
    governor.observe(keys.app, hold);
}

/** Published estimate for the bounded search, including any returned issue. */
export function jiraProbePoints(data: unknown): number {
  return isRecord(data) && Array.isArray(data.issues)
    ? 1 + data.issues.length
    : 1;
}
