// Scope: what was in force when an attempt was claimed. The labels of an item,
// a host's packages and the Hub's own are overwritten where they stand. So the
// claim copies the item and the Hub in its own decision. A hello adds what its
// process runs, and the claim names the one that was in force. A field that
// nobody stated is left out: unknown is never written as none or as zero.
import { PLATFORMS, TOOL_IDS } from "@jig/protocol/agent-tools";
import type { InstalledPackages } from "@jig/protocol/rolling-upgrade-host";
import { sql } from "drizzle-orm/sql";
import { type ClaimRules, itemAtClaim } from "./claim-item.ts";
import { changed, first, type Queries, unchanged } from "./connection.ts";
import { canonicalJson } from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { dropped } from "../../../../plugin/shared/dropped.ts";

/** Its binding lists the repository of the item, or none that is known. */
export const CLAIM_FACTS = "claim-facts";
/** What each process of a host said it runs, in the directory, bound to its
 * boot. `rollout_inventory` holds the newest alone, and only in a rollout. */
const HOST_PACKAGES = "host-packages";

/** The packages of a hello. Version 1 names the dispatcher alone. */
export type SaidPackages = Pick<InstalledPackages, "dispatcher"> &
  Partial<InstalledPackages>;

/** These packages without a word that the host chose itself. Of the tools that
 * Jig doesn't start it stays that there were some. */
function withKnownNames({ platform, plugins, ...packages }: SaidPackages) {
  const known = TOOL_IDS.filter((id) => plugins && Object.hasOwn(plugins, id));
  const hasOthers = Object.keys(plugins ?? {}).length > known.length;
  return {
    ...packages,
    ...(platform && {
      platform: PLATFORMS.find((name) => name === platform) ?? "other",
    }),
    ...(plugins && {
      plugins: {
        ...Object.fromEntries(known.map((id) => [id, plugins[id]])),
        ...(hasOthers && { other: true }),
      },
    }),
  };
}

/** Add what a host's process says it runs. False when that is known already. */
export function keepHostPackages(
  tx: Queries,
  hostId: string,
  boot: string,
  packages: SaidPackages,
  nowMs: number,
): boolean {
  const body = canonicalJson({
    version: 1,
    packages: withKnownNames(packages),
  });
  const last = first<{ revision: bigint; binding: string; body: string }>(
    tx,
    sql`SELECT revision,binding,body FROM event_record WHERE p='directory'
      AND family=${HOST_PACKAGES} AND entity=${hostId} ORDER BY revision DESC LIMIT 1`,
  );
  if (last?.binding === boot && last.body === body) return false;
  // A damaged number below the first one keeps no later word out.
  const revision = Math.max(0, Number(last?.revision ?? 0n)) + 1;
  tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES ('directory',${HOST_PACKAGES},${hostId},${revision},${boot},${nowMs},${body})`);
  return true;
}

/** Let no later claim name what this process said before, because its newest word
 * could not be kept. The rows stay for the attempts that name them. False when
 * there are none. With `through`, a row that was kept after it stays in use. */
export function forgetHostPackages(
  tx: Queries,
  hostId: string,
  boot: string,
  through?: bigint,
): boolean {
  const older = through === undefined ? sql`` : sql`AND revision<=${through}`;
  return (
    tx.all(sql`UPDATE event_record SET binding='' WHERE p='directory'
      AND family=${HOST_PACKAGES} AND entity=${hostId} AND binding=${boot} ${older}
      RETURNING revision`).length > 0
  );
}

/** The newest row of a host's packages, whichever process it is of. */
const newestPackages = (tx: Queries, hostId: string) =>
  BigInt(
    first<{ revision: bigint | null }>(
      tx,
      sql`SELECT MAX(revision) AS revision FROM event_record
        WHERE p='directory' AND family=${HOST_PACKAGES} AND entity=${hostId}`,
    )?.revision ?? 0n,
  );

/** The processes whose newest word the database refused whole: neither could it
 * be kept, nor could the older ones be taken out of use. Only this Hub knows of
 * them, so it goes on trying until the database takes them out. A word that is
 * kept while such a try waits for its turn is newer than `through` and stays. */
function unkeptOf(mutate: RecoveryMutation) {
  const refused = new Map<string, { boot: string; through: bigint }>();
  const has = (hostId: string, boot: string) =>
    refused.get(hostId)?.boot === boot;
  return {
    has,
    add: (tx: Queries, hostId: string, boot: string) =>
      refused.set(hostId, { boot, through: newestPackages(tx, hostId) }),
    delete: (hostId: string) => refused.delete(hostId),
    async retire(hostId: string, boot: string) {
      const word = refused.get(hostId);
      if (word?.boot !== boot) return;
      try {
        const { ok } = await mutate("directory", [], (tx) =>
          forgetHostPackages(tx, hostId, boot, word.through)
            ? changed
            : unchanged,
        );
        if (ok && refused.get(hostId) === word) refused.delete(hostId);
      } catch (error) {
        dropped(error, "the claim names no packages, and the next one tries");
      }
    },
  };
}
type UnkeptPackages = ReturnType<typeof unkeptOf>;
const unkeptByHub = new WeakMap<RecoveryMutation, UnkeptPackages>();

/** What the Hub that decides through `mutate` remembers of them. */
export function unkeptPackages(mutate: RecoveryMutation): UnkeptPackages {
  const known = unkeptByHub.get(mutate) ?? unkeptOf(mutate);
  unkeptByHub.set(mutate, known);
  return known;
}

/** These facts with the revision of what the process had said it runs when it
 * claimed, left out when it said nothing. A later word of the same process gets
 * a revision of its own. Looked up by the insert itself: a claim sends enough
 * statements already. */
const withPackages = (hostId: string, boot: string, facts: object) => {
  const body = canonicalJson(facts);
  return sql`(SELECT COALESCE(MAX('' || json_set(${body},'$.hostPackages',said.revision)),${body})
    FROM (SELECT revision FROM event_record WHERE p='directory' AND family=${HOST_PACKAGES}
      AND entity=${hostId} AND binding=${boot} ORDER BY revision DESC LIMIT 1) AS said)`;
};

/** What only the running Hub knows of itself and of its repositories. */
export interface HubAtClaim {
  /** The package of the Hub that decides, when its start measured one. */
  readonly hubDigest?: string | undefined;
  readonly rules?: ClaimRules | undefined;
}

/** Copy what is in force into the decision that grants this attempt. No fault in
 * it refuses the claim: what cannot be read is left out. The decision has just
 * made this attempt, so a row that stands already is a stray one. It is replaced
 * by what is in force now, with the time of this claim, and says so. */
export function recordClaimFacts(
  tx: Queries,
  {
    workId,
    attempt,
    hostId,
    boot,
    nowMs,
    unkept,
  }: {
    readonly workId: string;
    readonly attempt: number;
    readonly hostId: string;
    readonly boot: string;
    readonly nowMs: number;
    readonly unkept: UnkeptPackages;
  },
  { hubDigest, rules }: HubAtClaim,
) {
  const { facts, repositories } = itemAtClaim(tx, workId, rules);
  const body = {
    version: 1,
    ...(hubDigest === undefined ? {} : { hubDigest }),
    ...facts,
  };
  const stored = (kept: object) =>
    unkept.has(hostId, boot)
      ? canonicalJson(kept)
      : withPackages(hostId, boot, kept);
  tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES ('work',${CLAIM_FACTS},${workId},${attempt},${canonicalJson(repositories)},${nowMs},
      ${stored(body)})
    ON CONFLICT(p,family,entity,revision) DO UPDATE SET binding=excluded.binding,
      occurred_ms=excluded.occurred_ms,body=${stored({ ...body, replaced: true })}`);
}
