// Scope: the durable dispatch provider policy of a repository. A taken-over
// pull request keeps a repair place only while a host can be offered the due
// round, so the same allow list the scheduler reads is kept with the work.
import {
  type AllowedProviders,
  isAllowedProviders,
} from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  type Queries,
  safeInteger,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";

export const REPO_PROVIDER_POLICY = "repo-provider-policy";

/** A repository's allowed providers, null for unrestricted, or an unread base. */
export type RepoProviderPolicy = AllowedProviders | null | "unread";

function latestPolicyRecord(db: Queries, repo: string) {
  return first<{ revision: bigint; occurred_ms: bigint; body: string }>(
    db,
    sql`SELECT revision,occurred_ms,body FROM event_record
      WHERE p='work' AND family=${REPO_PROVIDER_POLICY} AND entity=${repo}
      ORDER BY revision DESC LIMIT 1`,
  );
}

function decodePolicy(body: string): RepoProviderPolicy {
  const parsed = parseStoredJson(body);
  const providers =
    typeof parsed === "object" && parsed !== null && "providers" in parsed
      ? parsed.providers
      : undefined;
  if (providers === "unread" || providers === null) return providers;
  return isAllowedProviders(providers) ? providers : null;
}

/** The provider policy last observed for `repo`, or null when none is known. */
export function repoProviderPolicy(
  db: Queries,
  repo: string,
): RepoProviderPolicy {
  const row = latestPolicyRecord(db, repo.toLowerCase());
  return row ? decodePolicy(row.body) : null;
}

const policyKey = (policy: RepoProviderPolicy) =>
  canonicalJson(Array.isArray(policy) ? [...policy].sort() : policy);

export function repoProviderPolicyOperations(mutate: RecoveryMutation) {
  // Identical reads fence older in-flight reads for this run. Only policy
  // transitions need to survive recovery, when there are no reads in flight.
  const confirmedAt = new Map<string, number>();
  return {
    recordRepoProviderPolicy(
      repo: string,
      providers: RepoProviderPolicy,
      observedAtMs: number,
    ) {
      const atMs = safeInteger(
        observedAtMs,
        "provider policy observation time",
      );
      const normalized = repo.toLowerCase();
      return mutate("work", [], (tx) => {
        const prior = latestPolicyRecord(tx, normalized);
        const changedAt = prior
          ? storedInteger(prior.occurred_ms, "provider policy time")
          : -Infinity;
        if (
          atMs < Math.max(changedAt, confirmedAt.get(normalized) ?? -Infinity)
        )
          return unchanged;
        if (
          prior &&
          policyKey(decodePolicy(prior.body)) === policyKey(providers)
        ) {
          confirmedAt.set(normalized, atMs);
          return unchanged;
        }
        const next = prior
          ? storedInteger(prior.revision, "repo-provider-policy revision", 1) +
            1
          : 1;
        tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
          VALUES ('work',${REPO_PROVIDER_POLICY},${normalized},${next},${normalized},${atMs},${canonicalJson({ version: 1, providers })})`);
        return changed;
      });
    },
  };
}
