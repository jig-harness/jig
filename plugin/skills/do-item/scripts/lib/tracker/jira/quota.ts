/** Jira Cloud's hourly points quota. Burst limits use a separate request window. */
import {
  type BudgetGovernor,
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
const POINT_POLICIES = ["global-app-quota", "tenant-app-quota"];
const budget = sqliteBudgetStore();

export function jiraBudgetKey(base: string, header: string): string {
  return credentialKey("jira", `${base} ${header}`);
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
): BudgetWindow | undefined {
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
        limit,
        remaining: remaining !== null && remaining <= limit ? remaining : null,
        resetAt:
          reset !== null && reset <= HOUR_SECONDS ? now + reset * 1000 : null,
      };
    }
  }
  return undefined;
}

interface JiraAdmission {
  sentAt: number | undefined;
  reserved: string | null;
}

export function admitJira(
  governor: BudgetGovernor | undefined,
  key: string,
  probe: boolean,
): JiraAdmission {
  let reserved: string | null = null;
  const sentAt = governor?.admit("jira", key, {
    reserve: "complexity",
    rollMs: HOUR_MS,
    onReserved: (window) => {
      reserved = window;
    },
  });
  if (probe) {
    const refusal = admitProbeRequest({
      system: "Jira",
      owner: key,
      window: "complexity",
      label: "hourly points",
      allowance: jiraQuotaAllowance(key),
    });
    if (refusal !== null) {
      if (sentAt !== undefined && reserved !== null)
        governor?.release?.(key, reserved, sentAt);
      throw new TrackerRateLimited(
        "jira",
        refusal.until ?? currentMs(),
        refusal.reason,
        true,
      );
    }
  }
  return { sentAt, reserved };
}

export function observeJiraQuota(
  governor: BudgetGovernor | undefined,
  key: string,
  headers: Headers,
  { sentAt, reserved }: JiraAdmission,
): void {
  if (governor === undefined) return;
  const window = jiraQuotaWindow(headers, currentMs());
  if (window !== undefined)
    governor.observe(key, { complexity: window }, sentAt, reserved);
}

/** Published estimate for the bounded search, including any returned issue. */
export function jiraProbePoints(data: unknown): number {
  return isRecord(data) && Array.isArray(data.issues)
    ? 1 + data.issues.length
    : 1;
}
