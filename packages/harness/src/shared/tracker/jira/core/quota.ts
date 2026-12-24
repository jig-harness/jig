/** Jira Cloud's hourly points quota. Burst limits use a separate request window. */
import {
  type BudgetGovernor,
  type BudgetRecord,
  type BudgetStore,
  type BudgetWindow,
  TrackerRateLimited,
} from "../../../../../../../plugin/shared/outbound/budget-governor.ts";
import type { OutboundFailure } from "../../../../../../../plugin/shared/outbound/failure.ts";
import { currentMs } from "../../../../../../../plugin/shared/time.ts";
import { credentialKey } from "./credential-key.ts";
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";

/** Admits a change probe against its share of the quota owner's window. */
export type JiraProbeAdmit = (request: {
  system: string;
  owner: string;
  window: string;
  label: string;
  allowance: number | null;
}) => OutboundFailure | null;

const HOUR_SECONDS = 3600;
const HOUR_MS = HOUR_SECONDS * 1000;
const GLOBAL = "global-app-quota";
const TENANT = "tenant-app-quota";
const POINT_POLICIES = [GLOBAL, TENANT] as const;
const LEGACY_APP = credentialKey("jira", "app quota");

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

export interface JiraBudgetKeys {
  credential: string;
  app: string;
}

/** Carry live constraints forward while old and new processes share the store. */
function migrateLegacyAppQuota(
  budget: BudgetStore,
  keys: JiraBudgetKeys,
): void {
  if (keys.app === LEGACY_APP) return;
  const prior = budget.read(LEGACY_APP);
  if (prior === null) return;
  const now = currentMs();
  const complexity = activeWindow(prior.complexity, now);
  const requests = activeWindow(prior.requests, now);
  const hold = (prior.limitedUntil ?? 0) > now;
  if (!complexity && !requests && !hold) return;
  const active = {
    requests: requests ? prior.requests : EMPTY_WINDOW,
    complexity: complexity ? prior.complexity : EMPTY_WINDOW,
    limitedUntil: hold ? prior.limitedUntil : null,
    why: hold ? prior.why : null,
    observedAt: prior.observedAt,
  };
  if (mergeLegacyQuota(budget.read(keys.app), active, now) === null) return;
  budget.update(keys.app, (current) => mergeLegacyQuota(current, active, now));
}

const EMPTY_WINDOW: BudgetWindow = {
  limit: null,
  remaining: null,
  resetAt: null,
};

function activeWindow(window: BudgetWindow, now: number): boolean {
  return window.resetAt !== null && window.resetAt > now;
}

/** A null result leaves the destination row untouched. */
function mergeLegacyQuota(
  current: BudgetRecord | null,
  legacy: BudgetRecord,
  now: number,
): BudgetRecord | null {
  const prior = current?.complexity ?? EMPTY_WINDOW;
  const complexity = restrictiveWindow(prior, legacy.complexity, now);
  if (current === null) return { ...legacy, complexity };
  const laterHold = (legacy.limitedUntil ?? 0) > (current.limitedUntil ?? 0);
  if (!laterHold && complexity === prior) return null;
  return {
    ...current,
    complexity,
    limitedUntil: laterHold ? legacy.limitedUntil : current.limitedUntil,
    why: laterHold ? legacy.why : current.why,
  };
}

function legacyBalance(
  current: BudgetWindow,
  remaining: number,
  sent: number,
): number {
  const later = current.pending?.filter((at) => at >= sent).length ?? 0;
  const overflow = current.overflow;
  const forgotten =
    overflow !== undefined && overflow.at >= sent ? overflow.count : 0;
  // A negative balance keeps excess reservations charged until they settle or
  // are released. Admission already refuses every non-positive balance.
  return remaining - later - forgotten;
}

function legacyAllowance(
  current: BudgetWindow,
  legacy: BudgetWindow,
  resetAt: number,
  active: boolean,
): BudgetWindow {
  if (!active) return { limit: legacy.limit, remaining: null, resetAt };
  return current.limit === null && legacy.limit !== null
    ? { ...current, limit: legacy.limit }
    : current;
}

/** Carry the tighter balance and later reset without replacing identity reservations. */
function restrictiveWindow(
  current: BudgetWindow,
  legacy: BudgetWindow,
  now: number,
): BudgetWindow {
  if (legacy.resetAt === null) return current;
  const active = activeWindow(current, now);
  if (legacy.remaining === null)
    return legacyAllowance(current, legacy, legacy.resetAt, active);

  // An old persisted reading with no send time cannot rule out any reservation.
  const balance = legacyBalance(
    current,
    legacy.remaining,
    legacy.balanceSentAt ?? 0,
  );
  const remaining = active
    ? Math.min(current.remaining ?? balance, balance)
    : balance;
  const resetAt = Math.max(legacy.resetAt, active ? (current.resetAt ?? 0) : 0);
  const estimated =
    legacy.estimated === true && (!active || current.estimated === true);
  if (
    remaining === current.remaining &&
    resetAt === current.resetAt &&
    estimated === (current.estimated === true)
  )
    return current;

  const { estimated: _guessed, ...kept } = current;
  return {
    ...kept,
    limit: legacy.limit ?? current.limit,
    remaining,
    resetAt,
    ...(estimated ? { estimated: true } : {}),
  };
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
  budget: BudgetStore,
  keys: JiraBudgetKeys,
  governor?: BudgetGovernor,
): string {
  migrateLegacyAppQuota(budget, keys);
  const local = budget.read(keys.credential);
  const tenantAt = local?.complexity.answeredAt;
  const globalAt = local?.windows?.[GLOBAL]?.answeredAt;
  if (tenantAt != null && (globalAt == null || tenantAt > globalAt))
    return keys.credential;
  const app = budget.read(keys.app);
  if (
    globalAt != null ||
    app?.complexity.limit != null ||
    (app?.limitedUntil ?? 0) > currentMs() ||
    governor?.heldUntil?.(keys.app) != null
  )
    return keys.app;
  return keys.credential;
}

/** A tenant pool belongs to its site. An app pool belongs to the credential's identity across sites. */
function jiraQuotaOwner(
  budget: BudgetStore,
  keys: JiraBudgetKeys,
  governor?: BudgetGovernor,
): string {
  return activeQuotaOwner(budget, keys, governor);
}

/** Read the last advertised hourly quota, including after its latest reset. */
function observedJiraQuota(
  budget: BudgetStore,
  key: string,
): BudgetWindow | null {
  const window = budget.read(key)?.complexity;
  return window?.limit == null ? null : window;
}

function jiraQuotaAllowance(budget: BudgetStore, key: string): number | null {
  return observedJiraQuota(budget, key)?.limit ?? null;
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

export interface JiraAdmission {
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
  budget: BudgetStore,
  admitProbe: JiraProbeAdmit,
  governor: BudgetGovernor | undefined,
  admitted: JiraAdmission,
): void {
  const refusal = admitProbe({
    system: "Jira",
    owner: admitted.owner,
    window: "complexity",
    label: "hourly points",
    allowance: jiraQuotaAllowance(budget, admitted.owner),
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

function checkSiteHold(
  budget: BudgetStore,
  governor: BudgetGovernor,
  key: string,
): void {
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

/** Refuse while the host-wide app pool is held, without admitting against it. */
function checkLegacyHold(budget: BudgetStore, governor: BudgetGovernor): void {
  const legacy =
    governor.heldUntil === undefined ? budget.read(LEGACY_APP) : null;
  const stored = legacy?.limitedUntil ?? 0;
  const until =
    governor.heldUntil?.(LEGACY_APP) ?? (stored > currentMs() ? stored : null);
  if (until !== null)
    throw new TrackerRateLimited(
      "jira",
      until,
      legacy?.why ?? "Jira previously refused the legacy app pool",
    );
}

export function admitJira(
  budget: BudgetStore,
  admitProbe: JiraProbeAdmit,
  governor: BudgetGovernor | undefined,
  keys: JiraBudgetKeys,
  probe: boolean,
): JiraAdmission {
  const owner = jiraQuotaOwner(budget, keys, governor);
  // A tenant window owns its reservations but still honors a pre-upgrade app hold.
  if (governor !== undefined) {
    if (owner === keys.credential) checkLegacyHold(budget, governor);
    else checkSiteHold(budget, governor, keys.credential);
  }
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
  if (probe) admitJiraProbe(budget, admitProbe, governor, admitted);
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
