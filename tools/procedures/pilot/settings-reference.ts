/**
 * The `configuration_reference` reader: what the reference says, at the head
 * of a change, of every mapped setting the change covers. Each entry is given
 * as it is written, so a person or a judge can weigh the wording, beside what
 * fixed rules read in it (settings-entry.ts).
 *
 * The base is read only to tell which settings are covered. None of its text
 * is in the facts: the reference and the code are compared at one revision.
 */
import type { EvidenceReader, ReaderResult } from "../readers.ts";
import { readEntry } from "./settings-entry.ts";
import {
  coveredSettings,
  type MappedSetting,
  NOT_COVERED,
  SETTING_MAP,
  textAt,
} from "./settings-map.ts";

/** The most characters of one entry: room for a long one to grow, while the entries of every mapped setting still fit in one request. */
const MOST_TEXT = 4_000;

const unavailable = (gap: string): ReaderResult => ({
  coverage: "unavailable",
  gap,
});

/** The reader of the entries of the settings of `map` that `inScope` picks, the covered ones unless it says otherwise. */
export function configurationReferenceReader(
  map: readonly MappedSetting[] = SETTING_MAP,
  inScope: typeof coveredSettings = coveredSettings,
): EvidenceReader {
  return {
    name: "configuration_reference",
    version: "1",
    async read(history) {
      const covered = await inScope(history, map);
      if (!covered.ok) return unavailable(covered.failure.reason);
      if (covered.value.length === 0) return unavailable(NOT_COVERED);
      const settings: object[] = [];
      const cut: string[] = [];
      for (const { name, reference } of covered.value) {
        const { file } = reference;
        const at = await textAt(history, "head", file);
        if (!at.ok) return unavailable(at.failure.reason);
        if (at.value === null)
          return unavailable(`${file} is not there at the head`);
        const { text, ...stated } = readEntry(at.value, reference.entry);
        const kept = text?.slice(0, MOST_TEXT).toWellFormed() ?? null;
        if (kept !== text) cut.push(name);
        settings.push({ setting: name, file, text: kept, ...stated });
      }
      const gap = `the entry of ${cut.join(", ")} is cut at ${MOST_TEXT} characters`;
      return cut.length === 0
        ? { coverage: "complete", facts: { settings } }
        : { coverage: "partial", facts: { settings }, gap };
    },
  };
}
