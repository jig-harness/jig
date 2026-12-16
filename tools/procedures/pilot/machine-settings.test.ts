/**
 * The documentation procedure from end to end: the study's inline check and
 * prompt over cases frozen from real commits, the past code and the check in
 * this host's own sandbox, and a judge behind a loopback provider.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Defect, ok } from "../../../plugin/shared/outcome.ts";
import type { CaseSnapshot } from "../contract.ts";
import { changedPathsReader } from "../readers.ts";
import type { CaseResult } from "../run.ts";
import type { SanitizePolicy } from "../sanitize.ts";
import { confinementSuite, TIMEOUT } from "../test-confinement.ts";
import { type TestHost, testHost } from "../test-host.ts";
import { answer, type Provider, provider } from "../test-judge.ts";
import { type Comparison, scratchRepo } from "../test-repo.ts";
import { settingBehaviorReader } from "./settings-behavior.ts";
import { type Files as Readable, modulesFor } from "./settings-closure.ts";
import { type MappedSetting, SETTING_MAP } from "./settings-map.ts";
import { configurationReferenceReader } from "./settings-reference.ts";
import {
  grantPilot,
  pilotCase,
  pilotProcedure,
  type ResolvedPilot,
  replayPilot,
  settled,
} from "./test-pilot.ts";
import {
  change,
  type Files,
  READER,
  READER_SOURCE,
  REFERENCE,
  reference,
  settingMap,
} from "./test-settings.ts";

const { confinedTest, runner } = await confinementSuite("machine settings");
const ROOT = join(import.meta.dir, "../../..");
const MAP = settingMap();
const BOTH = ["configuration_reference", "setting_behavior"];

let server: Provider;
let host: TestHost;
let pilot: ResolvedPilot;
let policy: SanitizePolicy;

beforeAll(async () => {
  server = provider();
  host = testHost(server.url);
  grantPilot(host);
  pilot = await pilotProcedure(host, "machine-defaults");
  policy = { version: 1, exact: [host.dir] };
});
afterAll(async () => {
  host.cleanup();
  await server.stop();
});

const entry = (rows: Record<string, string | null>): Files => ({
  [REFERENCE]: reference(rows),
});

function frozen(
  name: string,
  comparison: Comparison,
  map: readonly MappedSetting[] = MAP,
  under: SanitizePolicy = policy,
): Promise<CaseSnapshot> {
  const readers = [
    changedPathsReader,
    configurationReferenceReader(map),
    settingBehaviorReader(runner(), map),
  ];
  return pilotCase(name, comparison, pilot, readers, {
    policy: under,
    scope: "machine settings",
  });
}

/** Replay one case, its judge answering with `judged`. */
async function replay(
  snapshot: CaseSnapshot,
  judged: object,
): Promise<CaseResult> {
  server.respond = (name) =>
    answer(
      JSON.stringify({
        version: 1,
        case: name,
        status: "complete",
        dispositions: [],
        additions: [],
        ...judged,
      }),
    );
  const { instance } = pilot;
  const report = await replayPilot(
    host,
    instance,
    [snapshot],
    runner(),
    policy,
  );
  const [result] = report.cases;
  if (result === undefined) throw new Defect("the run reports no case");
  return result;
}

const disposition = (over: object = {}) => ({
  id: "D1",
  decision: "uncertain",
  evidence: BOTH,
  reason: "The reference may describe another layer.",
  ...over,
});
const uncertain = { dispositions: [disposition()] };

describe("a documented default", () => {
  const wrong = entry({ enabled: "`true`; whether a review runs" });

  confinedTest(
    "that omission contradicts is a frozen finding, and the judge's doubt is kept beside it",
    async () => {
      const snapshot = await frozen("mismatch", change({}, wrong));
      expect(snapshot.manifest.status).toBe("complete");
      const result = await replay(snapshot, uncertain);
      expect(result).toMatchObject({
        reason: null,
        check: {
          value: {
            findings: [
              {
                id: "D1",
                kind: "default",
                scope: "review.enabled",
                cause: "stale-default",
                evidence: BOTH,
              },
            ],
          },
        },
        judge: { value: { dispositions: [disposition()], additions: [] } },
        charge: { state: "settled" },
      });
    },
    TIMEOUT,
  );

  confinedTest(
    "that omission gives as well leaves nothing to report, and the judge is asked all the same",
    async () => {
      const before = server.requests.length;
      const reworded = entry({ enabled: "`false`; whether reviews run" });
      const snapshot = await frozen("match", change(wrong, reworded));
      const result = await replay(snapshot, {});
      expect(result).toMatchObject({
        reason: null,
        check: { value: { findings: [] } },
        judge: { value: { dispositions: [], additions: [] } },
      });
      expect(server.requests).toHaveLength(before + 1);
      expect(server.requests.at(-1)?.body).not.toContain("`true`; whether");
    },
    TIMEOUT,
  );

  confinedTest(
    "stays as it was found when the judge leaves it out, or cites what the case does not hold",
    async () => {
      const comparison = change({}, wrong);
      const answered: [string, object][] = [
        ["kept", uncertain],
        ["left-out", {}],
        [
          "unknown-reference",
          { dispositions: [disposition({ evidence: ["a_later_fix"] })] },
        ],
      ];
      const texts: string[] = [];
      for (const [name, judged] of answered) {
        const result = await replay(await frozen(name, comparison), judged);
        const text = settled(result.check).text;
        texts.push(text.replace(`"case":"${name}"`, `"case":""`));
        if (name !== "kept")
          expect(result).toMatchObject({
            reason: "malformed-response",
            check: { ok: true },
            judge: { failure: { code: "malformed-response" } },
          });
      }
      expect(new Set(texts).size).toBe(1);
    },
    TIMEOUT,
  );
});

describe("the check through the contract", () => {
  const cadence = (said: string) => entry({ cadence: said });
  const controls: [what: string, head: Files, found: string[]][] = [
    [
      "an option read and ignored, and described so",
      cadence("none; ignored"),
      [],
    ],
    [
      "an option read and ignored, and not described so",
      cadence("none; how often a review looks for work"),
      ["ignored-option review.cadence undocumented-ignored-option"],
    ],
    [
      "an option read and ignored, and described as without effect",
      cadence("none; deprecated, no longer has any effect"),
      ["question review.cadence unclear-ignored-option"],
    ],
    [
      "an option read and ignored, with a default cell that says only that",
      cadence("Accepted with any value and ignored."),
      [],
    ],
    [
      "an option with an effect, beside a sentence on something that is ignored",
      entry({
        every:
          "`6h`; how long after a review the next is due. Unknown units, ignored.",
      }),
      [],
    ],
    [
      "an entry that settles no default",
      entry({ every: "hours, or fewer; how long after a review" }),
      ["question review.every ambiguous-default"],
    ],
    [
      "a default the code refuses",
      entry({ every: "`six hours`; how long after a review" }),
      ["question review.every refused-default"],
    ],
  ];
  for (const [at, [what, head, found]] of controls.entries())
    confinedTest(
      what,
      async () => {
        const snapshot = await frozen(`control-${at}`, change({}, head));
        const judged = found.length === 0 ? {} : uncertain;
        const { check, reason } = await replay(snapshot, judged);
        expect(reason).toBeNull();
        expect(
          settled(check).findings.map(({ kind, scope, cause }) =>
            [kind, scope, cause].join(" "),
          ),
        ).toEqual(found);
      },
      TIMEOUT,
    );

  const without: [what: string, head: Files, reason: string][] = [
    ["a missing entry", entry({ every: null }), "check-failed"],
    [
      "a reader that throws",
      { [READER]: 'throw new Error("broken on purpose");\n' },
      "missing-evidence",
    ],
    [
      "a reader with an external dependency",
      { [READER]: `import "example-package";\n${READER_SOURCE}` },
      "missing-evidence",
    ],
  ];
  for (const [at, [what, head, reason]] of without.entries())
    confinedTest(
      `${what} makes the case incomplete and sends nothing`,
      async () => {
        const before = server.requests.length;
        const snapshot = await frozen(`without-${at}`, change({}, head));
        const result = await replay(snapshot, {});
        expect(result).toMatchObject({ reason, judge: { ok: false } });
        expect(server.requests).toHaveLength(before);
      },
      TIMEOUT,
    );

  confinedTest(
    "the reference and the code are compared at the head alone",
    async () => {
      const four = {
        ...entry({ every: "`4h`; how long after a review the next is due" }),
        [READER]: READER_SOURCE.replace('"6h"', '"4h"'),
      };
      const causes = async (name: string, base: Files, head: Files) => {
        const snapshot = await frozen(name, change(base, head));
        const { check } = await replay(snapshot, uncertain);
        return settled(check).findings.map(({ cause }) => cause);
      };
      // Both moved together, so each end agrees with itself and not with the other.
      expect(await causes("both-moved", four, {})).toEqual([]);
      // Corrected at the head alone, and broken at the head alone.
      const stale = entry({ every: "`4h`; how long after" });
      expect(await causes("corrected", stale, {})).toEqual([]);
      expect(await causes("broken", {}, stale)).toEqual(["stale-default"]);
    },
    TIMEOUT,
  );
});

describe("a value the policy names, across the place where a text is cut", () => {
  const VALUE = "build-host-17.internal.example";
  /** Every start of the value that is long enough to know it by. */
  const parts = Array.from({ length: VALUE.length - 5 }, (_, at) =>
    VALUE.slice(0, at + 6),
  );
  const exact = () => ({ ...policy, exact: [...policy.exact, VALUE] });
  const said = (before: number) =>
    JSON.stringify(`${"x".repeat(before)} ${VALUE}`);

  confinedTest(
    "leaves no part of itself in a gap",
    async () => {
      // Before the first cut a line had, and before the one a gap has.
      for (const before of [85, 95, 110, 125, 135]) {
        const head = {
          [READER]: `throw new Error(${said(before)});\n`,
        };
        const snapshot = await frozen(
          `cut-${before}`,
          change({}, head),
          MAP.slice(1, 2),
          exact(),
        );
        const kept = JSON.stringify([
          snapshot.manifest,
          ...snapshot.contents.values(),
        ]);
        expect(kept).toContain("did not load: xxx");
        expect(parts.filter((part) => kept.includes(part))).toEqual([]);
      }
    },
    TIMEOUT,
  );

  confinedTest(
    "makes no case when the reader's refusal holds it",
    async () => {
      const refusing = READER_SOURCE.replace(
        "const { enabled",
        `if (section?.every === "7h") return refusal(${said(140)});\n  const { enabled`,
      );
      const made = frozen(
        "cut-refusal",
        change({}, { [READER]: refusing }),
        MAP.slice(1, 2),
        exact(),
      );
      await expect(made).rejects.toThrow("unsafe-evidence");
    },
    TIMEOUT,
  );
});

describe("this repository's own settings", () => {
  const OWN = "plugin/CONFIGURATION.md";
  /**
   * The code the map probes, by the names CI looks for in a test to run it when
   * one of these files changes (scripts/test-reach.ts).
   */
  const PROBED = [
    "plugin/dispatch/lib/progress-review-config.ts",
    "plugin/dispatch/lib/progress-review-tick.ts",
    "plugin/dispatch/lib/steward-apply.ts",
    "plugin/dispatch/lib/steward-config.ts",
  ];
  /** As long as the longest entry the reference has had. */
  const LONG = "The pass reads a digest and submits closed records. ".repeat(
    46,
  );
  /** Entries in the form the reference has, for the defaults the code has. */
  const ENTRIES = {
    "steward.enabled": `\`false\`; enables the host's [steward](skills/steward/README.md). ${LONG}`,
    "steward.every":
      "none; still read as a duration, so a file that sets it keeps loading, and ignored. A pass starts when the backlog holds a member no earlier pass saw",
    "progress_review.enabled":
      "`false`; runs the host's progress review on each owned repository",
    "progress_review.every":
      "`6h`; how long after the last review the next scheduled one is due: a positive duration such as `90m` or `6h`",
  };
  type Name = keyof typeof ENTRIES;
  const NAMES = Object.keys(ENTRIES) as Name[];

  /** The reference, with other words for some settings. */
  const documented = (other: Partial<Record<Name, string>> = {}): string =>
    [
      "| Setting | Default and meaning |",
      "| --- | --- |",
      ...NAMES.map(
        (name) => `| \`${name}\` | ${other[name] ?? ENTRIES[name]} |`,
      ),
      "",
    ].join("\n");

  /** The checkout, read as a history's files are. */
  const checkout: Readable = {
    readFile: async (_revision, path) =>
      ok({ bytes: readFileSync(join(ROOT, path)), truncated: false }),
  };

  /** A change of the reference alone, over the code the probes need. */
  async function referenceChange(
    base: string,
    head: string,
  ): Promise<Comparison> {
    const repo = scratchRepo();
    const modules = settled(await modulesFor(checkout, PROBED));
    for (const [path, bytes] of modules) repo.write(path, bytes);
    repo.write(OWN, base);
    const before = repo.commit("base");
    repo.write(OWN, head);
    return { repo, base: before, head: repo.commit("head") };
  }

  const settingsIn = (snapshot: CaseSnapshot): string[] => {
    const facts = JSON.parse(snapshot.contents.get("setting_behavior") ?? "");
    return facts.settings.map(({ setting }: { setting: string }) => setting);
  };

  test("are probed in the files this suite names", () => {
    const files = SETTING_MAP.flatMap(({ read, consumer }) =>
      consumer === null ? [read.file] : [read.file, consumer.file],
    );
    expect([...new Set(files)].sort()).toEqual(PROBED);
  });

  confinedTest(
    "agree with a reference that states their default, and that one is ignored",
    async () => {
      const before = documented({
        "progress_review.enabled": "`true`; another text",
        "steward.every": "`20m`; another text",
      });
      const comparison = await referenceChange(before, documented());
      const snapshot = await frozen("own-settings", comparison, SETTING_MAP);
      expect(settingsIn(snapshot)).toEqual([
        "progress_review.enabled",
        "steward.every",
      ]);
      const observed = snapshot.contents.get("setting_behavior");
      expect(observed).toContain("first tick: no review; 5h later: no review");
      expect(observed).toContain("first tick: reviewed; 5h later: not-due");
      expect(await replay(snapshot, {})).toMatchObject({
        reason: null,
        check: { value: { findings: [] } },
        judge: { value: { additions: [] } },
      });
    },
    TIMEOUT,
  );

  confinedTest(
    "contradict a reference that states another default",
    async () => {
      const wrong = documented({
        "progress_review.enabled": "`true`; another text",
      });
      const comparison = await referenceChange(documented(), wrong);
      const snapshot = await frozen("own-altered", comparison, SETTING_MAP);
      const { check } = await replay(snapshot, uncertain);
      expect(settled(check).findings).toMatchObject([
        { scope: "progress_review.enabled", cause: "stale-default" },
      ]);
    },
    TIMEOUT,
  );

  confinedTest(
    "fit one request, all of them at once and one with a long entry",
    async () => {
      const others = Object.fromEntries(
        NAMES.map((name) => [name, "another text"]),
      );
      const every = await referenceChange(documented(others), documented());
      const snapshot = await frozen("own-all", every, SETTING_MAP);
      expect(settingsIn(snapshot)).toHaveLength(SETTING_MAP.length);
      expect(await replay(snapshot, {})).toMatchObject({
        reason: null,
        check: { value: { findings: [] } },
      });
      const sent = server.requests.at(-1)?.body ?? "";
      expect(sent).toContain(LONG.trim());
      expect(Buffer.byteLength(sent)).toBeLessThan(16_000);
    },
    TIMEOUT,
  );
});
