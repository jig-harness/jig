import { afterAll, beforeAll, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { analyze, type OutcomeId, type Pair, OUTCOME_IDS } from "./analysis.ts";
import { readMessage } from "./commit-message.ts";
import { readGitHistory, selectRepairOrigin } from "./git-history.ts";
import {
  commitIn,
  CUT,
  gitIn,
  initRepo,
  runStudy,
  writeIn,
} from "./git-history-test-fixture.ts";
import type { Change } from "./model.ts";
import { DEFAULT_PROTOCOL } from "./protocol.ts";
import type { RepairOriginSummary } from "./report.ts";

let root: string;
const firstDay = "2026-01-01T00:00:00Z";
const nextDay = "2026-01-02T00:00:00Z";
const title = "fix: restore the summary (#21)";
const origin = "Repair-Origin: #11 (reproduced on the earlier base)";
const padding = "x".repeat(33_000);

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "jig-history-compatibility-"));
});
afterAll(() => rmSync(root, { force: true, recursive: true }));

function commitFix(repo: string, subject: string, body: string): string {
  const message = join(repo, ".git", "test-message");
  writeIn(repo, "summary.txt", "w\nx\ny\nz\n");
  writeFileSync(message, `${subject}\n\n${body}\n`);
  gitIn(["add", "-A"], undefined, repo);
  gitIn(["commit", "-q", "--cleanup=verbatim", "-F", message], nextDay, repo);
  return gitIn(["rev-parse", "HEAD"], undefined, repo);
}

function fixture(name: string, subject = "feat: establish the summary (#11)") {
  const repo = join(root, name);
  initRepo(repo);
  writeIn(repo, "summary.txt", "a\nb\nc\nd\n");
  return {
    repo,
    base: commitIn(repo, subject, firstDay),
  };
}

function addCorrection(repo: string, fix: string, value: string) {
  writeIn(repo, "origin.md", `Evidence for the origin ${value}\n`);
  commitIn(
    repo,
    `chore: record a repair origin (#22)\n\nRepair-Origin-For: ${fix}\nRepair-Origin: ${value}`,
    nextDay,
  );
}

function expectedRate(den: number, over: number) {
  return {
    den,
    over,
    under: den - over,
    open: 0,
    unknown: 0,
    low: over / (den || 1),
    high: over / (den || 1),
    coverage: Number(den > 0),
  };
}

function flaggedPair(
  base: string,
  fix: string,
  classification: Pair["classification"],
): Pair {
  return {
    baseId: "pr#11",
    baseCommit: base,
    baseBand: "small",
    laterId: "pr#21",
    laterCommit: fix,
    group: "flagged",
    matched: 4,
    laterTotal: 8,
    share: 0.5,
    days: 1,
    commitType: classification === "type" ? "fix" : undefined,
    classification,
  };
}

const statementCases = [
  ["folded revert", "Reverts:\n #11", "stated-revert", null],
  ["folded Repairs", "Repairs:\n #11", "stated-repair", null],
  ["identical Repairs", "Repairs: #11\nRepairs: #11", "stated-repair", null],
  ["folded Repair-For", "Repair-For:\n #11", "stated-repair", null],
  [
    "long Git revert",
    `This reverts commit <base>.\n\n${padding}`,
    "stated-revert",
    null,
  ],
  [
    "legacy repair amid prose",
    `${padding}\n\nRepairs: #11\n\n${padding}`,
    "stated-repair",
    null,
  ],
  ["corrected Repair-For", "Repair-For: #11", "stated-repair", "unknown"],
  ["corrected Repairs", "Repairs: #11", "stated-repair", "#12 (base probe)"],
  ["squash correction", "", "stated-repair", "#11 (base probe)"],
] as const satisfies readonly [string, string, OutcomeId, string | null][];

const longCases = [32_768, 32_769, 44_000].flatMap((bytes) => {
  const prose = "x".repeat(bytes - title.length - origin.length - 5);
  return [
    [
      `origin first at ${bytes} bytes`,
      `${origin}\n\n${prose}`,
      "stated-repair",
      null,
    ],
    [
      `origin last at ${bytes} bytes`,
      `${prose}\n\n${origin}`,
      "stated-repair",
      null,
    ],
  ] as const;
});

it.each([
  ["unresolvable legacy", "Repairs: #999", true, false, "Repairs"],
  ["forward legacy", "Repairs: #125", true, true, "Repairs"],
  [
    "bad correction key",
    `Repair-Origin-For: bad
Repair-Origin: #123 (replicated the calculation)`,
    false,
    false,
    "Repair-Origin-For",
  ],
  [
    "malformed origin",
    `Repairs: #123
Repair-Origin: mystery`,
    false,
    false,
    "Repair-Origin",
  ],
  [
    "doubled origin",
    `Repair-For: #123
Repair-Origin: #123 (replicated the calculation)
Repair-Origin: none`,
    false,
    false,
    "Repair-Origin",
  ],
] as const)(
  "reports %s and uses the usable statement",
  async (name, body, corrected, forward, diagnostic) => {
    const { repo } = fixture(name, "feat: introduce tabulation (#123)");
    const fix = commitFix(repo, "fix: adjust scores (#124)", body);
    if (forward) {
      writeIn(repo, "later.txt", "a later change\n");
      commitIn(repo, "feat: later change (#125)", nextDay);
    }
    if (corrected) addCorrection(repo, fix, "#123 (base probe)");
    const history = await readGitHistory({ repo, until: CUT });
    for (const { overall, pairs } of analyze(history, DEFAULT_PROTOCOL)
      .readings) {
      expect(overall.rates["stated-repair"]).toEqual(
        expectedRate(2 + Number(corrected) + Number(forward), 1),
      );
      expect(pairs).toHaveLength(Number(corrected));
    }
    const report = runStudy(repo, ["--origins-only", "--text"]);
    expectSpawnExit(report, 0, "origin diagnostics");
    expect(report.stdout).toMatch(
      new RegExp(`^${fix.padStart(42)} ${diagnostic}`, "m"),
    );
  },
);

it("passes over unresolved corrections before using a later one", async () => {
  const { repo } = fixture("early-correction");
  const fix = commitFix(repo, title, "Repairs: #11\nRepair-For: #11");
  addCorrection(repo, fix, "#999 (missing base)");
  const rejected = gitIn(["rev-parse", "HEAD"], undefined, repo);
  writeIn(repo, "later.txt", "a later change\n");
  commitIn(repo, "feat: carry the note (#23)", nextDay);
  addCorrection(repo, fix, "#11 (base probe)");
  const history = await readGitHistory({ repo, until: CUT });
  for (const { overall } of analyze(history, DEFAULT_PROTOCOL).readings)
    expect(overall.rates["stated-repair"]).toEqual(expectedRate(5, 1));
  const report = runStudy(repo, ["--origins-only", "--text"]);
  expectSpawnExit(report, 0, "origin diagnostics");
  expect(report.stdout).toContain(`${rejected} Repair-Origin: #999`);
  expect(report.stdout).toContain(`${fix} Repairs: repeated historical repair`);
  const cohort = join(repo, "cohort.txt");
  writeFileSync(cohort, `${fix}\n`);
  for (const filter of [
    ["--cohort", cohort],
    ["--since", "2026-01-03T00:00:00Z"],
  ]) {
    const filtered = runStudy(repo, ["--origins-only", "--text", ...filter]);
    expectSpawnExit(filtered, 0, "filtered origin diagnostics");
    expect(filtered.stdout).toContain(
      `${rejected} Repair-Origin: #999 does not name an earlier landed change`,
    );
  }
});

it.each([true, false])(
  "prefers a seven-digit commit prefix when present (%s)",
  async (hasId) => {
    const { repo, base } = fixture(
      `numeric-prefix-${hasId}`,
      hasId
        ? "feat: establish tabulation 46 (#123)"
        : "feat: establish the summary (#11)",
    );
    // This fixed tree, author, date and subject produce a decimal prefix.
    const numeric = "9181062";
    expect(base.startsWith(numeric)).toBe(hasId);
    writeIn(repo, "other.txt", "a different change\n");
    commitIn(repo, `feat: number collision (#${numeric})`, firstDay);
    const fix = commitFix(repo, title, `Repairs: ${numeric}`);
    addCorrection(repo, fix, `${hasId ? base : "#" + numeric} (base probe)`);
    const history = await readGitHistory({ repo, until: CUT });
    expect(history.changes[2]?.repairOriginConflicts).toBeUndefined();
    for (const { overall } of analyze(history, DEFAULT_PROTOCOL).readings)
      expect(overall.rates["stated-repair"]).toEqual(expectedRate(4, 1));
  },
);

it.each([...statementCases, ...longCases])(
  "preserves main's rates and pairs for %s",
  async (name, body, outcome, correction) => {
    const { repo, base } = fixture(name);
    const contradictory = correction?.startsWith("#12") ?? false;
    if (contradictory) {
      writeIn(repo, "other.txt", "another change\n");
      commitIn(repo, "feat: another change (#12)", firstDay);
    }
    const fix = commitFix(repo, title, body.replace("<base>", base));
    if (correction) addCorrection(repo, fix, correction);
    const den = 2 + Number(correction !== null) + Number(contradictory);
    const candidate = body === "";
    const history = await readGitHistory({ repo, until: CUT });
    for (const { bands, overall, attributes, pairs } of analyze(
      history,
      DEFAULT_PROTOCOL,
    ).readings) {
      for (const band of [overall, ...bands]) {
        const sample = band.band === "small" || band.band === "all";
        for (const id of OUTCOME_IDS) {
          const over =
            id === outcome ||
            id === "any-revision" ||
            (candidate && id === "candidate-type");
          expect(band.rates[id]).toEqual(
            expectedRate(sample ? den : 0, Number(sample && over)),
          );
        }
      }
      expect(attributes).toHaveLength(7);
      for (const cell of attributes) {
        expect(cell).toMatchObject({
          band: "small",
          missing: true,
          rates: overall.rates,
        });
      }
      expect(pairs).toEqual(candidate ? [flaggedPair(base, fix, "type")] : []);
    }
    if (correction && !candidate) {
      expect(
        history.changes.find(({ id }) => id === "pr#21")?.repairOriginConflicts,
      ).toEqual([{ kept: "#11", passedOver: correction.replace(/ .*/, "") }]);
    }
  },
);

it.each([
  ["fallback", `${padding} repair (#21)`, "", 1, 1],
  ["mechanical", `fix: ${padding} regeneration (#21)`, "Reverts: #11", 0, 0],
] as const)(
  "classifies a long %s title as main does",
  async (name, subject, body, fallback, revision) => {
    const { repo, base } = fixture(name);
    const fix = commitFix(repo, subject, body);
    const history = await readGitHistory({ repo, until: CUT });
    expect(history.changes[1]?.subject).toBe(subject);
    if (!fallback) {
      const output = runStudy(repo, ["--origins-only"]);
      expectSpawnExit(output, 0, "origins report");
      const summary = JSON.parse(output.stdout) as RepairOriginSummary;
      expect(summary.repairOriginGaps[0]?.subject).toBe(
        `${subject.slice(0, 159)}…`,
      );
    }
    for (const { overall, pairs } of analyze(history, DEFAULT_PROTOCOL)
      .readings) {
      expect(overall.rates["stated-revert"]).toEqual(expectedRate(2, 0));
      expect(overall.rates["candidate-fallback"]).toEqual(
        expectedRate(2, fallback),
      );
      expect(overall.rates["any-revision"]).toEqual(expectedRate(2, revision));
      expect(pairs).toEqual(
        fallback ? [flaggedPair(base, fix, "fallback")] : [],
      );
    }
  },
);

it.each([
  ["#11", "https://github.com/example/project/pull/11", false],
  ["<short>", "<full>", false],
  ["#11", "<full>", false],
  ["#11", "https://github.com/example/other/pull/11", true],
] as const)(
  "compares historical %s with %s",
  async (prior, correction, unresolved) => {
    const { repo, base } = fixture(encodeURIComponent(prior + correction));
    gitIn(
      ["remote", "add", "origin", "https://github.com/example/project.git"],
      undefined,
      repo,
    );
    const fix = commitFix(
      repo,
      title,
      `Repair-For: ${prior.replace("<short>", base.slice(0, 9))}`,
    );
    addCorrection(
      repo,
      fix,
      `${correction.replace("<full>", base)} (base probe)`,
    );
    const history = await readGitHistory({ repo, until: CUT });
    expect(history.changes[1]?.repairOriginConflicts).toBeUndefined();
    expect(history.changes[2]?.repairOriginIssues).toEqual(
      unresolved
        ? [
            `Repair-Origin: ${correction} does not name an earlier landed change`,
          ]
        : undefined,
    );
  },
);

it.each([
  [
    "spaces before a line separator",
    `Repair-Origin:${" ".repeat(60_000)}\u2028`,
    false,
    2_500,
  ],
  [
    "726 KB of folds",
    `Repair-Origin: #11 (base probe\n${`  ${"x".repeat(63)}\n`.repeat(11_000)}  end)`,
    true,
    2_500,
  ],
  ["5 MB of prose", `${"x".repeat(5_000_000)}\n\n${origin}`, true, 8_000],
] as const)(
  "reads a fix with an oversized message containing %s",
  (name, body, named, timeout) => {
    const { repo } = fixture(name);
    const landed = commitFix(repo, title, body);
    writeIn(repo, "summary.txt", "fixed again\n");
    commitIn(repo, "fix: normal (#23)\n\nRepair-Origin: none", nextDay);
    const result = runStudy(repo, ["--origins-only"], undefined, timeout);
    expectSpawnExit(
      result,
      0,
      "oversized commit messages leave the report responsive",
    );
    const { repairOrigins, repairOriginGaps } = JSON.parse(
      result.stdout,
    ) as RepairOriginSummary;
    expect(repairOrigins).toMatchObject({
      total: 2,
      none: 1,
      missing: 0,
      change: Number(named),
      malformed: Number(!named),
    });
    expect(repairOriginGaps).toEqual(
      named
        ? []
        : [
            {
              commit: landed,
              subject: title,
              status: "malformed",
            },
          ],
    );
  },
  10_000,
);

it("counts the reader's correction after an unknown origin", async () => {
  const { repo } = fixture("reader-correction", "feat: other (#122)");
  writeIn(repo, "tab.txt", "a tab\n");
  commitIn(repo, "feat: add tab (#123)", firstDay);
  const fix = commitFix(repo, "fix: adjust (#124)", "Repair-Origin: unknown");
  writeIn(repo, "origin.md", "Evidence for the origin\n");
  commitIn(
    repo,
    `chore: record a repair origin (#125)\n\nRepair-Origin-For: ${fix}\nRepair-Origin: #123 (probe)`,
    nextDay,
  );
  const history = await readGitHistory({ repo, until: CUT });
  for (const { overall } of analyze(history, DEFAULT_PROTOCOL).readings)
    expect(overall.rates["stated-repair"]).toEqual(expectedRate(4, 1));
  const report = runStudy(repo, ["--origins-only", "--text"]);
  expectSpawnExit(report, 0, "origin diagnostics");
  expect(report.stdout).toContain(`${fix} Kept #123 over unknown.`);
});

it("chooses and reports every combination of original and two correction statements", () => {
  const cases = [
    { body: "", rank: 0, value: undefined },
    { body: "Repair-Origin: unknown", rank: 1, value: "unknown" },
    { body: "Repair-Origin: none", rank: 1, value: "none" },
    { body: "Repair-Origin: #11 (probe)", rank: 2, value: "#11" },
    { body: "Repair-Origin: #12 (probe)", rank: 2, value: "#12" },
    { body: "Repair-Origin: mystery", rank: 0, value: undefined },
    {
      body: "Repair-Origin: #11 (probe)\nRepair-Origin: none",
      rank: 0,
      value: undefined,
    },
    { body: "Repair-Origin: #3785 (probe)", rank: 0, value: undefined },
  ] as const;
  const order = new Map([
    ["#11", 0],
    ["#12", 1],
  ]);
  const fixChange: Change = {
    id: "fix",
    mergeCommit: "fix",
    mergedAt: 0,
    author: "Test",
    mapping: "squash",
    subject: "fix: adjust",
  };
  const triples = cases.flatMap((fix) =>
    cases.flatMap((first) =>
      cases.map((second) => [fix, first, second] as const),
    ),
  );
  for (const entries of triples) {
    const [fix, first, second] = entries;
    // Named evidence outranks either status, and equal ranks go to the
    // earliest statement. Every invalid or disagreeing statement is reported.
    const rank = Math.max(...entries.map((entry) => entry.rank));
    const winner = entries.findIndex((entry) => entry.rank === rank);
    const selected = entries[winner];
    const value = selected?.value;
    const expectedStatus =
      selected?.rank === 2
        ? "change"
        : selected?.rank === 1
          ? selected.value
          : fix.body
            ? "malformed"
            : undefined;
    const notes = [first, second].flatMap(({ body }, i) => {
      if (!body) return [];
      const note: Change = {
        ...fixChange,
        mergeCommit: String(i + 1),
        subject: "chore: correct",
      };
      return [
        {
          note,
          statement: readMessage(note.subject, `${note.subject}\n\n${body}`)
            .origin.statement,
        },
      ];
    });
    const change: Change & { messages: ReturnType<typeof readMessage>[] } = {
      ...fixChange,
      messages: [
        readMessage(fixChange.subject, `${fixChange.subject}\n\n${fix.body}`),
      ],
    };
    selectRepairOrigin(change, notes, (target) => order.get(target));
    const issues = [change, ...notes.map(({ note }) => note)].flatMap(
      ({ repairOriginIssues }) => repairOriginIssues ?? [],
    );
    const conflicts = change.repairOriginConflicts ?? [];
    const statements = entries.map(({ body }) => body);
    expect({
      statements,
      origin: change.repairOrigin,
      original: change.repairs,
      corrected: change.correctedRepair,
      issues: issues.length,
      conflicts,
    }).toEqual({
      statements,
      origin: expectedStatus,
      original: rank === 2 && winner === 0 ? value : undefined,
      corrected: rank === 2 && winner > 0 ? value : undefined,
      issues: entries.filter((entry) => entry.body && entry.rank === 0).length,
      conflicts: entries.flatMap((entry) =>
        value !== undefined &&
        entry.value !== undefined &&
        entry.value !== value
          ? [{ kept: value, passedOver: entry.value }]
          : [],
      ),
    });
  }
});
