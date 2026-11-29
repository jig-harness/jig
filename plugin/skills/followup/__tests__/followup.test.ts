import { expect, test } from "bun:test";
import { isAbsentWorkflowGroup } from "../scripts/followup.ts";

const response = (httpStatus: number) => ({
  code: 1,
  stdout: "",
  stderr: "gh: Validation Failed (HTTP 422)",
  timedOut: false,
  spawnFailed: false,
  bufferExceeded: false,
  httpStatus,
});

test("continues past a job-level concurrency group for ahead_of_run", () => {
  expect(
    isAbsentWorkflowGroup(
      "repos/{owner}/{repo}/actions/concurrency_groups/deploy?ahead_of_run=42",
      response(422),
    ),
  ).toBe(true);
});

test("keeps other validation failures unreadable", () => {
  expect(
    isAbsentWorkflowGroup(
      "repos/{owner}/{repo}/actions/runs/42/concurrency_groups?per_page=100",
      response(422),
    ),
  ).toBe(false);
});
