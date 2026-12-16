/** What the configuration reference says of the settings a change covers. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "../canonical.ts";
import type { ReaderResult } from "../readers.ts";
import { sanitizeValue } from "../sanitize.ts";
import { scratchRepo } from "../test-repo.ts";
import { type MappedSetting, SETTING_MAP } from "./settings-map.ts";
import { configurationReferenceReader } from "./settings-reference.ts";
import { settled } from "./test-pilot.ts";
import {
  caseInput,
  change,
  type Files,
  READER,
  READER_SOURCE,
  REFERENCE,
  reference,
  settingMap,
  withHistory,
} from "./test-settings.ts";

const MAP = settingMap();

function read(
  base: Files,
  head: Files,
  comparison = change(base, head),
  map: readonly MappedSetting[] = MAP,
): Promise<ReaderResult> {
  return withHistory(comparison, (history) =>
    configurationReferenceReader(map).read(history, caseInput(comparison)),
  );
}

const entry = (rows: Record<string, string | null>): Files => ({
  [REFERENCE]: reference(rows),
});

test("each covered entry is given as written at the head, with what it states", async () => {
  const base = entry({
    every: "`4h`; a wrong one",
    cadence: "`1h`; how often",
  });
  expect(await read(base, {})).toEqual({
    coverage: "complete",
    facts: {
      settings: [
        {
          setting: "review.every",
          file: REFERENCE,
          text: "| `review.every` | `6h`; how long after a review the next is due |",
          default: { kind: "literal", value: "6h" },
          ignored: "not-stated",
          effect: "stated",
          more: false,
        },
        {
          setting: "review.cadence",
          file: REFERENCE,
          text: "| `review.cadence` | none; still read as a duration, so a file that sets it keeps loading, and ignored |",
          default: { kind: "none" },
          ignored: "stated",
          effect: "not-stated",
          more: true,
        },
      ],
    },
  });
});

test("an entry that is missing or settles nothing says which", async () => {
  const head = entry({ enabled: null, every: "Some hours; or fewer" });
  expect(await read({}, head)).toMatchObject({
    coverage: "complete",
    facts: {
      settings: [
        { setting: "review.enabled", text: null, default: { kind: "missing" } },
        { setting: "review.every", default: { kind: "ambiguous" } },
      ],
    },
  });
});

test("an entry over the bound is cut, and the gap says so", async () => {
  const head = entry({ every: `\`6h\`; ${"how long ".repeat(600)}` });
  const result = await read({}, head);
  expect(result).toMatchObject({
    coverage: "partial",
    gap: "the entry of review.every is cut at 4000 characters",
    facts: { settings: [{ default: { kind: "literal", value: "6h" } }] },
  });
});

test("a change that covers no setting, and a head without the reference, have no facts", async () => {
  expect(await read({}, { "other.txt": "new\n" })).toMatchObject({
    coverage: "unavailable",
    gap: expect.stringContaining("no case of the procedure"),
  });
  expect(await read({}, { [REFERENCE]: null })).toEqual({
    coverage: "unavailable",
    gap: `${REFERENCE} is not there at the head`,
  });
});

test("this repository's own entries pass the sanitizer unchanged and leave room for the rest of a request", async () => {
  const root = join(import.meta.dir, "../../..");
  const paths = SETTING_MAP.flatMap((setting) => [
    setting.reference.file,
    ...setting.readers,
  ]);
  const repo = scratchRepo();
  repo.write("README.md", "Before the settings.\n");
  const base = repo.commit("base");
  for (const path of new Set(paths))
    repo.write(path, readFileSync(join(root, path)));
  const comparison = { repo, base, head: repo.commit("head") };
  const result = await read({}, {}, comparison, SETTING_MAP);
  expect(result).toMatchObject({
    coverage: "complete",
    facts: { settings: SETTING_MAP.map(({ name }) => ({ setting: name })) },
  });
  if (result.coverage !== "complete") return;
  const { value, masked, control } = settled(
    sanitizeValue(result.facts, { version: 1, exact: [] }),
  );
  expect({ masked, control }).toEqual({ masked: 0, control: false });
  expect(value).toEqual(result.facts as object);
  expect(Buffer.byteLength(canonicalJson(result.facts))).toBeLessThan(6_000);
});

test("a reader that changed covers its settings' entries", async () => {
  const head = { [READER]: `${READER_SOURCE}// more\n` };
  const result = await read({}, head);
  expect(JSON.stringify(result).match(/"setting":/g)).toHaveLength(MAP.length);
});
