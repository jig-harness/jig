// Scope: inspect each configured GitHub owner's token file and its sidecar
// renewal status file without ever exposing the token itself. Detects failed
// renewals, missing or unreadable files, dead timers (less than leadMs before
// expiry), and expired tokens.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  parseToken,
  parseTokenRenewalStatus,
  TOKEN_ALARM_LEAD_MS,
  TOKEN_FAILURE_LEAD_MS,
  type TokenRenewalStatus,
  tokenStatusFile,
} from "@jig/protocol/token-file";
import type { SourcesConfig } from "./sources-config.ts";

export type TokenRenewalState = "ok" | "failed" | "stale" | "expired";

export interface OwnerTokenHealth {
  readonly ownerId: string;
  readonly owner: string;
  readonly state: TokenRenewalState;
  readonly checkedAtMs: number | null;
  readonly endsAtMs: number | null;
  readonly reason: string | null;
  readonly alarmed: boolean;
  readonly repositoryIds: readonly string[];
  readonly repoIds: readonly string[];
}

interface FileReading {
  readonly state: TokenRenewalState;
  readonly checkedAtMs: number | null;
  readonly endsAtMs: number | null;
  readonly reason: string | null;
  readonly alarmed: boolean;
}

const SEVERITY: Record<TokenRenewalState, number> = {
  ok: 0,
  stale: 1,
  failed: 2,
  expired: 3,
};

function readTokenEnd(
  file: string,
):
  | { readonly ok: true; readonly endsAtMs: number | null }
  | { readonly ok: false } {
  try {
    const parsed = parseToken(readFileSync(file, "utf8"));
    return parsed
      ? { ok: true, endsAtMs: parsed.endsAt?.epochMilliseconds ?? null }
      : { ok: false };
  } catch {
    return { ok: false };
  }
}

function readStatusFile(file: string): {
  readonly status?: TokenRenewalStatus;
  readonly corrupt: boolean;
} {
  try {
    const text = readFileSync(tokenStatusFile(file), "utf8");
    const status = parseTokenRenewalStatus(text);
    return status ? { status, corrupt: false } : { corrupt: true };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return { corrupt: code !== "ENOENT" };
  }
}

function failedReason(
  status: TokenRenewalStatus | undefined,
  superseded: boolean,
  fallback: string,
): string {
  return !superseded && status && !status.ok && status.reason
    ? status.reason
    : fallback;
}

function evaluateExpiring(
  endsAtMs: number,
  status: TokenRenewalStatus | undefined,
  corrupt: boolean,
  nowMs: number,
  leadMs: number,
): FileReading {
  const statusEndsMs = status?.endsAt?.epochMilliseconds;
  const superseded =
    status !== undefined &&
    statusEndsMs !== undefined &&
    endsAtMs > statusEndsMs;
  const checkedAtMs = superseded
    ? null
    : (status?.checkedAt.epochMilliseconds ?? null);
  if (endsAtMs <= nowMs) {
    return {
      state: "expired",
      checkedAtMs,
      endsAtMs,
      reason: failedReason(status, superseded, "GitHub token has expired"),
      alarmed: true,
    };
  }
  if (corrupt) {
    return {
      state: "failed",
      checkedAtMs: null,
      endsAtMs,
      reason: "Token renewal status is unreadable",
      alarmed: true,
    };
  }
  if (!superseded && status && !status.ok) {
    return {
      state: "failed",
      checkedAtMs,
      endsAtMs,
      reason: status.reason ?? "Token renewal failed",
      alarmed: endsAtMs - nowMs <= TOKEN_FAILURE_LEAD_MS,
    };
  }
  if (endsAtMs - nowMs <= leadMs) {
    return {
      state: "stale",
      checkedAtMs,
      endsAtMs,
      reason: "Renewal timer has not run",
      alarmed: true,
    };
  }
  return { state: "ok", checkedAtMs, endsAtMs, reason: null, alarmed: false };
}

function inspectFile(
  file: string,
  nowMs: number,
  leadMs: number,
): FileReading | undefined {
  const token = readTokenEnd(file);
  const { status, corrupt } = readStatusFile(file);
  if (!token.ok) {
    return {
      state: "failed",
      checkedAtMs: status?.checkedAt.epochMilliseconds ?? null,
      endsAtMs: status?.endsAt?.epochMilliseconds ?? null,
      reason:
        status && !status.ok && status.reason
          ? status.reason
          : "Token file is missing or unreadable",
      alarmed: true,
    };
  }
  if (token.endsAtMs === null) {
    if (status && !status.ok) {
      return {
        state: "failed",
        checkedAtMs: status.checkedAt.epochMilliseconds,
        endsAtMs: null,
        reason: status.reason ?? "Token renewal failed",
        alarmed: true,
      };
    }
    if (corrupt) {
      return {
        state: "failed",
        checkedAtMs: null,
        endsAtMs: null,
        reason: "Token renewal status is unreadable",
        alarmed: true,
      };
    }
    // Static personal token with no renewal status file: nothing to renew.
    return undefined;
  }
  return evaluateExpiring(token.endsAtMs, status, corrupt, nowMs, leadMs);
}

/** What Health says while GitHub refuses an owner's token. */
export const REFUSED_TOKEN_REASON =
  "GitHub refuses a token the Hub reads this owner with. Replace or renew the owner's token file, or the shared registry token file when one is set; this clears at the next read GitHub answers.";

/** GitHub's own refusal outranks every reading but an ended token, which
 * already says why. */
function withRefusal(
  summary: FileReading | undefined,
  sinceMs: number | undefined,
): FileReading | undefined {
  if (sinceMs === undefined || summary?.state === "expired") return summary;
  return {
    state: "failed",
    checkedAtMs: sinceMs,
    endsAtMs: summary?.endsAtMs ?? null,
    reason: REFUSED_TOKEN_REASON,
    alarmed: true,
  };
}

function worse(a: FileReading, b: FileReading): FileReading {
  const diff = SEVERITY[b.state] - SEVERITY[a.state];
  if (diff !== 0) return diff > 0 ? b : a;
  const endA = a.endsAtMs ?? Number.MAX_SAFE_INTEGER;
  const endB = b.endsAtMs ?? Number.MAX_SAFE_INTEGER;
  return endB < endA ? b : a;
}

/** Inspects every configured GitHub owner's token file (and shared registry
 * token file when configured separately) and returns per-owner renewal health.
 * `refusedSince` names the owners whose token GitHub refuses now, so a static
 * token that has nothing to renew still shows and alarms when refused. */
export function inspectTokenRenewals(
  config: SourcesConfig | undefined,
  nowMs: number,
  leadMs = TOKEN_ALARM_LEAD_MS,
  refusedSince: (ownerId: string) => number | undefined = () => undefined,
): readonly OwnerTokenHealth[] {
  const owners = config?.github?.owners ?? [];
  const repositories = config?.github?.repositories ?? [];
  const sharedRegistry = config?.registryTokenFile;
  const results: OwnerTokenHealth[] = [];

  for (const { ownerId, tokenFile } of owners) {
    const owned = repositories.filter((repo) => repo.ownerId === ownerId);
    const owner = owned[0]?.owner ?? ownerId;
    const files =
      sharedRegistry && resolve(sharedRegistry) !== resolve(tokenFile)
        ? [tokenFile, sharedRegistry]
        : [tokenFile];
    const readings = files
      .map((file) => inspectFile(file, nowMs, leadMs))
      .filter((entry): entry is FileReading => entry !== undefined);
    const [first, ...rest] = readings;
    const summary = withRefusal(
      first && rest.reduce((kept, next) => worse(kept, next), first),
      refusedSince(ownerId),
    );
    if (!summary) continue;
    results.push({
      ownerId,
      owner,
      ...summary,
      alarmed: summary.alarmed || readings.some(({ alarmed }) => alarmed),
      repositoryIds: owned.map(({ repositoryId }) => repositoryId),
      repoIds: owned.map((repo) => `${repo.owner}/${repo.name}`.toLowerCase()),
    });
  }

  return results.sort(
    (a, b) =>
      a.owner.localeCompare(b.owner) || a.ownerId.localeCompare(b.ownerId),
  );
}
