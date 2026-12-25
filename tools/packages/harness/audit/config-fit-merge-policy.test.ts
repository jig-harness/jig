/**
 * The audit's configuration check accepts `pull_requests.merge.when_ready` as
 * the Hub's key and warns for the delegated-merge keys no component on the
 * hosted Hub reads.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  checkConfig,
  loadSchema,
} from "../../../../packages/harness/src/skills/audit/lib/schema.ts";
import { cleanEnv, runScript, scratchRepo } from "./helpers.ts";

const schema = loadSchema();
const repos: string[] = [];
afterAll(() => {
  for (const r of repos) rmSync(r, { recursive: true, force: true });
});

function audit(config: string) {
  const dir = scratchRepo({ ".config/jig.yaml": config });
  repos.push(dir);
  const run = runScript(
    "config-fit.ts",
    ["--offline", "--json"],
    dir,
    cleanEnv(),
  );
  if (run.code === 2) throw new Error(run.err);
  return JSON.parse(run.out) as {
    findings: { id: string; severity: string; message: string }[];
  };
}

describe("config-fit: pull_requests.merge keys", () => {
  test("accepts when_ready as the Hub's repository-only boolean", () => {
    expect(
      schema.fields.find((f) => f.path === "pull_requests.merge.when_ready"),
    ).toMatchObject({
      type: "boolean",
      default: false,
      repository_only: true,
      read_by: ["hub"],
    });
    expect(
      checkConfig({ pull_requests: { merge: { when_ready: true } } }, schema),
    ).toEqual([]);
  });

  test("reports the merge keys the hosted Hub does not read, and accepts when_ready", () => {
    const report = audit(`pull_requests:
  merge:
    when_ready: true
    mode: shadow
    identity:
      app_id: 123
      installation_id: 456
    classes:
      - name: small-fixes
        max_size: small
        max_changed_lines: 50
        required_checks: [verify]
        reviewer_check: review
`);
    expect(report.findings.filter((f) => f.id.startsWith("unknown:"))).toEqual(
      [],
    );
    const warnings = report.findings.filter((f) =>
      f.id.startsWith("no-effect:"),
    );
    expect(warnings.map((f) => [f.id, f.severity])).toEqual([
      ["no-effect:pull_requests.merge.mode", "warning"],
      ["no-effect:pull_requests.merge.identity.app_id", "warning"],
      ["no-effect:pull_requests.merge.identity.installation_id", "warning"],
      ["no-effect:pull_requests.merge.classes", "warning"],
    ]);
    expect(warnings.every((f) => f.message.includes("hosted Hub"))).toBe(true);
  });
});
