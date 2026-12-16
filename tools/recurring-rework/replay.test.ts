/**
 * Every scenario end to end, and the command: exit 0 with a report, 2 for
 * usage or evidence it cannot use.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { DEFAULT_PROTOCOL } from "./protocol.ts";
import { report } from "./report.ts";
import { SCENARIO_NAMES } from "./scenarios.ts";
import { build, ids, parsed, run } from "./test-helpers.ts";

const SCRIPT = resolve(import.meta.dir, "replay.ts");

function spawn(...args: string[]) {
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

/** What each scenario must find: the findings, and one line of the report that shows the rule. */
const EXPECTED: Record<string, { findings: string[]; says: string }> = {
  "opposing-edits": {
    findings: ["rework:path:src/router.ts"],
    says: "A missing signal is not recovery.",
  },
  "stated-revert": {
    findings: [],
    says: "stated revert: api-w2-3 reverts api-w2-0",
  },
  "overlap-only": { findings: [], says: "overlap only: 6" },
  spike: { findings: [], says: "clear, worse, clear, clear" },
  sparse: { findings: [], says: "sparse, sparse, sparse, sparse" },
  sustained: { findings: ["rework:cause:shared-counter"], says: "WARNING" },
  recovery: {
    findings: ["rework:cause:shared-counter"],
    says: "a person may resume. Nothing resumes by itself.",
  },
  unavailable: {
    findings: ["rework:cause:shared-counter"],
    says: "latest window unavailable",
  },
  "mix-shift": { findings: [], says: "like for like +3" },
  backlog: {
    findings: ["backlog:scope:api"],
    says: "slow first answer: warning",
  },
  repair: {
    findings: ["rework:cause:shared-counter"],
    says: "pending: 0 of 2 windows since the merge could be judged (0 started)",
  },
};

describe("scenarios", () => {
  it("has an expectation for every scenario", () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...SCENARIO_NAMES].sort());
  });

  for (const name of SCENARIO_NAMES) {
    it(`${name} finds what it was built to show`, () => {
      const line = build(name);
      const result = run(line);
      expect(ids(result)).toEqual(EXPECTED[name]?.findings ?? ["?"]);
      const text = report(parsed(line), DEFAULT_PROTOCOL, result, {
        kind: "demonstration",
        label: name,
      });
      expect(text).toContain(EXPECTED[name]?.says ?? "?");
      expect(text.split("\n")[0]).toContain(
        "demonstration on synthetic evidence",
      );
      expect(text).toContain("What this cannot claim");
      expect(text).toContain("not as they looked live");
    });
  }

  it("leaves an unavailable warning standing, which is not a recovery", () => {
    const f = run(build("unavailable")).analysis.findings[0];
    expect(f).toMatchObject({ state: "warning", signalMissing: true });
  });
});

describe("the report's figures", () => {
  it("labels the answer median, totals interventions and shows what still waits", () => {
    const line = build("sustained");
    line.fill(5, 1, (c) => {
      c.id = "open-wait";
      c.ended = null;
      c.outcome = "open";
      c.first_answer_at = null;
    });
    const text = report(parsed(line), DEFAULT_PROTOCOL, run(line), {
      kind: "demonstration",
      label: "x",
    });
    expect(text).toContain("interventions: 0 in total over 11 collected");
    expect(text).toContain(
      "median 2 h over 10 answered of 11 asked (answered only, so it hides the longest waits)",
    );
    expect(text).toContain("1 still waiting, oldest open wait 163.6 h");
  });
});

describe("replay.ts", () => {
  it("prints a scenario's report and the protocol digest", () => {
    const result = spawn("--scenario", "sustained");
    expectSpawnExit(result, 0, "scenario");
    expect(result.out).toMatch(
      /Protocol [0-9a-f]{12}, declared before scoring/,
    );
    expect(result.out).toContain("not an observation of any line");
  });

  it("reads evidence and a protocol from files, as an observation", () => {
    const dir = mkdtempSync(join(tmpdir(), "recurring-rework-"));
    const evidence = join(dir, "evidence.json");
    const protocol = join(dir, "protocol.json");
    writeFileSync(evidence, JSON.stringify(build("sustained").evidence()));
    writeFileSync(
      protocol,
      JSON.stringify({ ...DEFAULT_PROTOCOL, minSample: 50 }),
    );
    const plain = spawn("--evidence", evidence, "--json");
    expectSpawnExit(plain, 0, "evidence");
    const parsedPlain = JSON.parse(plain.out);
    expect(parsedPlain.source.kind).toBe("observation");
    expect(parsedPlain.analysis.findings).toHaveLength(1);
    const strict = spawn(
      "--evidence",
      evidence,
      "--protocol",
      protocol,
      "--json",
    );
    expectSpawnExit(strict, 0, "protocol");
    expect(JSON.parse(strict.out).analysis.findings).toHaveLength(0);
    expect(JSON.parse(strict.out).digest).not.toBe(parsedPlain.digest);
  });

  it("exits 2, naming the field, for invalid evidence", () => {
    const dir = mkdtempSync(join(tmpdir(), "recurring-rework-"));
    const file = join(dir, "bad.json");
    const raw = build("sustained").evidence() as {
      changes: Record<string, unknown>[];
    };
    (raw.changes[0] as Record<string, unknown>).started = "yesterday";
    writeFileSync(file, JSON.stringify(raw));
    const result = spawn("--evidence", file);
    expectSpawnExit(result, 2, "invalid");
    expect(result.err).toContain("changes[0].started");
    expect(result.out).toBe("");
  });

  it("exits 2 for an unreadable file, a bad protocol and a usage error", () => {
    const dir = mkdtempSync(join(tmpdir(), "recurring-rework-"));
    const protocol = join(dir, "protocol.json");
    writeFileSync(protocol, JSON.stringify({ minSample: 3 }));
    const unreadable = spawn("--evidence", join(dir, "missing.json"));
    expectSpawnExit(unreadable, 2, "unreadable");
    expect(unreadable.out).toBe("");
    expectSpawnExit(
      spawn("--scenario", "sustained", "--protocol", protocol),
      2,
      "protocol",
    );
    expectSpawnExit(spawn(), 2, "no source");
    expectSpawnExit(spawn("--scenario", "nothing"), 2, "unknown scenario");
    expectSpawnExit(
      spawn("--scenario", "spike", "--evidence", protocol),
      2,
      "both sources",
    );
    expectSpawnExit(
      spawn("--scenario", "spike", "--fast"),
      2,
      "unknown option",
    );
  });
});
