// Scope: the configured producer jobs of the selection audit: a failed
// producer whose job listing ends before its upload step is still named, and a
// listing with unreadable step rows or repeated job ids is incomplete.
import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GhTransport } from "../../modules/M10-environments-deploy/reference/external-preconditions/deadline.ts";
import { cleanupTemporary, tempDir } from "./audit-fixtures.ts";
import {
  configuredProducerJob,
  failedProducersFromRun,
  MAIN_PRODUCER_STEP,
  producerEvidenceGaps,
  readAuditFailures,
} from "./records.ts";

afterAll(cleanupTemporary);

describe("failed producer jobs", () => {
  test("a failed configured producer whose steps end before its upload step is still named", () => {
    const api: GhTransport = () => ({
      ok: true,
      stdout: JSON.stringify({
        total_count: 2,
        jobs: [
          {
            id: 1,
            name: "packages (linux)",
            status: "completed",
            conclusion: "failure",
            steps: [
              { name: "Run package boundary checks", conclusion: "failure" },
            ],
          },
          {
            id: 2,
            name: "gates",
            status: "completed",
            conclusion: "failure",
            steps: [
              { name: "Require every selected job", conclusion: "failure" },
            ],
          },
        ],
      }),
      stderr: "",
    });
    const failed = failedProducersFromRun(
      "example/repo",
      "9",
      "1",
      api,
      30_000,
      MAIN_PRODUCER_STEP,
      (name) => name === "packages (linux)",
    );
    expect(failed.names).toEqual(["packages (linux)"]);
    expect(
      producerEvidenceGaps(readAuditFailures({ auditDir: tempDir() }), failed),
    ).toEqual(["failed job packages (linux) produced no failure records"]);
  });

  test("configuredProducerJob matches the job names a workflow configures to record", () => {
    const dir = tempDir("jig-producer-jobs-");
    const workflow = join(dir, "gates.yml");
    const open = "$" + "{{";
    writeFileSync(
      workflow,
      [
        "jobs:",
        "  gate-set:",
        `    name: gates (linux, ${open} matrix.part }}${open} matrix.shard && format(' {0}', matrix.shard) || '' }})`,
        "    steps:",
        `      - name: ${MAIN_PRODUCER_STEP}`,
        "  packages:",
        "    name: packages (linux)",
        "    steps:",
        `      - name: ${MAIN_PRODUCER_STEP}`,
        "  formal-proofs:",
        `    name: formal proofs (linux, ${open} matrix.part }})`,
        "    steps:",
        `      - name: ${MAIN_PRODUCER_STEP}`,
        "  gates:",
        "    name: gates",
        "    steps:",
        "      - name: Require every selected job",
        "",
      ].join("\n"),
    );
    const matches = configuredProducerJob(workflow, MAIN_PRODUCER_STEP);
    expect(matches).toBeDefined();
    expect(matches?.("gates (linux, tests 1)")).toBe(true);
    expect(matches?.("gates (linux, checks)")).toBe(true);
    expect(matches?.("packages (linux)")).toBe(true);
    // Each leg of a matrix records under its own name.
    for (const leg of ["lean", "models", "faults"])
      expect(matches?.(`formal proofs (linux, ${leg})`)).toBe(true);
    expect(matches?.("gates")).toBe(false);
    expect(matches?.("selection audit")).toBe(false);
    expect(
      configuredProducerJob(join(dir, "missing.yml"), MAIN_PRODUCER_STEP),
    ).toBeUndefined();
  });

  test("a job listing with malformed step rows or repeated job ids is incomplete", () => {
    const api =
      (jobs: unknown[]): GhTransport =>
      () => ({
        ok: true,
        stdout: JSON.stringify({ total_count: jobs.length, jobs }),
        stderr: "",
      });
    const failedJob = (id: number, steps: unknown) => ({
      id,
      name: "packages (linux)",
      status: "completed",
      conclusion: "failure",
      steps,
    });
    for (const steps of [
      [null],
      [{ name: 5, conclusion: "failure" }],
      [{ name: MAIN_PRODUCER_STEP, conclusion: 1 }],
    ])
      expect(
        failedProducersFromRun(
          "example/repo",
          "9",
          "1",
          api([failedJob(1, steps)]),
          30_000,
          MAIN_PRODUCER_STEP,
          () => true,
        ),
      ).toMatchObject({ names: [], complete: false });
    expect(
      failedProducersFromRun(
        "example/repo",
        "9",
        "1",
        api([
          failedJob(1, []),
          {
            ...failedJob(1, []),
            name: "formal proofs (linux, lean)",
          },
        ]),
        30_000,
        MAIN_PRODUCER_STEP,
        () => true,
      ),
    ).toMatchObject({ names: [], complete: false });
  });
});
