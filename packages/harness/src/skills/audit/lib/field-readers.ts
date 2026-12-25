/**
 * Who reads a configuration field: the rule for a schema entry's `read_by` and
 * `retired_reader`, and the finding for a field that nothing reads any more.
 */
import { isStringArray } from "../../../../../../plugin/shared/guards.ts";
import type { Finding } from "./schema.ts";

/** What is wrong with the readers a schema entry names, or null. */
export function readerProblem(entry: {
  read_by?: unknown;
  retired_reader?: unknown;
}): string | null {
  const { read_by: readers, retired_reader: retired } = entry;
  if (!isStringArray(readers) || readers.some((name) => name.trim() === ""))
    return "read_by must name the skills that read it";
  if (retired === undefined)
    return readers.length > 0
      ? null
      : "read_by must name the skills that read it";
  if (typeof retired !== "string" || !/^v\d+\.\d+\.\d+$/.test(retired))
    return "retired_reader must be a release such as v1.2.0";
  return readers.length === 0
    ? null
    : "read_by must be empty beside retired_reader";
}

/** The warning for a value set in a field whose last reader is retired. */
export function noEffectFindings(
  { path, retired_reader: retired }: { path: string; retired_reader?: string },
  value: unknown,
): Finding[] {
  if (retired === undefined || value === null) return [];
  return [
    {
      id: `no-effect:${path}`,
      severity: "warning",
      message: `${path} has no effect: nothing in this release reads it, on the hosted Hub or elsewhere (release ${retired}'s dispatcher was the last reader); remove it unless a host still runs that release`,
    },
  ];
}
