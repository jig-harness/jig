// OP-HOST-17 reads the work and effects the Hub already knows. It offers no
// new claim, write permission, or proof about a host's filesystem.
import { setImmediate } from "node:timers/promises";
import { attemptBranch } from "@jig/protocol/attempt-branch";
import type { GcCandidatesReply } from "@jig/protocol/contract";
import { matchedHoldLabel } from "@jig/protocol/hold-labels";
import { type SQL, sql } from "drizzle-orm/sql";
import { ATTEMPT_CONTACT } from "./attempt-contact.ts";
import {
  type ConfiguredRepository,
  first,
  type Queries,
  readQuery,
  refuse,
  storedInteger,
} from "./connection.ts";
import { blockingControls } from "./controls-in-force.ts";
import {
  configuredRepositoryId,
  offerRepositoryMatches,
} from "./offer-scope.ts";
import { managedPulls } from "./publication.ts";
import { readinessFacts } from "./pull-readiness.ts";
import { type CheckedHost, hostGrantMatches, quarantined } from "./records.ts";
import { repoHoldLabels } from "./repo-hold-labels.ts";
import { grantStale, instanceGenerationMatches } from "./replay.ts";
import { type HeldSources, offeredSources } from "./source-bindings.ts";
import { sourceItemOperations } from "./source-items.ts";
import type { SourceItemView } from "./source-model.ts";
import { sourceItemOf } from "./work-id.ts";
import { decodeOffer } from "./work.ts";

type Candidate = GcCandidatesReply["payload"]["candidates"][number];

interface EndedAttempt {
  readonly work_id: string;
  readonly attempt_no: bigint;
  readonly terminal: string;
  readonly proposal: string | null;
  readonly patch_digest: string | null;
  readonly target: string;
  readonly remaining: bigint;
  readonly contacted_ms: bigint;
  readonly offer: string;
}

function terminalSource(item: SourceItemView): boolean {
  return (
    item.verification === "current" &&
    /^(closed|merged|completed|cancelled|canceled)$/.test(item.state ?? "")
  );
}

const PAGE_SIZE = 64;

const idleWork = (work: SQL, nowMs: number) => sql`
  NOT EXISTS (SELECT 1 FROM attempt AS live
    WHERE live.p='work' AND live.work_id=${work} AND live.terminal IS NULL)
  AND NOT EXISTS (SELECT 1 FROM offer AS pending
    WHERE pending.p='work' AND pending.work_id=${work}
      AND pending.status='pending' AND pending.expires_ms>${nowMs})
  AND NOT EXISTS (SELECT 1 FROM effect AS e
    WHERE e.p='work' AND e.work_id=${work}
      AND e.status IN ('reserved','possibly-started','running','possibly-sent','escalated'))
  AND NOT EXISTS (SELECT 1 FROM exclusive_target AS x
    WHERE x.p='work' AND x.work_id=${work})
`;

function readEnded(
  db: Queries,
  { hostId, nowMs }: CheckedHost,
  repositoryId: string,
  sinceAtMs: number,
  after: EndedAttempt | undefined,
) {
  const afterPage = after
    ? sql`AND (c.occurred_ms, a.work_id, a.attempt_no) >
      (${after.contacted_ms},${after.work_id},${after.attempt_no})`
    : sql``;
  return db.all<EndedAttempt>(sql`
    SELECT a.work_id, a.attempt_no, a.terminal, a.proposal, a.patch_digest,
      w.target, w.remaining, c.occurred_ms AS contacted_ms,
      o.payload AS offer
    FROM attempt AS a
    JOIN attempt_recovery AS r USING(p,work_id,attempt_no)
    JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id
    JOIN work_order AS w ON w.p=a.p AND w.work_id=a.work_id
    JOIN event_record AS c ON c.p=a.p AND c.family=${ATTEMPT_CONTACT}
      AND c.entity=a.work_id AND c.revision=a.attempt_no
    WHERE a.p='work' AND a.host_id=${hostId} AND a.terminal IS NOT NULL
      AND c.occurred_ms BETWEEN ${sinceAtMs} AND ${nowMs}
      ${afterPage}
      AND (instr(a.work_id,${`:${repositoryId}:`})>0 OR EXISTS (
        SELECT 1 FROM json_each(o.payload,'$.targets') AS t
        WHERE json_extract(t.value,'$.kind')='branch'
          AND json_extract(json_extract(t.value,'$.id'),'$[1]')=${repositoryId}
      ))
      AND ${idleWork(sql`a.work_id`, nowMs)}
    ORDER BY c.occurred_ms, a.work_id, a.attempt_no
    LIMIT ${PAGE_SIZE}
  `);
}

export function gcCandidateReads(
  db: Queries,
  repositories: readonly ConfiguredRepository[],
  held: HeldSources,
  serving: () => boolean,
) {
  const sources = sourceItemOperations(db);
  const itemOf = (workId: string) => {
    const ref = sourceItemOf(workId);
    return ref && sources.sourceItem(ref.partition, ref.item);
  };

  function workEnded(
    row: EndedAttempt,
    item: SourceItemView,
    attempt: number,
    repositoryId: string,
    holdLabels: readonly string[],
  ): boolean {
    const openings =
      item.kind === "issue"
        ? managedPulls(db, item).filter((pull) => pull.attempt === attempt)
        : [];
    if (openings.length)
      // The forge can settle a publication before the host's terminal result
      // arrives. Its historical proposal then still exists.
      return openings.every(({ pullId }) => {
        const pull = itemOf(pullId);
        return (
          !!pull &&
          pull.repositoryId === repositoryId &&
          terminalSource(pull) &&
          !matchedHoldLabel(pull.labels, holdLabels)
        );
      });
    const { terminal, proposal, patch_digest } = row;
    if (
      terminal.startsWith("released:") &&
      (proposal !== null || patch_digest !== null)
    )
      return false;
    return (
      terminalSource(item) ||
      (row.remaining === 0n &&
        proposal === null &&
        ["failed", "released:lease-lapsed", "released:superseded"].includes(
          terminal,
        ))
    );
  }

  function candidate(
    row: EndedAttempt,
    repositoryId: string,
    nowMs: number,
  ): Candidate | undefined {
    const { work_id: workId, target } = row;
    const item = itemOf(workId);
    const offered = decodeOffer(row.offer);
    if (
      !item ||
      !offerRepositoryMatches(db, workId, repositoryId, offered.targets) ||
      item.verification !== "current" ||
      held(db, offeredSources([workId], offered.targets)) ||
      blockingControls(db, workId, target, nowMs).length
    )
      return undefined;
    const holdLabels = repoHoldLabels(db, repositoryId);
    if (!holdLabels || matchedHoldLabel(item.labels, holdLabels))
      return undefined;

    const attempt = storedInteger(row.attempt_no, "cleanup attempt", 1);
    if (!workEnded(row, item, attempt, repositoryId, holdLabels))
      return undefined;

    const branch =
      item.kind === "issue"
        ? attemptBranch(workId, attempt)
        : (offered.round?.branch ??
          readinessFacts(db, item, nowMs, true)?.headBranch?.name);
    if (!branch || branch.length > 255) return undefined;
    // An issue's publication and a pull request's repair can name the same
    // branch through different work IDs. Keep either while that ref is held.
    if (
      first(
        db,
        sql`SELECT 1 FROM exclusive_target
      WHERE p='work' AND resource_kind='branch'
        AND json_extract(resource_id,'$[1]')=${repositoryId}
        AND json_extract(resource_id,'$[2]')=${`refs/heads/${branch}`}
      LIMIT 1`,
      )
    )
      return undefined;
    return {
      workId,
      branch,
      safeToPruneAfterAtMs: storedInteger(row.contacted_ms, "cleanup time"),
    };
  }

  return {
    async gcCandidates(
      host: CheckedHost & { readonly authorityGeneration: number },
      repo: string,
      maxItems: number,
      sinceAtMs: number,
      signal: AbortSignal,
    ) {
      const repositoryId = configuredRepositoryId(repositories, repo);
      if (!repositoryId) return refuse("outside-scope");
      const selected: EndedAttempt[] = [];
      let after: EndedAttempt | undefined;
      while (!signal.aborted) {
        const page = readQuery(() => {
          if (
            !instanceGenerationMatches(db, host.authorityGeneration) ||
            !hostGrantMatches(db, "work", host)
          )
            return grantStale;
          if (!serving() || quarantined(db, host.nowMs))
            return refuse("recovery-paused");
          const rows = readEnded(db, host, repositoryId, sinceAtMs, after);
          for (const row of rows) {
            if (candidate(row, repositoryId, host.nowMs)) selected.push(row);
            if (selected.length >= maxItems) break;
          }
          if (selected.length >= maxItems || rows.length < PAGE_SIZE) {
            // Earlier pages yielded to other requests. Recheck their current
            // controls and leases before sending any accumulated advice.
            const value = selected.flatMap((row) => {
              const idle = first(
                db,
                sql`SELECT 1 WHERE ${idleWork(sql`${row.work_id}`, host.nowMs)}`,
              );
              const found = idle && candidate(row, repositoryId, host.nowMs);
              return found ? [found] : [];
            });
            return { ok: true, done: true, changed: false, value } as const;
          }
          return { ok: true, done: false, rows } as const;
        });
        if (!page.ok || page.done) return page;
        after = page.rows.at(-1);
        // The wire has no continuation token. Page by the full row key
        // internally and give the Hub's other requests a turn between pages.
        await setImmediate();
      }
      return refuse("deadline-passed");
    },
  };
}
