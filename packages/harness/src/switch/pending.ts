// Scope: the record of a change under way (`upgrade.json` beside the
// installation record). It is on the disk before the switch, so whoever comes
// next can finish the change or take it back (plugin/RECORDS.md). What is in
// force is always read from the installation record. This one says which set
// was kept, how far the change came and until when it may take.
//
// A later release may add fields and phases. A field that is not known here
// is passed over, and a phase that is not known counts as not checked.
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DIGEST } from "../digest.ts";
import { harnessDir, recordPath } from "../record.ts";
import { incompatible, ok, type Outcome } from "../refusal.ts";
import {
  literal,
  oneOf,
  open,
  parseJson,
  type Read,
  text,
  that,
  whole,
} from "../shape.ts";
import { type Caller, readTrusted } from "../trusted-file.ts";
import { removeDurably, writeDurably } from "./durable.ts";

const PENDING_SCHEMA = "jig-upgrade/v1";

/** How long a change may take until the kept set returns. */
export const DEADLINE_MS = 30 * 60_000;

const path = that(
  (value): value is string =>
    typeof value === "string" && value.length <= 4096 && isAbsolute(value),
);

const PENDING = open(
  {
    schema: literal(PENDING_SCHEMA),
    action: oneOf(["upgrade", "back"]),
    /** The set the change leads to. */
    goal: open({ sequence: whole(1), manifest: text(DIGEST) }),
    /** The set to return to: its program makes the repair, and its record is put back as it was. */
    kept: open({
      sequence: whole(1),
      manifest: text(DIGEST),
      program: path,
      digest: text(DIGEST),
      record: text(/^[\s\S]{2,1000000}$/),
    }),
    /** `prepared`, `switched` or `checked`. */
    phase: text(/^[a-z][a-z-]{0,31}$/),
    startedAtMs: whole(0),
    deadlineAtMs: whole(0),
  },
  {
    /** The Bun the `jig` command is to be written with. */
    bun: path,
    /** Each agent tool is still to be asked to update its own copy of the plugin. */
    updatesTools: that((value): value is true => value === true),
  },
);
export type Pending = Read<typeof PENDING>;

export const pendingPath = (home: string): string =>
  join(harnessDir(home), "upgrade.json");

/** How a person puts a whole release in force when nothing starts any more: the settings come from the record. */
export const wayOut = (home: string): string =>
  `Run the jig that ${recordPath(home)} names under \`harness\` with \`upgrade --release <folder>\``;

/** The change under way, or undefined when there is none. */
export function readPending(
  home: string,
  caller: Caller,
): Outcome<Pending | undefined> {
  const file = pendingPath(home);
  if (!existsSync(file)) return ok(undefined);
  const bytes = readTrusted(file, "the record of the upgrade", caller);
  // The process that made the change may have removed it since.
  if (!bytes.ok) return existsSync(file) ? bytes : ok(undefined);
  const parsed = parseJson(bytes.value.toString("utf8"), PENDING, "upgrade");
  return parsed.ok
    ? ok(parsed.value)
    : incompatible(
        `the record of the upgrade ${file} is not in the form this jig reads (${parsed.at}), so it is left alone; the jig that wrote it finishes the upgrade`,
      );
}

export const writePending = (home: string, pending: Omit<Pending, "schema">) =>
  writeDurably(
    pendingPath(home),
    `${JSON.stringify({ schema: PENDING_SCHEMA, ...pending }, null, 2)}\n`,
  );

export const removePending = (home: string): void =>
  removeDurably(pendingPath(home));

/** What is left of the time of a change: none after its deadline, and none when the clock stands before its start. */
export const remainingMs = (
  { startedAtMs, deadlineAtMs }: Pending,
  nowMs: number,
): number =>
  nowMs < startedAtMs
    ? 0
    : Math.max(0, Math.min(deadlineAtMs - nowMs, DEADLINE_MS));
