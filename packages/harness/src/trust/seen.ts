// Scope: what this machine has seen of Jig's keys and withdrawals, kept in
// `trust.json` beside the installation record (plugin/RECORDS.md). It holds
// the first two keys and every signed line as it was read, so what counts is
// worked out again from the first key at each reading. A line goes only when it
// can never count again: a channel that shows fewer is an old copy, and a
// machine forgets nothing else.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DIGEST } from "../digest.ts";
import { harnessDir, type InstallationRecord } from "../record.ts";
import { declined, ok, type Outcome, type Refusal } from "../refusal.ts";
import {
  listOf,
  literal,
  oneOf,
  open,
  parseJson,
  type Read,
  text,
  whole,
} from "../shape.ts";
import { writeDurably } from "../switch/durable.ts";
import { type Caller, withTrusted } from "../trusted-file.ts";
import {
  isInForce,
  type KeyPair,
  type NamedRelease,
  signerOf,
  type Trust,
  trustFrom,
  type Withdrawal,
  withdrawalsIn,
  withdrawnProblem,
} from "./keys.ts";

const SCHEMA = "jig-release-trust/v1";
/** The release channels a machine can follow. */
export const CHANNELS = ["stable", "latest"] as const;
export type Channel = (typeof CHANNELS)[number];

/** Far above what every line of both channel files can come to. */
const FILE_MAX = 64 * 1024 * 1024;
const LINES_MAX = 100_000;
/** How long a machine may be without a successful check before `jig` says so. */
const STALE_MS = 14 * 24 * 60 * 60_000;
/** A check that lies further ahead than this was written by a clock that was wrong. */
const AHEAD_MS = 24 * 60 * 60_000;

const KEY = text(/^[A-Za-z0-9+/=]{1,512}$/);
const LINE = text(/^[^\n]{2,1048576}\n$/);
const LINES = listOf(LINE, 0, LINES_MAX);
const NEWEST = open({ sequence: whole(1), digest: text(DIGEST) });

const SEEN = open(
  {
    schema: literal(SCHEMA),
    channel: oneOf(CHANNELS),
    first: open({ mainKey: KEY, spareKey: KEY }),
    keyChanges: LINES,
    withdrawals: LINES,
    /** The newest list read on each channel since the last key change. */
    newest: open({}, { stable: NEWEST, latest: NEWEST }),
  },
  /** When the channel last answered with everything this machine knew. */
  { checkedAtMs: whole(0) },
);
export type Seen = Omit<Read<typeof SEEN>, "schema">;

/** What was seen, and what it comes to. */
export interface Known {
  readonly seen: Seen;
  readonly trust: Trust;
  readonly withdrawals: readonly Withdrawal[];
}

/** The file that keeps it. */
export const trustPath = (home: string): string =>
  join(harnessDir(home), "trust.json");

/** What `seen` comes to, from the first two keys on. */
function knownFrom(seen: Seen): Outcome<Known> {
  const trust = trustFrom(seen.first, seen.keyChanges);
  if (!trust.ok) return trust;
  const withdrawals = withdrawalsIn(trust.value, seen.withdrawals);
  return withdrawals.ok
    ? ok({ seen, trust: trust.value, withdrawals: withdrawals.value })
    : withdrawals;
}

/** A machine's knowledge on its first day. */
export const firstDay = (first: KeyPair, channel: Channel): Outcome<Known> =>
  knownFrom({ channel, first, keyChanges: [], withdrawals: [], newest: {} });

const startOver = (path: string): string =>
  `it is never made anew by itself, since that would forget withdrawn keys and releases. To start over, run jig uninstall --machine --yes and install jig again (${path})`;

/**
 * What the machine knows, or undefined when it follows no channel: a build
 * from a checkout, whose one key was made on this machine. The record says how
 * many key changes must be there, so a lost or an older file is found out.
 */
export function readKnown(
  home: string,
  caller: Caller,
  record: Pick<InstallationRecord, "keyChanges"> | undefined,
): Outcome<Known | undefined> {
  const path = trustPath(home);
  const least = record?.keyChanges;
  if (!existsSync(path))
    return least === undefined
      ? ok(undefined)
      : declined(
          `what this machine knows of Jig's keys is gone; ${startOver(path)}`,
        );
  const what = "what this machine knows of Jig's keys";
  const body = withTrusted(path, what, caller, (fd, stat) =>
    stat.size > FILE_MAX ? undefined : readFileSync(fd, "utf8"),
  );
  if (!body.ok) return body;
  const parsed = parseJson(body.value ?? "", SEEN, "trust");
  if (!parsed.ok)
    return declined(`${what} is not valid at ${parsed.at}; ${startOver(path)}`);
  const { schema: _schema, ...seen } = parsed.value;
  const known = knownFrom(seen);
  if (!known.ok)
    return declined(
      `${what} does not hold (${known.reason}); ${startOver(path)}`,
    );
  return seen.keyChanges.length < (least ?? 0)
    ? declined(
        `${what} is older than the installation: it has ${seen.keyChanges.length} key changes, and ${least} were followed; ${startOver(path)}`,
      )
    : known;
}

const fileOf = (seen: Seen): string =>
  `${JSON.stringify({ schema: SCHEMA, ...seen }, null, 2)}\n`;

/** Whether the file would still be read, with room for the newest lists and the time of a check. */
const fits = (seen: Seen): boolean =>
  seen.withdrawals.length <= LINES_MAX &&
  seen.keyChanges.length <= LINES_MAX &&
  Buffer.byteLength(fileOf(seen)) <= FILE_MAX - 4096;

/** Keeps `seen`. The caller holds the install lock. */
export const writeSeen = (home: string, seen: Seen): void =>
  writeDurably(trustPath(home), fileOf(seen));

/** Both files as somebody published or carried them, line by line. */
export interface Published {
  readonly keyChanges: readonly string[];
  readonly withdrawals: readonly string[];
}

/** Why the key changes offered do not go on from the ones this machine has, or the longer of the two. */
function keyChangesFrom(
  seen: Seen,
  offered: readonly string[],
  source: "channel" | "folder",
): Outcome<readonly string[]> {
  const has = seen.keyChanges;
  const valid = trustFrom(seen.first, offered);
  if (!valid.ok) return valid;
  const other = offered.findIndex(
    (line, at) => at < has.length && line !== has[at],
  );
  if (other >= 0)
    return declined(
      `there are two different key changes with the number ${other + 1}, both signed with the spare key, so that key may be in other hands. This machine stays with the one it saw first and takes no other. Ask Jig's maintainers before you do anything else`,
    );
  if (offered.length < has.length && source === "channel")
    return declined(
      `the channel shows ${offered.length} key changes and this machine has seen ${has.length}, so it is an old copy`,
    );
  return ok(offered.length > has.length ? offered : has);
}

/**
 * Adds what was published to what the machine has seen, or says why it does
 * not fit. A channel has to show everything that still counts; a folder carried
 * by hand may be older. A withdrawal that no longer counts is not kept, since
 * no key comes back: whoever holds a withdrawn key could fill the file for good.
 */
export function learn(
  { seen }: Known,
  published: Published,
  source: "channel" | "folder",
): Outcome<Known> {
  const keyChanges = keyChangesFrom(seen, published.keyChanges, source);
  if (!keyChanges.ok) return keyChanges;
  const isChanged = keyChanges.value.length > seen.keyChanges.length;
  const offered = new Set(published.withdrawals);
  const had = new Set(seen.withdrawals);
  const all = knownFrom({
    ...seen,
    keyChanges: keyChanges.value,
    withdrawals: [
      ...seen.withdrawals,
      ...published.withdrawals.filter((line) => !had.has(line)),
    ],
    // Whoever stole the earlier key may have pushed these numbers up.
    newest: isChanged ? {} : seen.newest,
  });
  if (!all.ok) return all;
  const { trust } = all.value;
  const withdrawals = all.value.withdrawals.filter((notice) =>
    isInForce(trust, notice),
  );
  const next: Known = {
    trust,
    withdrawals,
    seen: {
      ...all.value.seen,
      withdrawals: withdrawals.map(({ line }) => line),
    },
  };
  if (offered.size < published.withdrawals.length)
    return declined("a withdrawal stands twice in one file");
  const missing = withdrawals.filter(({ line }) => !offered.has(line)).length;
  if (missing > 0 && source === "channel")
    return declined(
      `the channel leaves out ${missing} withdrawal${missing === 1 ? "" : "s"} that this machine has seen, so it is an old copy`,
    );
  return fits(next.seen)
    ? ok(next)
    : declined(
        "there are more key changes and withdrawals than this machine can keep",
      );
}

/** Why `list`, the newest of `channel`, is older than what this machine has read there. */
export function newestProblem(
  { seen }: Known,
  channel: Channel,
  list: NamedRelease,
): Refusal | undefined {
  const before = seen.newest[channel];
  if (before === undefined || list.sequence > before.sequence) return undefined;
  if (list.sequence < before.sequence)
    return declined(
      `the channel ${channel} names release ${list.sequence} as its newest, and this machine has seen release ${before.sequence} there, so it is an older list`,
    );
  return list.digest === before.digest
    ? undefined
    : declined(
        `there are two different lists with the release number ${list.sequence}, so one of them may be forged`,
      );
}

/** What the machine knows, after a check that succeeded at `nowMs`. */
export const checked = (
  { seen, ...rest }: Known,
  nowMs: number,
  newest?: { readonly channel: Channel; readonly list: NamedRelease },
): Known => ({
  ...rest,
  seen: {
    ...seen,
    checkedAtMs: nowMs,
    newest:
      newest === undefined
        ? seen.newest
        : { ...seen.newest, [newest.channel]: newest.list },
  },
});

/** What is wrong with a release that is or was installed here, as far as this machine knows. */
export function countsProblem(
  { trust, withdrawals }: Known,
  release: NamedRelease & { readonly keyId: string },
): Refusal | undefined {
  const signer = signerOf(trust, release);
  return signer.ok ? withdrawnProblem(trust, withdrawals, release) : signer;
}

/** What to tell a person whose machine has not heard of withdrawals for a while, or undefined. It blocks nothing. */
export function contactWarning(
  { seen: { checkedAtMs, channel } }: Known,
  nowMs: number,
): string | undefined {
  const advice = `jig may not know of withdrawn releases. Run jig upgrade, or jig doctor, with a network`;
  if (checkedAtMs === undefined)
    return `this machine has never read the channel ${channel}, so ${advice}`;
  const age = nowMs - checkedAtMs;
  if (age < -AHEAD_MS)
    return `the last check for withdrawn releases lies in the future, so the clock was or is wrong, and ${advice}`;
  return age > STALE_MS
    ? `the last successful check for withdrawn releases was ${Math.floor(age / (24 * 60 * 60_000))} days ago, so ${advice}`
    : undefined;
}
