/**
 * A small repository with a machine file reader, a consumer and a reference,
 * and the map that probes them, for the tests of the documentation procedure.
 * A test states only what differs from a pair of commits where every entry is
 * right.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Defect } from "../../../plugin/shared/outcome.ts";
import type { CaseInput } from "../contract.ts";
import { type History, openHistory } from "../history.ts";
import { type Comparison, scratch, scratchRepo } from "../test-repo.ts";
import type { MappedSetting } from "./settings-map.ts";
import { settled } from "./test-pilot.ts";

export const REFERENCE = "docs/SETTINGS.md";
export const READER = "src/lib/review-config.ts";
export const CONSUMER = "src/review.ts";

const VALUES = `export const outcome = (value: unknown) => ({ ok: true, value });
export const refusal = (reason: string) => ({
  ok: false,
  failure: { code: "invalid", reason },
});
`;

/** The reader: `enabled` is a flag, `every` a duration, `cadence` is checked and dropped. */
export const READER_SOURCE = `import { outcome, refusal } from "./values.ts";
const UNITS: Record<string, number> = { m: 60_000, h: 3_600_000 };
function ms(text: unknown): number | null {
  const found = /^(\\d+)([mh])$/.exec(String(text));
  return found === null ? null : Number(found[1]) * (UNITS[found[2] ?? ""] ?? 0);
}
export function reviewSettings(section: Record<string, unknown> | undefined) {
  const { enabled = false, every = "6h", cadence = "1h", ...rest } = section ?? {};
  if (Object.keys(rest).length > 0) return refusal("review has an unknown key");
  if (typeof enabled !== "boolean") return refusal("review.enabled must be true or false");
  const [everyMs, cadenceMs] = [ms(every), ms(cadence)];
  if (everyMs === null) return refusal("review.every must be a duration");
  if (cadenceMs === null) return refusal("review.cadence must be a duration");
  return outcome({ enabled, everyMs, owner: "host" });
}
`;

/** The consumer: whether a tick reviews. */
export const CONSUMER_SOURCE = `import { type Settings, dueAfter } from "./lib/due.ts";
export const reviewed = (settings: Settings, sinceMs: number): string =>
  settings.enabled && dueAfter(settings, sinceMs) ? "reviews" : "does nothing";
`;

const DUE = `export interface Settings { enabled: boolean; everyMs: number }
export const dueAfter = (settings: Settings, sinceMs: number): boolean =>
  sinceMs >= settings.everyMs;
`;

/** The reference's table; a test replaces a row by its setting's name, or takes one out with `null`. */
export function reference(rows: Record<string, string | null> = {}): string {
  const all: Record<string, string | null> = {
    enabled: "`false`; whether a review runs",
    every: "`6h`; how long after a review the next is due",
    cadence:
      "none; still read as a duration, so a file that sets it keeps loading, and ignored",
    ...rows,
  };
  return [
    "# Settings",
    "",
    "| Setting | Default / meaning |",
    "|---|---|",
    ...Object.entries(all).flatMap(([name, said]) =>
      said === null ? [] : [`| \`review.${name}\` | ${said} |`],
    ),
    "",
  ].join("\n");
}

/** Calls the consumer as a first tick does, and as one five hours after a review does. */
const ADAPTER = `export const observe = (consumer, settings) =>
  "first " + consumer(settings, Number.MAX_SAFE_INTEGER) +
  ", 5h later " + consumer(settings, 5 * 3_600_000);
`;

function adapter(): string {
  const path = join(scratch("settings-adapter"), "adapter.ts");
  writeFileSync(path, ADAPTER);
  return path;
}

/** The map over the small repository. */
export function settingMap(): MappedSetting[] {
  const read = { file: READER, name: "reviewSettings" };
  const consumer = { file: CONSUMER, name: "reviewed", adapter: adapter() };
  const setting = (
    key: string,
    rest: Pick<MappedSetting, "beside" | "supplied" | "consumer">,
  ): MappedSetting => ({
    name: `review.${key}`,
    reference: { file: REFERENCE, entry: `review.${key}` },
    readers: [READER],
    read,
    key,
    ...rest,
  });
  return [
    setting("enabled", { beside: {}, supplied: [true, false], consumer }),
    setting("every", {
      beside: { enabled: true },
      supplied: ["90m", "7h"],
      consumer,
    }),
    setting("cadence", { beside: {}, supplied: ["90m", "7h"], consumer: null }),
  ];
}

/** The files of one revision, by path; `null` leaves one out. */
export type Files = Record<string, string | null>;

const SOUND: Files = {
  [REFERENCE]: reference(),
  [READER]: READER_SOURCE,
  [CONSUMER]: CONSUMER_SOURCE,
  "src/lib/values.ts": VALUES,
  "src/lib/due.ts": DUE,
};

/** A change from one set of files to another, each over the sound ones. */
export function change(base: Files, head: Files): Comparison {
  const repo = scratchRepo();
  const commit = (files: Files, message: string) => {
    for (const [path, text] of Object.entries({ ...SOUND, ...files })) {
      if (text !== null) repo.write(path, text);
      else repo.git("rm", "-q", "--ignore-unmatch", "-f", path);
    }
    return repo.commit(message);
  };
  return { repo, base: commit(base, "base"), head: commit(head, "head") };
}

/** What a reader is told of a case beside its history. */
export const caseInput = ({ base, head }: Comparison): CaseInput => ({
  study: "pilot",
  instance: "machine-defaults",
  case: "D",
  repository: "example/app",
  base,
  head,
  scope: "review",
  observedAt: "2026-12-16T00:00:00.000Z",
  required: ["configuration_reference", "setting_behavior"],
});

/** Open `comparison` and give its history to `use`. */
export async function withHistory<T>(
  { repo, base, head }: Comparison,
  use: (history: History) => Promise<T>,
): Promise<T> {
  const history = settled(
    await openHistory({
      gitDir: repo.gitDir,
      repository: "example/app",
      base,
      head,
    }),
  );
  try {
    const result = await use(history);
    const failure = history.gitFailure();
    if (failure !== null) throw new Defect(failure.reason);
    return result;
  } finally {
    history.close();
  }
}
