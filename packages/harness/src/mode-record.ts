// Scope: one repository's record in its owner's mode registry, read exactly
// as the registry writes it: one line of JSON with a fixed key order and a
// final newline. Anything else is a corrupt record, which proves nothing.
import { type Outcome, ok, refuse } from "./refusal.ts";
import {
  closed,
  literal,
  oneOf,
  parseJson,
  type Reader,
  text,
  that,
  whole,
} from "./shape.ts";

/** An identity in the registry: no path separator, no `..` and no control character. */
const id = text(/^(?!.*\.\.)[^\p{Cc}/\\]{1,256}$/u);
const orNull =
  <T>(reader: Reader<T>): Reader<T | null> =>
  (value, at) =>
    value === null ? { ok: true, value } : reader(value, at);

const RECORD = closed(
  {
    schemaVersion: literal(1),
    mode: oneOf(["managed", "unmanaged"]),
    pinnedInstanceId: orNull(id),
    authorityGeneration: whole(0),
    updatedAtMs: whole(0),
    priorDigest: orNull(text(/^[0-9a-f]{64}$/)),
  },
  {
    drainedRemoval: closed({ authorizedBy: id, drainedAtMs: whole(0) }),
  },
);

export type Mode = "managed" | "unmanaged";

const isRepositoryId = that(
  (value): value is string =>
    typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value),
);

/** Where the registry keeps a repository's record, by the forge's own number for it. */
export function recordPathOf(repositoryId: number): Outcome<string> {
  const read = isRepositoryId(String(repositoryId), "id");
  return read.ok
    ? ok(`repos/${read.value}.json`)
    : refuse("authority-unverified", "the forge gave the repository no number");
}

const corrupt = refuse(
  "authority-unverified",
  "the registry's record of this repository is corrupt",
);

/** The mode the record in `body` declares. */
export function modeOf(body: string): Outcome<Mode> {
  const parsed = parseJson(body, RECORD, "record");
  if (!parsed.ok) return corrupt;
  const record = parsed.value;
  const isManaged = record.mode === "managed";
  const isConsistent =
    isManaged === (record.pinnedInstanceId !== null) &&
    !(isManaged && record.drainedRemoval !== undefined);
  // The reader returns the keys in the registry's own order, so a record that
  // is written any other way does not compare equal.
  return isConsistent && `${JSON.stringify(record)}\n` === body
    ? ok(record.mode)
    : corrupt;
}
