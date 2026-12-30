// Scope: what was in force when an attempt was claimed. The labels of an item,
// a host's packages and the Hub's own are overwritten where they stand. So the
// claim copies the item and the Hub in its own decision. A hello adds what its
// process runs, and the claim names the one that was in force. A field that
// nobody stated is left out: unknown is never written as none or as zero.
import { PLATFORMS, TOOL_IDS } from "@jig/protocol/agent-tools";
import type { InstalledPackages } from "@jig/protocol/rolling-upgrade-host";
import { sql } from "drizzle-orm/sql";
import { type ClaimRules, itemAtClaim } from "./claim-item.ts";
import { first, type Queries } from "./connection.ts";
import { canonicalJson } from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";

/** Its binding lists the repository of the item, or none that is known. */
export const CLAIM_FACTS = "claim-facts";
/** What each process of a host said it runs, in the directory, bound to its
 * boot. `rollout_inventory` holds the newest alone, and only in a rollout. */
export const HOST_PACKAGES = "host-packages";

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
 * there are none. */
export function forgetHostPackages(
  tx: Queries,
  hostId: string,
  boot: string,
): boolean {
  return (
    tx.all(sql`UPDATE event_record SET binding='' WHERE p='directory'
      AND family=${HOST_PACKAGES} AND entity=${hostId} AND binding=${boot}
      RETURNING revision`).length > 0
  );
}

/** The newest word of each host on its packages, and whether the database
 * refused it whole: neither could it be kept, nor could the older ones be taken
 * out of use. Then only this Hub knows that they are out of date. */
function newestWords() {
  let turns = 0;
  const words = new Map<
    string,
    {
      readonly boot: string;
      readonly turn: number;
      readonly isRefused: boolean;
    }
  >();
  const inDoubt = new Map<object, { hostId: string; boot: string }>();
  return {
    /** A word that is being refused. It counts from inside its decision, for a
     * claim may be decided before the hello knows that it was let in. */
    doubt: (hello: object, hostId: string, boot: string) =>
      inDoubt.set(hello, { hostId, boot }),
    settled: (hello: object) => inDoubt.delete(hello),
    /** The turn of a hello, taken while it holds the directory. */
    turn: () => ++turns,
    /** Hellos can end in another order than the one they were decided in. */
    heard(hostId: string, boot: string, turn: number, isRefused: boolean) {
      if (turn > (words.get(hostId)?.turn ?? 0))
        words.set(hostId, { boot, turn, isRefused });
    },
    isRefused(hostId: string, boot: string) {
      const word = words.get(hostId);
      return (
        (word?.boot === boot && word.isRefused) ||
        [...inDoubt.values()].some(
          (hello) => hello.hostId === hostId && hello.boot === boot,
        )
      );
    },
  };
}
type PackageWords = ReturnType<typeof newestWords>;
const wordsByHub = new WeakMap<RecoveryMutation, PackageWords>();

/** What the Hub that decides through `mutate` has heard. */
export function packageWords(mutate: RecoveryMutation): PackageWords {
  const known = wordsByHub.get(mutate) ?? newestWords();
  wordsByHub.set(mutate, known);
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
    words,
  }: {
    readonly workId: string;
    readonly attempt: number;
    readonly hostId: string;
    readonly boot: string;
    readonly nowMs: number;
    readonly words: PackageWords;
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
    words.isRefused(hostId, boot)
      ? canonicalJson(kept)
      : withPackages(hostId, boot, kept);
  tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES ('work',${CLAIM_FACTS},${workId},${attempt},${canonicalJson(repositories)},${nowMs},
      ${stored(body)})
    ON CONFLICT(p,family,entity,revision) DO UPDATE SET binding=excluded.binding,
      occurred_ms=excluded.occurred_ms,body=${stored({ ...body, replaced: true })}`);
}
