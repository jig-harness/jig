/** When a pull request read also reads its details, and what that read keeps. */
import { sha256 } from "./sha256.ts";
import { pullOwnFields } from "./world-facts.ts";
import type { FactWrite, HeldTarget } from "./world-operations.ts";

/**
 * The longest a pull request's details stand on unchanged REST observations.
 * Resolving a thread or linking an issue from the issue's side moves none of
 * them, so a lost webhook is repaired by the next read past this age.
 */
export const DETAILS_MAX_AGE_MS = 6 * 60 * 60_000;

/** Fingerprint the REST observations on which the last thread inventory was based. */
function restFingerprint(resources: readonly unknown[]): string {
  return sha256(JSON.stringify(resources));
}

/**
 * The fingerprint of the REST observations a thread inventory rests on: the
 * pull request's own fields and every resource read but the changed files,
 * which no thread reads and whose patches would only lengthen the
 * fingerprint's input.
 */
export function threadInventory(
  body: unknown,
  items: Readonly<Record<string, unknown[]>>,
): string {
  return restFingerprint([
    pullOwnFields(body),
    Object.fromEntries(
      Object.entries(items).filter(([key]) => key !== "files"),
    ),
  ]);
}

/**
 * Whether a pull request read also reads its details (its review threads
 * and the issues it closes). An active one always does: resolving a thread
 * does not necessarily alter a REST resource. Every other one does when its
 * last read is held as incomplete, when the copy holds no thread inventory
 * yet or holds one for other observations than `inventory` (as after a
 * review or a comment lands), and when the details were last read
 * `DETAILS_MAX_AGE_MS` or longer ago. Otherwise the same observations, as
 * after a push elsewhere in the repository, read none.
 */
export function wantsDetails(
  held: HeldTarget | null | undefined,
  read: {
    readonly active: boolean;
    readonly incomplete: boolean;
    readonly inventory: string;
    readonly at: number;
  },
): boolean {
  const last = held?.facts.threadInventory;
  return (
    read.active ||
    read.incomplete ||
    last?.value !== read.inventory ||
    last.confirmedAt === null ||
    read.at - last.confirmedAt >= DETAILS_MAX_AGE_MS
  );
}

/**
 * What a details read adds beside the threads: the fingerprint of the REST
 * observations its thread inventory was based on, and for an active one the
 * review comments' fingerprint, which moves with them, whatever else moved
 * in the same read (they have no facts of their own; only an active read
 * lists them, so `comments` is null for any other).
 */
export function inventoryFacts(
  inventory: string,
  comments: readonly unknown[] | null,
  version: number,
): FactWrite[] {
  return [
    ...(comments === null
      ? []
      : [
          {
            fact: "reviewComments",
            value: restFingerprint(comments),
            version,
          },
        ]),
    { fact: "threadInventory", value: inventory, version },
  ];
}
