/**
 * The command: demonstrations print their disclaimer, the packets-only path
 * prints blind packets with no description or issue text, files read from
 * disk run the same study end to end, and every usage error exits 2.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { readAccounts } from "./accounts.ts";
import { selectSample } from "./cases.ts";
import { readClaims } from "./claims.ts";
import { blindPacket } from "./packet.ts";
import { gradingPacket } from "./shuffle.ts";
import {
  EVIDENCE,
  FROZEN_AT,
  contextOf,
  headOf,
  idOf,
  rawCase,
  rawClaim,
} from "./test-cases.ts";

const SCRIPT = resolve(import.meta.dir, "study.ts");

function run(...args: string[]) {
  const result = Bun.spawnSync(["bun", SCRIPT, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ...result,
    out: result.stdout.toString(),
    err: result.stderr.toString(),
  };
}

function lines(entries: readonly unknown[]): string {
  return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

function directory(): string {
  return mkdtempSync(join(tmpdir(), "blind-reading-"));
}

describe("study.ts", () => {
  it("prints a demonstration's report, saying it is not an observation", () => {
    const result = run("--scenario", "caught");
    expectSpawnExit(result, 0, "caught");
    expect(result.out).toContain(
      "demonstration on synthetic cases, not an observation",
    );
    expect(result.out).toContain(
      "It changes no review, merge gate or posting, and it does not check intent.",
    );
    expect(result.out).toContain("Outcome   act");
    expect(result.out).toContain("What this cannot claim");
  });

  it("prints the withheld demonstration with its evidence gaps and decision", () => {
    const result = run("--scenario", "withheld");
    expectSpawnExit(result, 0, "withheld");
    expect(result.out).toContain("Missing evidence (3)");
    expect(result.out).toContain(
      "a later edited description is never substituted",
    );
    expect(result.out).toContain(
      "Description edited later (never substituted) (1)",
    );
    expect(result.out).toContain("Missing verdicts (1)");
    expect(result.out).toContain(
      "Incomplete pairs (excluded from paired counts) (1)",
    );
    expect(result.out).toContain("Outcome   withhold judgement");
    expect(result.out).toContain("1 failed attempt included");
  });

  it("prints the false-alarm demonstration as a negative result", () => {
    const result = run("--scenario", "false-alarm");
    expectSpawnExit(result, 0, "false-alarm");
    expect(result.out).toContain("Outcome   leave ordinary review alone");
    expect(result.out).toContain("false alarms introduced 2");
  });

  it("prints a demonstration as JSON", () => {
    const result = run("--scenario", "caught", "--json");
    expectSpawnExit(result, 0, "caught json");
    const parsed = JSON.parse(result.out) as {
      kind: string;
      graded: { outcome: { outcome: string } };
    };
    expect(parsed.kind).toBe("demonstration");
    expect(parsed.graded.outcome.outcome).toBe("act");
  });

  it("prints blind packets with no description, title, issue, review or check text", () => {
    const dir = directory();
    const cases = join(dir, "cases.jsonl");
    const head = headOf(1);
    writeFileSync(
      cases,
      lines([
        rawCase({
          number: 1,
          title: "A misleading title",
          commitMessages: ["A commit message"],
          checks: [{ name: "gates", conclusion: "success" }],
          futureFixes: ["a later fix"],
          issue: {
            text: "Secret issue text",
            acceptanceCriteria: ["Secret criterion"],
          },
          descriptions: [
            {
              head,
              at: "2026-11-02T09:00:00Z",
              text: "A misleading description",
            },
          ],
          reviews: [
            { head, at: "2026-11-02T09:30:00Z", body: "A prior review" },
          ],
          context: [{ path: "src/orders.ts", text: contextOf(3) }],
        }),
      ]),
    );
    const result = run("--cases", cases, "--packets");
    expectSpawnExit(result, 0, "packets");
    expect(result.out).not.toContain("A misleading title");
    expect(result.out).not.toContain("A commit message");
    expect(result.out).not.toContain("Secret issue text");
    expect(result.out).not.toContain("A prior review");
    expect(result.out).not.toContain("A misleading description");
    expect(result.out).not.toContain("gates");
    expect(result.out).not.toContain("a later fix");
    const parsed = JSON.parse(result.out) as {
      sample: { included: number };
      packets: { id: string; diff: string }[];
    };
    expect(parsed.sample.included).toBe(1);
    expect(parsed.packets).toHaveLength(1);
    expect(parsed.packets[0]?.id).toHaveLength(64);
    expect(parsed.packets[0]?.diff).toContain("src/orders.ts");
  });

  it("prints the unlabeled shuffled grading packet for the grader", () => {
    const dir = directory();
    const rawCases = [rawCase({ number: 1 })];
    const rawClaims = [
      rawClaim(1, "ordinary", "accurate-summary", "Adds a guard."),
      rawClaim(1, "account", "accurate-summary", "Adds a guard."),
    ];
    const sample = selectSample(rawCases);
    const cases = new Map(sample.cases.map((c) => [c.id, c]));
    const packets = new Map(sample.cases.map((c) => [c.id, blindPacket(c)]));
    const packet = packets.get(idOf(1));
    if (packet === undefined) throw new Error("no packet");
    const accounts = readAccounts(
      [
        {
          case: idOf(1),
          packet: packet.id,
          frozenAt: FROZEN_AT,
          text: "Observable behaviour of the diff.",
        },
      ],
      cases,
      packets,
    );
    readClaims(rawClaims, cases, packets, accounts.accounts);
    const files = {
      cases: join(dir, "cases.jsonl"),
      accounts: join(dir, "accounts.jsonl"),
      claims: join(dir, "claims.jsonl"),
    };
    writeFileSync(files.cases, lines(rawCases));
    writeFileSync(
      files.accounts,
      lines([
        {
          case: idOf(1),
          packet: packet.id,
          frozenAt: FROZEN_AT,
          text: "Observable behaviour of the diff.",
        },
      ]),
    );
    writeFileSync(files.claims, lines(rawClaims));
    const result = run(
      "--cases",
      files.cases,
      "--accounts",
      files.accounts,
      "--claims",
      files.claims,
      "--grading-packet",
    );
    expectSpawnExit(result, 0, "grading packet");
    const parsed = JSON.parse(result.out) as {
      seed: number;
      entries: Record<string, unknown>[];
    };
    expect(Object.keys(parsed).sort()).toEqual([
      "descriptions",
      "entries",
      "seed",
    ]);
    expect(parsed.seed).toBe(1);
    expect(parsed.entries).toHaveLength(1);
    expect(Object.keys(parsed.entries[0] ?? {}).sort()).toEqual([
      "case",
      "claim",
      "class",
      "evidence",
      "id",
    ]);
    expect(result.out).not.toContain("owners");

    const views = run(
      "--cases",
      files.cases,
      "--accounts",
      files.accounts,
      "--review-views",
    );
    expectSpawnExit(views, 0, "review views");
    const [view] = JSON.parse(views.out) as {
      ordinary: { account: string | null };
      account: { account: string | null } | null;
    }[];
    expect(view?.ordinary.account).toBeNull();
    expect(typeof view?.account?.account).toBe("string");
    expect(result.out).not.toContain('"arm"');
  });

  it("runs an observation from files end to end", () => {
    const dir = directory();
    const rawCases = [rawCase({ number: 1 })];
    const rawClaims = [
      rawClaim(1, "ordinary", "accurate-summary", "Adds a guard."),
      rawClaim(1, "account", "accurate-summary", "Adds a guard."),
      rawClaim(1, "account", "omitted-side-effect", "Omits the guard.", [
        EVIDENCE,
      ]),
    ];
    const sample = selectSample(rawCases);
    const cases = new Map(sample.cases.map((c) => [c.id, c]));
    const packets = new Map(sample.cases.map((c) => [c.id, blindPacket(c)]));
    const packet = packets.get(idOf(1));
    if (packet === undefined) throw new Error("no packet");
    const accounts = readAccounts(
      [
        {
          case: idOf(1),
          packet: packet.id,
          frozenAt: FROZEN_AT,
          text: "Observable behaviour of the diff.",
        },
      ],
      cases,
      packets,
    );
    const claims = readClaims(rawClaims, cases, packets, accounts.accounts);
    const grading = gradingPacket(claims, 1);
    const ended = grading.entries.find(
      (entry) => entry.claim === "Omits the guard.",
    );
    if (ended === undefined) throw new Error("no grading entry");
    const files = {
      cases: join(dir, "cases.jsonl"),
      accounts: join(dir, "accounts.jsonl"),
      claims: join(dir, "claims.jsonl"),
      verdicts: join(dir, "verdicts.jsonl"),
      attempts: join(dir, "attempts.jsonl"),
      limits: join(dir, "limits.json"),
    };
    writeFileSync(files.cases, lines(rawCases));
    writeFileSync(
      files.accounts,
      lines([
        {
          case: idOf(1),
          packet: packet.id,
          frozenAt: FROZEN_AT,
          text: "Observable behaviour of the diff.",
        },
      ]),
    );
    writeFileSync(files.claims, lines(rawClaims));
    writeFileSync(
      files.verdicts,
      lines([
        ...grading.entries
          .filter((entry) => entry.id !== ended.id)
          .map((entry) => ({
            id: entry.id,
            verdict: "confirmed",
            evidence: ["case:grader"],
          })),
        { id: ended.id, verdict: "confirmed", evidence: [EVIDENCE] },
      ]),
    );
    const attempts = [
      ...["blind", "ordinary", "account", "compare"].map((stage) => ({
        case: idOf(1),
        stage,
        status: "complete",
        latencyMs: 1000,
        cost: 0.01,
      })),
      {
        stage: "grade",
        status: "complete",
        latencyMs: 5000,
        cost: 0.05,
      },
    ];
    writeFileSync(files.attempts, lines(attempts));
    writeFileSync(
      files.limits,
      JSON.stringify({
        minCompleteSample: 1,
        maxCost: 1,
        maxLatencyMs: 60_000,
        tolerableFalseAlarms: 0,
        tolerableValidLost: 0,
        minConfirmedAdditions: 1,
      }),
    );
    const result = run(
      "--cases",
      files.cases,
      "--accounts",
      files.accounts,
      "--claims",
      files.claims,
      "--verdicts",
      files.verdicts,
      "--attempts",
      files.attempts,
      "--limits",
      files.limits,
      "--json",
    );
    expectSpawnExit(result, 0, "observation");
    const parsed = JSON.parse(result.out) as {
      kind: string;
      graded: {
        outcome: { outcome: string };
        grading: { ordinary: { confirmedAdditions: number } };
      };
    };
    expect(parsed.kind).toBe("observation");
    expect(parsed.graded.outcome.outcome).toBe("act");
    expect(parsed.graded.grading.ordinary.confirmedAdditions).toBe(1);
  });

  it("refuses unknown scenarios and combined options with exit 2", () => {
    expectSpawnExit(run("--scenario", "other"), 2, "unknown scenario");
    const dir = directory();
    const cases = join(dir, "cases.jsonl");
    writeFileSync(cases, lines([rawCase({ number: 1 })]));
    expectSpawnExit(
      run("--scenario", "caught", "--cases", cases),
      2,
      "combined",
    );
    expectSpawnExit(
      run("--scenario", "caught", "--grading-packet"),
      2,
      "combined grading packet",
    );
  });

  it("refuses missing files, bad JSON, bad limits and usage errors with exit 2", () => {
    expectSpawnExit(
      run("--cases", join(tmpdir(), "no-such-blind-reading-cases.jsonl")),
      2,
      "missing file",
    );
    const dir = directory();
    const bad = join(dir, "bad.jsonl");
    writeFileSync(bad, "not json\n");
    expectSpawnExit(run("--cases", bad, "--packets"), 2, "bad json");

    const cases = join(dir, "cases.jsonl");
    writeFileSync(cases, lines([rawCase({ number: 1 })]));
    const accounts = join(dir, "accounts.jsonl");
    const claims = join(dir, "claims.jsonl");
    const verdicts = join(dir, "verdicts.jsonl");
    const attempts = join(dir, "attempts.jsonl");
    const limits = join(dir, "limits.json");
    for (const path of [accounts, claims, verdicts, attempts]) {
      writeFileSync(path, "");
    }
    writeFileSync(limits, "{}");
    expectSpawnExit(
      run(
        "--cases",
        cases,
        "--accounts",
        accounts,
        "--claims",
        claims,
        "--verdicts",
        verdicts,
        "--attempts",
        attempts,
        "--limits",
        limits,
      ),
      2,
      "bad limits",
    );
    expectSpawnExit(
      run("--scenario", "caught", "--context-lines", "nope"),
      2,
      "bad context",
    );
    expectSpawnExit(run("--unknown-option"), 2, "unknown option");
    expectSpawnExit(run("positional"), 2, "positional");
    expectSpawnExit(run("--cases", cases), 2, "missing study files");
  });
});
