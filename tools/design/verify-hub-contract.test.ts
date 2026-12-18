import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DOCUMENTS } from "../../packages/protocol/src/contract/index.ts";
import {
  type ContractReport,
  fixtures,
  judges,
  samples,
  verifyHubContract,
} from "./verify-hub-contract.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const INPUT_SET = "design/hub-protocol/contract-inputs.json";

const emptyReport = (): ContractReport => ({
  failures: [],
  counts: {
    definitions: 0,
    fixtures: 0,
    valid: 0,
    hostile: 0,
    opaque: 0,
    synthesized: 0,
  },
  timings: {},
});

describe("the portable contract against the frozen inputs", () => {
  test("the declarations reproduce the frozen contract and both validators agree", async () => {
    const report = await verifyHubContract(ROOT);
    expect(report.failures).toEqual([]);
    const frozen = DOCUMENTS.reduce((n, doc) => {
      const file = join(ROOT, "design/hub-protocol/schemas", doc.file);
      return (
        n + Object.keys(JSON.parse(readFileSync(file, "utf8")).$defs).length
      );
    }, 0);
    expect(report.counts.definitions).toBe(frozen);
    expect(report.counts.valid).toBeGreaterThanOrEqual(frozen);
    expect(report.counts.hostile).toBeGreaterThan(report.counts.valid);
    expect(report.counts.opaque).toBeGreaterThan(0);
  }, 60_000);

  test("the input set digests the schemas the declarations reproduce", () => {
    const set = JSON.parse(readFileSync(join(ROOT, INPUT_SET), "utf8")) as {
      inputs: { path: string }[];
    };
    expect(set.inputs.map((i) => i.path)).toContain(
      "design/hub-protocol/schemas",
    );
  });

  test("a declaration that drifts from the frozen schema fails", async () => {
    const drifted = DOCUMENTS.map((doc) =>
      doc.file === "common.schema.json"
        ? {
            ...doc,
            definitions: {
              ...doc.definitions,
              // A plain JSON Schema object is a valid declaration too.
              idToken: {
                type: "string",
                minLength: 1,
                maxLength: 64,
                pattern: "^[A-Za-z0-9._-]+$",
              },
            },
          }
        : doc,
    );
    const report = await verifyHubContract(ROOT, drifted);
    expect(report.failures).toContain(
      "common.schema.json#/$defs/idToken: the declaration does not reproduce the frozen schema",
    );
  }, 60_000);
});

describe("the old and new comparison catches a wrong validator", () => {
  test("one that coerces, overflows, admits unknown keys or changes the value", async () => {
    const setup = await verifyHubContract(ROOT);
    expect(setup.failures).toEqual([]);
    const report = emptyReport();
    const j = await judges(ROOT, DOCUMENTS, report.failures);
    const harvested = new Map<string, unknown[]>();
    fixtures(ROOT, j, harvested, report.failures);
    expect(report.failures).toEqual([]);
    const accept = () => true;
    j.fresh.set("epochMs", accept);
    // An old validator refusing for the wrong reason: the sample proves nothing.
    j.why.set("durationMs", () => new Set(["required"]));
    j.fresh.set("hostLeaveRequest", accept);
    const envelope = j.fresh.get("errorEnvelope");
    if (envelope === undefined) throw new Error("no errorEnvelope validator");
    // A reader that drops a map key it does not know.
    j.fresh.set("errorEnvelope", (value) => {
      const details = (value as { payload?: { details?: unknown } } | null)
        ?.payload?.details;
      if (typeof details === "object" && details !== null)
        delete (details as Record<string, unknown>).aB;
      return envelope(value);
    });
    samples(j, harvested, report);
    const text = report.failures.join("\n");
    expect(text).toContain(
      "epochMs : integer sent as a string: old refuses, new accepts",
    );
    expect(text).toContain(
      "epochMs : 2^53 (integer overflow): old refuses, new accepts",
    );
    expect(text).toMatch(
      /hostLeaveRequest \/: unknown key \w+ beside \w+: old refuses, new accepts/,
    );
    expect(text).toContain("errorEnvelope /payload/details: opaque keys");
    expect(text).toContain("validation changed the value");
    expect(text).toContain(
      "durationMs : integer sent as a string: refused for required, not for type",
    );
  }, 60_000);
});
