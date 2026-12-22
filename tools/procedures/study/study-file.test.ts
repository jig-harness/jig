import { describe, expect, test } from "bun:test";
import { cpSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "../canonical.ts";
import { CEILINGS } from "../contract.ts";
import { settled } from "../pilot/test-pilot.ts";
import { scratchRepo } from "../test-repo.ts";
import { departures, readStudy } from "./study-file.ts";
import type { ResolvedProcedure } from "../resolve/types.ts";
import { privateCopy } from "./test-study.ts";

const PILOT = join(import.meta.dir, "../pilot/study");
const PROTOCOL = readFileSync(
  join(import.meta.dir, "../../../docs/procedure-pilot.md"),
  "utf8",
).replace(/\s+/g, " ");

/** What the protocol says at `form`'s one group. */
const stated = (form: RegExp): string => {
  const found = form.exec(PROTOCOL)?.[1];
  expect({ form: String(form), found: found !== undefined }).toEqual({
    form: String(form),
    found: true,
  });
  return found as string;
};

describe("the template beside the pilot's study", () => {
  test("holds the numbers and commits the protocol froze", () => {
    const study = settled(readStudy(privateCopy()));
    expect(study.range).toEqual({
      end: stated(/changes ending at Jig commit `([0-9a-f]{40})` inclusive/),
      base: stated(/ancestor `([0-9a-f]{40})` as exclusive base/),
      count: Number(stated(/Use the (\d+) first-parent changes/)),
    });
    expect(`${study.seed}/<instance>/<full head hash>`).toBe(
      stated(/SHA-256 of UTF-8 `([^`]+)`/),
    );
    expect(study.sample).toBe(Number(stated(/Take the first (\d+) or all/)));
    expect(study.criteria).toEqual({
      minimum_pairs: Number(stated(/fewer than (\d+) complete pairs/)),
      most_introduced_alarms: 1,
      least_additions: 2,
    });
    stated(/more than (one) introduced false alarm/);
    stated(/at least (two) confirmed additions/);
  });

  test("is run under the limits the protocol froze", () => {
    const number = (form: RegExp) => Number(stated(form).replace(",", ""));
    expect({
      checkMs: number(/each judge session to (\d+) minutes/) * 60_000,
      inputTokens: number(/each request to ([\d,]+) input/),
      outputTokens: number(/and ([\d,]+) total generated tokens/),
      procedureMicros: number(/each procedure to \*\*US\$(\d+)\*\*/) * 1e6,
    }).toMatchObject({
      checkMs: CEILINGS.checkMs,
      inputTokens: CEILINGS.inputTokens,
      outputTokens: CEILINGS.outputTokens,
      procedureMicros: CEILINGS.procedureMicros,
    });
  });

  test("leaves the grader and the model's last day for a person to state", () => {
    const study = settled(readStudy(privateCopy()));
    expect(study.grader).toBeNull();
    expect(study.model_knowledge_ends).toBeNull();
    expect(study.instances).toEqual(["service-tests", "machine-defaults"]);
  });
});

describe("a study's departures from the pilot protocol", () => {
  const study = settled(readStudy(privateCopy()));

  test("are none in the template, whatever order its numbers are in", () => {
    expect(departures(study)).toEqual([]);
    const { minimum_pairs, ...others } = study.criteria;
    const criteria = { ...others, minimum_pairs };
    expect(departures({ ...study, criteria })).toEqual([]);
  });

  test("are named, so a lowered threshold cannot pass for the pilot's", () => {
    const criteria = { ...study.criteria, minimum_pairs: 1 };
    expect(departures({ ...study, criteria, sample: 5 })).toEqual([
      "sample",
      "criteria",
    ]);
  });

  const pilotDir = join(import.meta.dir, "../pilot");
  const asset = (root: string, path: string) => ({
    path,
    sha256: sha256(readFileSync(join(root, path))),
  });
  const machineProgram = () => [asset(join(pilotDir, "study"), "defaults.ts")];
  const machinePrompt = () => asset(join(pilotDir, "study"), "defaults.md");
  const serviceProgram = () =>
    ["check.ts", "evidence.ts", "findings.ts"].map((path) =>
      asset(join(pilotDir, "catalog/ci/efficiency"), path),
    );
  const servicePrompt = () =>
    asset(join(pilotDir, "catalog/ci/efficiency"), "judge.md");
  const procedure = (
    id: "service-tests" | "machine-defaults" | "another",
    over: {
      paths?: string[];
      timeoutMs?: number;
      profile?: string | null;
      context?: string[];
      program?: { path: string; sha256: string }[];
      prompt?: { path: string; sha256: string };
      origin?: "inline" | "catalog";
      qualifiedName?: string;
    } = {},
  ) =>
    ({
      id,
      requested: {
        executableSettings: {
          version: 1,
          name: id === "machine-defaults" ? "docs/defaults" : "ci/efficiency",
          requires: { procedure_api: 1 },
          triggers: ["manual"],
          selection: {
            source: "changes",
            paths:
              over.paths ??
              (id === "machine-defaults"
                ? ["plugin/**", "packages/harness/src/gc/**"]
                : ["**"]),
          },
          context:
            over.context ??
            (id === "machine-defaults"
              ? ["changed_paths", "configuration_reference", "setting_behavior"]
              : [
                  "changed_paths",
                  "test_ownership",
                  "validation_plan",
                  "workflow_scope",
                ]),
          check: { runtime: "bun" },
          agent:
            over.profile === null
              ? null
              : { profile: over.profile ?? "investigator" },
          access: ["judge.send", "snapshot.read"],
          budget: {
            timeoutMs: over.timeoutMs ?? 300_000,
            checkTimeoutMs: over.timeoutMs ?? 300_000,
            judgeTimeoutMs: over.timeoutMs ?? 300_000,
            inputTokens: null,
            outputTokens: null,
            procedureMicros: null,
          },
          outputs: ["local"],
          outcomes: {
            metric:
              id === "machine-defaults"
                ? "claim_matches_behavior"
                : "runner_minutes_per_merge",
          },
          parameters: {},
        },
      },
      executableAssets: {
        program:
          over.program ??
          (id === "machine-defaults" ? machineProgram() : serviceProgram()),
        instructions:
          over.prompt ??
          (id === "machine-defaults" ? machinePrompt() : servicePrompt()),
      },
      provenance: {
        origin:
          over.origin ?? (id === "machine-defaults" ? "inline" : "catalog"),
        qualifiedName:
          over.qualifiedName ??
          (id === "machine-defaults" ? "docs/defaults" : "ci/efficiency"),
      },
    }) as unknown as ResolvedProcedure;

  test("name its procedures, their selected paths, timeout override and judge profile", () => {
    const pilot = [procedure("service-tests"), procedure("machine-defaults")];
    expect(departures(study, pilot)).toEqual([]);
    expect(
      departures(study, [
        procedure("service-tests", { paths: ["services/example"] }),
        procedure("machine-defaults"),
      ]),
    ).toEqual(["selection"]);
    expect(
      departures(study, [
        procedure("service-tests"),
        procedure("machine-defaults", { timeoutMs: 600_000 }),
      ]),
    ).toEqual(["timeout"]);
    expect(
      departures(study, [
        procedure("service-tests", { profile: "reviewer" }),
        procedure("machine-defaults"),
      ]),
    ).toEqual(["profile"]);
    expect(departures(study, [procedure("service-tests")])).toEqual([
      "procedures",
    ]);
    expect(
      departures(study, [
        procedure("service-tests"),
        procedure("machine-defaults"),
        procedure("another"),
      ]),
    ).toEqual(["procedures"]);
  });

  test("name another context, check program, judge prompt or procedure source", () => {
    const pilot = [procedure("service-tests"), procedure("machine-defaults")];
    expect(departures(study, pilot)).toEqual([]);
    expect(
      departures(study, [
        procedure("service-tests", { context: ["changed_paths"] }),
        procedure("machine-defaults"),
      ]),
    ).toEqual(["settings"]);
    expect(
      departures(study, [
        procedure("service-tests"),
        procedure("machine-defaults", {
          program: [{ path: "defaults.ts", sha256: "0".repeat(64) }],
        }),
      ]),
    ).toEqual(["check"]);
    expect(
      departures(study, [
        procedure("service-tests", {
          prompt: { path: "judge.md", sha256: "0".repeat(64) },
        }),
        procedure("machine-defaults"),
      ]),
    ).toEqual(["prompt"]);
    expect(
      departures(study, [
        procedure("service-tests", { origin: "inline" }),
        procedure("machine-defaults"),
      ]),
    ).toEqual(["source"]);
    expect(
      departures(study, [
        procedure("service-tests"),
        procedure("machine-defaults", { qualifiedName: "docs/other" }),
      ]),
    ).toEqual(["source"]);
  });
});

describe("a study file", () => {
  const refusal = (edit: (text: string) => string): string => {
    const read = readStudy(privateCopy(edit));
    return read.ok
      ? "accepted"
      : `${read.failure.code}: ${read.failure.reason}`;
  };
  const swap = (from: string, to: string) => (text: string) =>
    text.replace(from, to);

  test("inside a Git working tree is refused", () => {
    const repo = scratchRepo();
    cpSync(PILOT, repo.dir, { recursive: true });
    const read = readStudy(join(repo.dir, "study.yaml"));
    expect(read.ok ? "" : read.failure.reason).toContain("Git working tree");
  });

  const refused: [what: string, edit: (text: string) => string, why: string][] =
    [
      [
        "with a key no study has",
        swap("  seed: pilot-v1", "  seed: pilot-v1\n  sede: other"),
        "sede is not a field",
      ],
      ["without a range", swap("  range:", "  ranges:"), "range is missing"],
      [
        "with an abbreviated commit",
        swap("798f8b3f1c6648dcc5431ab5128c7ddee6328eda", "798f8b3f"),
        "range is malformed",
      ],
      [
        "with an observation time that is none",
        swap('"2026-12-16T00:00:00Z"', '"last week"'),
        "observed_at",
      ],
      [
        "that speaks of a procedure it does not enable",
        swap("- instance: service-tests", "- instance: service-test"),
        "service-test",
      ],
      [
        "that gives one change two roles",
        (text) =>
          text
            .replace("development: []", `development: ["${"a".repeat(40)}"]`)
            .replace("incidents: []", `incidents: ["${"a".repeat(40)}"]`),
        "two roles",
      ],
      [
        "with a last day that is no date",
        swap("model_knowledge_ends: null", 'model_knowledge_ends: "June"'),
        "model_knowledge_ends",
      ],
      [
        "without a study section",
        (text) => text.slice(0, text.indexOf("# The study section")),
        "study",
      ],
    ];
  for (const [what, edit, why] of refused)
    test(`${what} is refused`, () => {
      const said = refusal(edit);
      expect(said).toStartWith("invalid-study: ");
      expect(said).toContain(why);
    });

  test("may name its places from where it lies", () => {
    const file = privateCopy(swap("/path/to/jig/.git", "../jig/.git"));
    const study = settled(readStudy(file));
    expect(study.git_dir).toBe(join(file, "../../jig/.git"));
  });
});
