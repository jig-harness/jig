// Scope: the configuration-fit rule that a pickup's test database names both
// its major and its connection variables, at most eight of them.
import { describe, expect, test } from "bun:test";
import { testPostgresFindings } from "../../../../packages/harness/src/skills/audit/lib/config-cross-field.ts";

const findings = (config: Record<string, unknown>) =>
  testPostgresFindings(config).map(({ id, severity, message }) => ({
    id,
    severity,
    message,
  }));

describe("a pickup's test database declaration", () => {
  test("is read as unset only when omitted", () => {
    expect(findings({})).toEqual([]);
    expect(findings({ dispatch: {} })).toEqual([]);
    expect(findings({ dispatch: null })).toEqual([]);
    expect(findings({ dispatch: { test_postgres: undefined } })).toEqual([]);
    // Non-mapping shapes are reported by schema type checking.
    expect(findings({ dispatch: { test_postgres: "pg16" } })).toEqual([]);
    expect(findings({ dispatch: { test_postgres: [] } })).toEqual([]);
  });

  test("rejects null, empty, and all-null declarations", () => {
    expect(findings({ dispatch: { test_postgres: null } })).toEqual([
      {
        id: "rule:dispatch.test_postgres",
        severity: "error",
        message: expect.stringContaining("cannot be null"),
      },
    ]);
    expect(findings({ dispatch: { test_postgres: {} } })).toEqual([
      {
        id: "rule:dispatch.test_postgres",
        severity: "error",
        message: expect.stringContaining("major and url_env are missing"),
      },
    ]);
    expect(
      findings({ dispatch: { test_postgres: { major: null, url_env: null } } }),
    ).toEqual([
      {
        id: "rule:dispatch.test_postgres",
        severity: "error",
        message: expect.stringContaining("major and url_env are missing"),
      },
    ]);
  });

  test("needs both its major and its connection variables", () => {
    expect(findings({ dispatch: { test_postgres: { major: 16 } } })).toEqual([
      {
        id: "rule:dispatch.test_postgres",
        severity: "error",
        message: expect.stringContaining("url_env is missing"),
      },
    ]);
    expect(
      findings({ dispatch: { test_postgres: { major: 16, url_env: null } } }),
    ).toEqual([
      {
        id: "rule:dispatch.test_postgres",
        severity: "error",
        message: expect.stringContaining("url_env is missing"),
      },
    ]);
    expect(
      findings({
        dispatch: { test_postgres: { url_env: ["TEST_DATABASE_URL"] } },
      }),
    ).toEqual([
      {
        id: "rule:dispatch.test_postgres",
        severity: "error",
        message: expect.stringContaining("major is missing"),
      },
    ]);
    expect(
      findings({
        dispatch: {
          test_postgres: { major: null, url_env: ["TEST_DATABASE_URL"] },
        },
      }),
    ).toEqual([
      {
        id: "rule:dispatch.test_postgres",
        severity: "error",
        message: expect.stringContaining("major is missing"),
      },
    ]);
    expect(
      findings({
        dispatch: {
          test_postgres: { major: 16, url_env: ["TEST_DATABASE_URL"] },
        },
      }),
    ).toEqual([]);
  });

  test("carries at most eight connection variable names", () => {
    const names = Array.from({ length: 9 }, (_, i) => `TEST_${i}_DATABASE_URL`);
    expect(
      findings({
        dispatch: { test_postgres: { major: 16, url_env: names } },
      }),
    ).toEqual([
      {
        id: "rule:dispatch.test_postgres.url_env",
        severity: "error",
        message: expect.stringContaining("at most 8"),
      },
    ]);
    expect(
      findings({
        dispatch: { test_postgres: { major: 16, url_env: names.slice(0, 8) } },
      }),
    ).toEqual([]);
  });
});
