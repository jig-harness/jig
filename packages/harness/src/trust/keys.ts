// Scope: which keys count, and which releases. A machine trusts two keys from
// its first day, the main key and the spare. Every key change, signed by the
// spare in force before it, replaces both (design/releases.md, "Two keys").
// Everything here is worked out from the first two keys and the signed lines
// this machine has seen; nothing else is ever believed.
import { DIGEST } from "../digest.ts";
import { day, type TrustedKey, trustedKey } from "../manifest.ts";
import { declined, ok, type Outcome, type Refusal } from "../refusal.ts";
import {
  listOf,
  open,
  type Read,
  type Reader,
  text,
  that,
  whole,
} from "../shape.ts";
import { type Form, readSignedLine, type SignedLine } from "./signed-line.ts";

/** A release by its number and by the digest of its signed list. */
const RELEASE = open({ sequence: whole(1), digest: text(DIGEST) });
export type NamedRelease = Read<typeof RELEASE>;

/** What a person wrote, which is shown as it is: no character that moves, hides or ends text, and no pile of marks that covers other lines. */
const reason = that(
  (value): value is string =>
    typeof value === "string" &&
    value.trim() !== "" &&
    value.length <= 300 &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]|\p{M}{5}/u.test(value),
);

/** Releases, each number once. */
const releases =
  (least: number, most: number): Reader<readonly NamedRelease[]> =>
  (value, at) => {
    const read = listOf(RELEASE, least, most)(value, at);
    if (!read.ok) return read;
    const numbers = new Set(read.value.map(({ sequence }) => sequence));
    return numbers.size === read.value.length
      ? read
      : { ok: false, at: `${at} (a release twice)` };
  };

const KEY = text(/^[A-Za-z0-9+/=]{1,512}$/);

export const KEY_CHANGE = {
  family: "jig-key-change/v",
  field: "keyChange",
  what: "key change",
  body: open({
    number: whole(1),
    date: day,
    withdraws: text(DIGEST),
    mainKey: KEY,
    spareKey: KEY,
    releases: releases(0, 4096),
    reason,
  }),
} as const satisfies Form<unknown>;
type KeyChange = SignedLine<Read<typeof KEY_CHANGE.body>>;

export const WITHDRAWAL = {
  family: "jig-withdrawal/v",
  field: "withdrawal",
  what: "withdrawal",
  body: open({ date: day, releases: releases(1, 64), reason }),
} as const satisfies Form<unknown>;
export type Withdrawal = SignedLine<Read<typeof WITHDRAWAL.body>>;

/** The two keys as they are written down: base64 of each one's SPKI DER form. */
export interface KeyPair {
  readonly mainKey: string;
  readonly spareKey: string;
}

/** What the first two keys and every key change come to. */
export interface Trust {
  readonly main: TrustedKey;
  readonly spare: TrustedKey;
  /** Every key that ever counted, these two included, by its id. */
  readonly everKnown: ReadonlyMap<string, TrustedKey>;
  /** Those of them that were or are the main key: no other ever signed a release. */
  readonly everMain: ReadonlyMap<string, TrustedKey>;
  /** The releases signed with an earlier main key that still count. */
  readonly stillCount: readonly NamedRelease[];
  readonly changes: readonly KeyChange[];
}

function pairOf({
  mainKey,
  spareKey,
}: KeyPair): Outcome<{ main: TrustedKey; spare: TrustedKey }> {
  const main = trustedKey(mainKey);
  if (!main.ok) return main;
  const spare = trustedKey(spareKey);
  if (!spare.ok) return spare;
  return main.value.id === spare.value.id
    ? declined("the main key and the spare key are the same key")
    : ok({ main: main.value, spare: spare.value });
}

const withKeys = (
  known: ReadonlyMap<string, TrustedKey>,
  ...keys: readonly TrustedKey[]
): ReadonlyMap<string, TrustedKey> =>
  new Map([...known, ...keys.map((key) => [key.id, key] as const)]);

/** Who signed a line that the spare key did not. */
function signerProblem(trust: Trust, line: string): Refusal {
  const read = readSignedLine(line, KEY_CHANGE, (id) =>
    trust.everKnown.get(id),
  );
  if (!read.ok) return read;
  const { number } = read.value.body;
  return declined(
    read.value.keyId === trust.main.id
      ? `key change ${number} is signed with the main key, and only the spare key can sign one`
      : `key change ${number} is signed with a key that no longer counts`,
  );
}

/** One step along the chain. */
function follow(trust: Trust, line: string): Outcome<Trust> {
  const read = readSignedLine(line, KEY_CHANGE, (id) =>
    id === trust.spare.id ? trust.spare : undefined,
  );
  if (!read.ok) return signerProblemOr(trust, line, read);
  const { number, withdraws, mainKey, spareKey, releases } = read.value.body;
  const next = trust.changes.length + 1;
  if (number !== next)
    return declined(
      `key change ${next} is missing: key change ${number} stands in its place`,
    );
  if (withdraws !== trust.main.id)
    return declined(
      `key change ${number} withdraws another key than the main key`,
    );
  const pair = pairOf({ mainKey, spareKey });
  if (!pair.ok) return pair;
  const { main, spare } = pair.value;
  if (trust.everKnown.has(main.id) || trust.everKnown.has(spare.id))
    return declined(
      `key change ${number} brings back a key that was used before`,
    );
  return ok({
    main,
    spare,
    everKnown: withKeys(trust.everKnown, main, spare),
    everMain: withKeys(trust.everMain, main),
    stillCount: releases,
    changes: [...trust.changes, read.value],
  });
}

/** The more telling of two refusals: a line with a good signature of the wrong key says so. */
function signerProblemOr(trust: Trust, line: string, first: Refusal): Refusal {
  return first.reason.endsWith("signed by an unknown key")
    ? signerProblem(trust, line)
    : first;
}

/** Follows every key change from the first two keys on, in order. */
export function trustFrom(
  first: KeyPair,
  keyChanges: readonly string[],
): Outcome<Trust> {
  const pair = pairOf(first);
  if (!pair.ok) return pair;
  const { main, spare } = pair.value;
  let trust: Trust = {
    main,
    spare,
    everKnown: withKeys(new Map(), main, spare),
    everMain: withKeys(new Map(), main),
    stillCount: [],
    changes: [],
  };
  for (const line of keyChanges) {
    const next = follow(trust, line);
    if (!next.ok) return next;
    trust = next.value;
  }
  return ok(trust);
}

/** Every withdrawal in `lines`. One that a key signed which no longer counts is read, and says nothing. */
export function withdrawalsIn(
  trust: Trust,
  lines: readonly string[],
): Outcome<readonly Withdrawal[]> {
  const read = new Map<string, Withdrawal>();
  for (const line of lines) {
    const one = readSignedLine(line, WITHDRAWAL, (id) =>
      trust.everKnown.get(id),
    );
    if (!one.ok) return one;
    if (read.has(one.value.digest))
      return declined("a withdrawal stands twice in one file");
    read.set(one.value.digest, one.value);
  }
  return ok([...read.values()]);
}

/** Whether a withdrawal counts: one of the two keys in force signed it. */
export const isInForce = (
  { main, spare }: Pick<Trust, "main" | "spare">,
  { keyId }: Pick<Withdrawal, "keyId">,
): boolean => keyId === main.id || keyId === spare.id;

/**
 * Why `release` may not be installed, or `undefined`. The number decides, since
 * a thief of the main key can sign another list with the same one; the digest
 * tells which of them this is.
 */
export function withdrawnProblem(
  trust: Trust,
  withdrawals: readonly Withdrawal[],
  release: NamedRelease,
): Refusal | undefined {
  for (const notice of withdrawals.filter((each) => isInForce(trust, each)))
    for (const { sequence, digest } of notice.body.releases)
      if (sequence === release.sequence)
        return declined(
          `release ${sequence} was withdrawn on ${notice.body.date}: ${notice.body.reason}${digest === release.digest ? "" : ". This is another list under that number than the withdrawn one, so it may be forged. Delete it, take nothing more from where it came from, and report it in private: https://github.com/jig-harness/jig/security/advisories/new"}`,
        );
  return undefined;
}

/**
 * The key that a release's list must be signed with: the main key, or the
 * earlier key that signed it when the newest key change names that very list.
 */
export function signerOf(
  trust: Trust,
  { keyId, digest, sequence }: NamedRelease & { readonly keyId: string },
): Outcome<TrustedKey> {
  if (keyId === trust.main.id) return ok(trust.main);
  const key = trust.everMain.get(keyId);
  if (key === undefined)
    return declined(
      trust.everKnown.has(keyId)
        ? "the release is signed with the spare key, which signs no release"
        : "the release is signed by an unknown key, which this machine never trusted",
    );
  return trust.stillCount.some(
    (each) => each.digest === digest && each.sequence === sequence,
  )
    ? ok(key)
    : declined(
        `release ${sequence} is signed with a withdrawn key, and key change ${trust.changes.length} does not name it among the releases that still count`,
      );
}
