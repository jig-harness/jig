import { describe, expect, test } from "bun:test";
import {
  parseDurationMs,
  parseStudyProcedures,
  validateProcedureDefinition,
} from "./schema.ts";
import { buildCiEfficiencyYaml } from "./test-fixtures.ts";
import { parseStrictYaml } from "./yaml.ts";

function parsedCiEfficiency(): Record<string, unknown> {
  const parsed = parseStrictYaml(buildCiEfficiencyYaml(), "procedure.yaml");
  if (!parsed.ok) throw new Error(parsed.failure.reason);
  return parsed.value as Record<string, unknown>;
}

describe("procedure definition and study schema validation", () => {
  test("parses valid durations and rejects invalid ones", () => {
    expect(parseDurationMs("5m", "budget.timeout", "study.yaml")).toEqual({
      ok: true,
      value: 300_000,
    });
    expect(parseDurationMs("10m", "budget.timeout", "procedure.yaml")).toEqual({
      ok: true,
      value: 600_000,
    });
    expect(parseDurationMs("30s", "budget.timeout", "procedure.yaml")).toEqual({
      ok: true,
      value: 30_000,
    });
    const bad = parseDurationMs("0m", "budget.timeout", "procedure.yaml");
    expect(bad.ok).toBe(false);
    const badText = parseDurationMs(
      "forever",
      "budget.timeout",
      "procedure.yaml",
    );
    expect(badText.ok).toBe(false);
  });

  test("accepts valid ci/efficiency definition with and without discovery", () => {
    const withDisc = validateProcedureDefinition(
      parsedCiEfficiency(),
      "ci/efficiency/procedure.yaml",
    );
    expect(withDisc.ok).toBe(true);
    const withoutDisc = parsedCiEfficiency();
    delete withoutDisc.discovery;
    const result = validateProcedureDefinition(
      withoutDisc,
      "ci/efficiency/procedure.yaml",
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.discovery).toBeNull();
    }
  });

  test("rejects unknown keys and attempts to grant access or set destinations", () => {
    const withUnknown = { ...parsedCiEfficiency(), extra_field: true };
    const r1 = validateProcedureDefinition(withUnknown, "procedure.yaml");
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.failure.code).toBe("unknown-key");

    const withGrant = { ...parsedCiEfficiency(), grants: ["repo.write"] };
    const r2 = validateProcedureDefinition(withGrant, "procedure.yaml");
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.failure.code).toBe("unauthorized");

    const badAccess = {
      ...parsedCiEfficiency(),
      access: ["snapshot.read", "repo.write"],
    };
    const r3 = validateProcedureDefinition(badAccess, "procedure.yaml");
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.failure.code).toBe("unauthorized");

    const badOutput = { ...parsedCiEfficiency(), outputs: ["github-comment"] };
    const r4 = validateProcedureDefinition(badOutput, "procedure.yaml");
    expect(r4.ok).toBe(false);
    if (!r4.ok) expect(r4.failure.code).toBe("unauthorized");

    const badReader = {
      ...parsedCiEfficiency(),
      context: ["changed_paths", "live_tracker"],
    };
    const r5 = validateProcedureDefinition(badReader, "procedure.yaml");
    expect(r5.ok).toBe(false);
    if (!r5.ok) expect(r5.failure.code).toBe("unauthorized");
  });

  test("rejects publisher attempts to mark identity, code, permissions or outputs overridable", () => {
    for (const forbidden of [
      "name",
      "version",
      "requires.procedure_api",
      "check.program",
      "check.runtime",
      "agent.instructions",
      "agent.profile",
      "access",
      "outputs",
      "discovery.title",
    ]) {
      const def = { ...parsedCiEfficiency(), overridable: [forbidden] };
      const res = validateProcedureDefinition(def, "procedure.yaml");
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.failure.code).toBe("undeclared-override");
        expect(res.failure.field).toBe("overridable");
      }
    }
  });

  test("rejects nested catalog/uses inside a catalog procedure definition", () => {
    const nested = { ...parsedCiEfficiency(), uses: "other/ci/efficiency" };
    const res = validateProcedureDefinition(
      nested,
      "ci/efficiency/procedure.yaml",
      {
        forbidCatalogFields: true,
      },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.failure.code).toBe("nested-source");
  });

  test("rejects duplicate instance ids, both uses and definition, and missing pins in study.yaml", () => {
    const dupIds = parseStudyProcedures(
      [
        "procedures:",
        "  catalogs:",
        "    engineering:",
        "      repository: example/maintenance",
        "      revision: '0123456789abcdef0123456789abcdef01234567'",
        "  enabled:",
        "    - id: service-tests",
        "      uses: engineering/ci/efficiency",
        "    - id: service-tests",
        "      uses: engineering/ci/efficiency",
      ].join("\n"),
      "study.yaml",
    );
    expect(dupIds.ok).toBe(false);
    if (!dupIds.ok) expect(dupIds.failure.code).toBe("duplicate-key");

    const floatingPin = parseStudyProcedures(
      [
        "procedures:",
        "  catalogs:",
        "    engineering:",
        "      repository: example/maintenance",
        "      revision: main",
        "  enabled:",
        "    - id: service-tests",
        "      uses: engineering/ci/efficiency",
      ].join("\n"),
      "study.yaml",
    );
    expect(floatingPin.ok).toBe(false);
    if (!floatingPin.ok) expect(floatingPin.failure.code).toBe("missing-pin");

    const bothSources = parseStudyProcedures(
      [
        "procedures:",
        "  catalogs:",
        "    engineering:",
        "      repository: example/maintenance",
        "      revision: '0123456789abcdef0123456789abcdef01234567'",
        "  enabled:",
        "    - id: service-tests",
        "      uses: engineering/ci/efficiency",
        "      definition:",
        "        version: 1",
      ].join("\n"),
      "study.yaml",
    );
    expect(bothSources.ok).toBe(false);
    if (!bothSources.ok) expect(bothSources.failure.code).toBe("invalid-type");
  });
});
