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
  readQuery,
  safeInteger,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";

const FAMILY = "repo-provider-policy";

/** A repository's allowed providers, or null when it names none. */
export type RepoProviderPolicy = AllowedProviders | null;

function latestPolicyRecord(db: Queries, repo: string) {
  return first<{ revision: bigint; occurred_ms: bigint; body: string }>(
    db,
    sql`SELECT revision,occurred_ms,body FROM event_record
      WHERE p='work' AND family=${FAMILY} AND entity=${repo}
      ORDER BY revision DESC LIMIT 1`,
  );
}

function decodePolicy(body: string): RepoProviderPolicy {
  const parsed = parseStoredJson(body);
  const providers =
    typeof parsed === "object" && parsed !== null && "providers" in parsed
      ? parsed.providers
      : undefined;
  if (providers === null) return null;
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

function needsWrite(
  db: Queries,
  repo: string,
  providers: RepoProviderPolicy,
  observedAtMs: number,
): boolean {
  const prior = latestPolicyRecord(db, repo);
  if (!prior) return true;
  const priorAtMs = storedInteger(prior.occurred_ms, "provider policy time");
  return (
    observedAtMs > priorAtMs ||
    (observedAtMs === priorAtMs &&
      canonicalJson(decodePolicy(prior.body)) !== canonicalJson(providers))
  );
}

function savePolicy(
  tx: Queries,
  repo: string,
  providers: RepoProviderPolicy,
  observedAtMs: number,
): boolean {
  if (!needsWrite(tx, repo, providers, observedAtMs)) return false;
  const prior = latestPolicyRecord(tx, repo);
  const next = prior
    ? storedInteger(prior.revision, "repo-provider-policy revision", 1) + 1
    : 1;
  tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES ('work',${FAMILY},${repo},${next},${repo},${observedAtMs},${canonicalJson({ version: 1, providers })})`);
  return true;
}

export function repoProviderPolicyOperations(
  mutate: RecoveryMutation,
  read: Queries,
) {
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
      if (readQuery(() => !needsWrite(read, normalized, providers, atMs)))
        return Promise.resolve(unchanged);
      return mutate("work", [], (tx) =>
        savePolicy(tx, normalized, providers, atMs) ? changed : unchanged,
      );
    },
  };
}
