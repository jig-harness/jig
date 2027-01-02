// Scope: the one line that a person gets when this machine has not read its
// channel for long. It blocks nothing, and a file that cannot be read is left
// for the commands that need it to report.
import { readRecord } from "../installed.ts";
import { recordPath } from "../record.ts";
import { now } from "../time.ts";
import type { Caller } from "../trusted-file.ts";
import { contactWarning, readKnown } from "./seen.ts";

export function warnOfSilence({
  home,
  caller,
}: {
  readonly home: string;
  readonly caller: Caller;
}): void {
  const record = readRecord(recordPath(home), caller);
  if (!record.ok) return;
  const known = readKnown(home, caller, record.value);
  if (!known.ok || known.value === undefined) return;
  const warning = contactWarning(known.value, now());
  if (warning !== undefined) process.stderr.write(`jig: ${warning}\n`);
}
