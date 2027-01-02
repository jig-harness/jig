// Scope: which release list an install believes. A machine that follows a
// channel holds it to the keys that count and to the withdrawals it has seen,
// those beside the release included; one that was set up from a checkout holds
// it to its one key.
import { resolve } from "node:path";
import { digestOf } from "../digest.ts";
import type { InstallRequest } from "../install-args.ts";
import { readRecord } from "../installed.ts";
import {
  claimOf,
  readManifest,
  type ReleaseManifest,
  type TrustedKey,
  trustedKey,
} from "../manifest.ts";
import {
  type InstallationRecord,
  type InstalledSet,
  recordPath,
} from "../record.ts";
import { declined, ok, type Outcome, type Refusal } from "../refusal.ts";
import type { Caller } from "../trusted-file.ts";
import { publishedIn } from "./channel.ts";
import { type NamedRelease, signerOf, withdrawnProblem } from "./keys.ts";
import { readKey } from "./key-file.ts";
import { keep, remember } from "./remember.ts";
import { now } from "../time.ts";
import {
  checked,
  countsProblem,
  firstDay,
  type Known,
  learn,
  readKnown,
} from "./seen.ts";

interface Here {
  readonly home: string;
  readonly caller: Caller;
}

/** The installation record as far as it can be read. The install refuses one that cannot, by name. */
function recordHere({ home, caller }: Here): InstallationRecord | undefined {
  const record = readRecord(recordPath(home), caller);
  return record.ok ? record.value : undefined;
}

/** What the lines beside the release add to what is known. */
function withFolder(
  known: Known | undefined,
  release: string,
): Outcome<Known | undefined> {
  if (known === undefined) return ok(undefined);
  const beside = publishedIn(resolve(release));
  return beside.ok ? learn(known, beside.value, "folder") : beside;
}

/** What a machine without a list of its own knows: the two keys it is given, or nothing when it follows no channel. */
function knownAtFirst(
  { follow }: InstallRequest,
  key: TrustedKey,
  isInstalled: boolean,
): Outcome<Known | undefined> {
  if (follow === undefined) return ok(undefined);
  if (isInstalled)
    return declined(
      "this installation trusts a key that was made elsewhere and follows no channel. To follow one, run jig uninstall --machine --yes first",
    );
  const spare = readKey(follow.spare, "the spare key");
  if (!spare.ok) return spare;
  const first = firstDay(
    { mainKey: key.text, spareKey: spare.value.text },
    follow.channel,
  );
  return first.ok && follow.isFresh ? ok(checked(first.value, now())) : first;
}

/** What is known before this install: what this machine saw before, or on its first day the two keys it is given. */
function knownBefore(
  request: InstallRequest,
  key: TrustedKey,
  at: Here,
): Outcome<Known | undefined> {
  const { follow } = request;
  const record = recordHere(at);
  const stored = readKnown(at.home, at.caller, record);
  if (!stored.ok) return stored;
  if (stored.value === undefined)
    return knownAtFirst(request, key, record !== undefined);
  const spare =
    follow === undefined ? undefined : readKey(follow.spare, "the spare key");
  if (spare?.ok === false) return spare;
  const { seen, trust } = stored.value;
  return trust.everKnown.has(key.id) &&
    (spare === undefined || spare.value.text === seen.first.spareKey)
    ? stored
    : declined(
        "this machine has trusted other keys since its first install, and only a key change replaces them. To start over, run jig uninstall --machine --yes first",
      );
}

/**
 * What this machine knows of Jig's keys with what stands beside the release,
 * or undefined when it follows no channel.
 */
export function knownFor(
  request: InstallRequest,
  key: TrustedKey,
  at: Here,
): Outcome<Known | undefined> {
  const before = knownBefore(request, key, at);
  return before.ok ? withFolder(before.value, request.release) : before;
}

/** A list with what names it. */
export interface SignedList {
  readonly bytes: Buffer;
  readonly manifest: ReleaseManifest;
  readonly key: TrustedKey;
  readonly release: NamedRelease;
}

/** The list in `bytes` when a key that counts signed it. Whether it was withdrawn is asked apart. */
export function signedList(
  bytes: Buffer,
  { trust }: Pick<Known, "trust">,
): Outcome<SignedList> {
  const claimed = claimOf(bytes);
  if (!claimed.ok) return { ...claimed, isOfAnother: true };
  const { sequence, keyId } = claimed.value;
  const release = { sequence, digest: digestOf(bytes) };
  const signer = signerOf(trust, { ...release, keyId });
  if (!signer.ok) return signer;
  const manifest = readManifest(bytes, signer.value);
  return manifest.ok
    ? ok({ bytes, manifest: manifest.value, key: signer.value, release })
    : { ...manifest, isOfAnother: true };
}

/** The list in `bytes` when it may be installed, and the key that signed it. */
export function believedList(
  bytes: Buffer,
  key: TrustedKey,
  known: Known | undefined,
): Outcome<Pick<SignedList, "manifest" | "key">> {
  if (known === undefined) {
    const manifest = readManifest(bytes, key);
    return manifest.ok ? ok({ manifest: manifest.value, key }) : manifest;
  }
  const list = signedList(bytes, known);
  if (!list.ok) return list;
  return (
    withdrawnProblem(known.trust, known.withdrawals, list.value.release) ?? list
  );
}

/**
 * What the machine knows now that nothing else installs. Another command may
 * have learnt more since the release was checked, so the release is held to
 * all of it once more. A machine that has a record keeps it here, before the
 * record changes; on the first day the install does.
 */
export function nowKnown(
  request: InstallRequest,
  {
    bytes,
    key,
    known,
  }: {
    readonly bytes: Buffer;
    readonly key: TrustedKey;
    readonly known: Known | undefined;
  },
  at: Here,
): Outcome<Known | undefined> {
  if (known === undefined) return ok(undefined);
  const stored = readKnown(at.home, at.caller, recordHere(at));
  if (!stored.ok) return stored;
  const after = withFolder(stored.value ?? known, request.release);
  if (!after.ok || after.value === undefined) return after;
  const believed = believedList(bytes, key, after.value);
  if (!believed.ok) return believed;
  if (stored.value !== undefined) keep(at.home, stored.value, after.value);
  return after;
}

/** Keeps what the lines beside a release say that was turned down: they may be the reason. */
export async function learnBeside(
  { release }: InstallRequest,
  at: Here,
): Promise<void> {
  const record = recordHere(at);
  const beside = publishedIn(resolve(release));
  if (
    record?.keyChanges === undefined ||
    !beside.ok ||
    beside.value.keyChanges.length + beside.value.withdrawals.length === 0
  )
    return;
  const kept = await remember({ ...at, record }, (known) =>
    learn(known, beside.value, "folder"),
  );
  if (!kept.ok) process.stderr.write(`jig: ${kept.reason}\n`);
}

/** The id of the key that signed what an installation has in force or kept. */
export function keyIdOf(text: string): Outcome<string> {
  const key = trustedKey(text);
  return key.ok ? ok(key.value.id) : key;
}

/** Why an installed set does not count any more: its key or the release itself was withdrawn. */
export function uncounted(
  known: Known,
  {
    sequence,
    manifest: { digest },
  }: Pick<InstalledSet, "sequence" | "manifest">,
  key: string,
): Refusal | undefined {
  const signer = keyIdOf(key);
  return signer.ok
    ? countsProblem(known, { sequence, digest, keyId: signer.value })
    : signer;
}

/**
 * Why release `sequence` does not follow the one in force. Whoever stole a key
 * may have signed the one in force with a number that no true release reaches.
 * The forged program would be the one to judge its successor, so such a machine
 * is not repaired from here: it is set up anew (design/releases.md, "Two keys").
 */
export function notNewer(
  sequence: number,
  before: InstallationRecord,
  known: Known | undefined,
): Refusal {
  const not = `release ${sequence} is not newer than the installed release ${before.sequence}`;
  const keyId = keyIdOf(before.trustedKey);
  const signer =
    known === undefined || !keyId.ok
      ? undefined
      : signerOf(known.trust, {
          sequence: before.sequence,
          digest: before.manifest.digest,
          keyId: keyId.value,
        });
  return declined(
    signer === undefined || signer.ok
      ? `${not}. Only jig rollback returns to an earlier one`
      : `${not}, which is signed with a withdrawn key and may be forged. Trust nothing on this machine that it could reach. Set the machine up anew, and only then install jig on it`,
  );
}
