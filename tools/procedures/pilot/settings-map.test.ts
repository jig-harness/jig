/** Which mapped settings a change covers. */
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { coveredSettings, SETTING_MAP } from "./settings-map.ts";
import { settled } from "./test-pilot.ts";
import {
  change,
  CONSUMER,
  CONSUMER_SOURCE,
  type Files,
  READER,
  READER_SOURCE,
  REFERENCE,
  reference,
  settingMap,
  withHistory,
} from "./test-settings.ts";

const MAP = settingMap();

async function covered(base: Files, head: Files): Promise<string[]> {
  const found = await withHistory(change(base, head), (history) =>
    coveredSettings(history, MAP),
  );
  return settled(found).map((setting) => setting.name);
}

test("a change to one entry covers that setting alone", async () => {
  const head = { [REFERENCE]: reference({ every: "`4h`; how long after" }) };
  expect(await covered({}, head)).toEqual(["review.every"]);
});

test("a change to a reader covers every setting it reads", async () => {
  const head = { [READER]: `${READER_SOURCE}// more\n` };
  expect(await covered({}, head)).toEqual([
    "review.enabled",
    "review.every",
    "review.cadence",
  ]);
});

test("an entry that is added, and a reader that is, cover theirs", async () => {
  const without = { [REFERENCE]: reference({ cadence: null }) };
  expect(await covered(without, {})).toEqual(["review.cadence"]);
  expect(await covered({ [READER]: null }, {})).toHaveLength(MAP.length);
});

test("a change to anything else covers none, the rest of the reference and the consumer included", async () => {
  const head = {
    [REFERENCE]: `${reference()}\nMore about \`review.every\`.\n`,
    [CONSUMER]: `${CONSUMER_SOURCE}// more\n`,
  };
  expect(await covered({}, head)).toEqual([]);
});

test("a reader that cannot be read leaves it unknown", async () => {
  const comparison = change({}, {});
  const { repo } = comparison;
  repo.git("rm", "-q", READER);
  repo.git(
    "update-index",
    "--add",
    "--cacheinfo",
    `120000,${repo.git("hash-object", "-w", REFERENCE)},${READER}`,
  );
  repo.git("commit", "-q", "-m", "a link");
  const linked = {
    repo,
    base: comparison.head,
    head: repo.git("rev-parse", "HEAD"),
  };
  const found = await withHistory(linked, (history) =>
    coveredSettings(history, MAP),
  );
  expect(found).toMatchObject({ ok: false, failure: { code: "unreadable" } });
});

test("the pilot's map names files that are here and one entry each", () => {
  const root = join(import.meta.dir, "../../..");
  for (const {
    name,
    reference: from,
    readers,
    read,
    consumer,
  } of SETTING_MAP) {
    expect(from.entry).toBe(name);
    for (const path of [from.file, read.file, ...readers])
      expect(existsSync(join(root, path))).toBe(true);
    if (consumer !== null) expect(existsSync(consumer.adapter)).toBe(true);
  }
});
