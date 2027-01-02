// Scope: asking a channel what is new: first the withdrawals and every key
// change, then a list. What was learnt is kept in any case. The time of the
// check is kept only when the channel showed everything this machine knew and,
// where a list was asked for, that list is signed and not older than before.
import { declined, ok, type Outcome } from "../refusal.ts";
import { now } from "../time.ts";
import { type SignedList, signedList } from "./believe.ts";
import { newestList, numberedList, publishedOn } from "./channel.ts";
import { withdrawnProblem } from "./keys.ts";
import { type Knower, remember } from "./remember.ts";
import {
  type Channel,
  checked,
  type Known,
  learn,
  newestProblem,
} from "./seen.ts";

/** Which release is wanted: a number, or else the newest of the channel. */
export interface Wanted {
  readonly channel: Channel;
  readonly sequence?: number | undefined;
}

/** Reads the withdrawals and the key changes of `channel` and keeps what is new. */
async function learnFrom(
  channel: Channel,
  at: Knower,
): Promise<Outcome<Known>> {
  const published = await publishedOn(channel);
  if (!published.ok) return published;
  return remember(at, (known) => learn(known, published.value, "channel"));
}

/** Whether anything this machine has or may install was withdrawn, asked of its channel now. */
export async function checkWithdrawals(
  channel: Channel,
  at: Knower,
): Promise<Outcome<Known>> {
  const known = await learnFrom(channel, at);
  return known.ok ? remember(at, (each) => ok(checked(each, now()))) : known;
}

/** The signed list of the release that is wanted, when nothing this machine knows speaks against it. */
export async function wantedList(
  { channel, sequence }: Wanted,
  at: Knower,
): Promise<Outcome<SignedList>> {
  const bytes = await (sequence === undefined
    ? newestList(channel)
    : numberedList(sequence));
  // Read after the list, so that a key change which came with it is seen, and
  // also without one: a notice counts whether or not a release can be had.
  const known = await learnFrom(channel, at);
  if (!known.ok) return known;
  if (!bytes.ok) return bytes;
  const list = signedList(bytes.value, known.value);
  if (!list.ok) return list;
  const { release } = list.value;
  if (sequence !== undefined && release.sequence !== sequence)
    return declined(
      `release ${sequence} was asked for, and the list published under that number is of release ${release.sequence}`,
    );
  const kept = await remember(at, (each) => {
    if (sequence !== undefined) return ok(checked(each, now()));
    return (
      newestProblem(each, channel, release) ??
      ok(checked(each, now(), { channel, list: release }))
    );
  });
  if (!kept.ok) return kept;
  return (
    withdrawnProblem(kept.value.trust, kept.value.withdrawals, release) ?? list
  );
}
