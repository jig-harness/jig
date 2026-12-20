import { expect, test } from "bun:test";
import { isAbsentWorkflowGroup } from "../../../../packages/harness/src/skills/followup/followup.ts";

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

test("reads a 422 from the error body when no status was captured", () => {
  const { httpStatus: _captured, ...bare } = response(422);
  const path =
    "repos/{owner}/{repo}/actions/concurrency_groups/deploy?ahead_of_run=42";
  expect(
    isAbsentWorkflowGroup(path, {
      ...bare,
      stdout: '{"message":"Validation Failed","status":"422"}',
    }),
  ).toBe(true);
  expect(
    isAbsentWorkflowGroup(path, {
      ...bare,
      stdout: '{"message":"Server Error","status":"500"}',
    }),
  ).toBe(false);
  expect(isAbsentWorkflowGroup(path, bare)).toBe(false);
});

test("never reads a body status from a run that did not finish", () => {
  const { httpStatus: _captured, ...bare } = response(422);
  const path =
    "repos/{owner}/{repo}/actions/concurrency_groups/deploy?ahead_of_run=42";
  const body = '{"message":"Validation Failed","status":"422"}';
  for (const broken of [
    { timedOut: true },
    { spawnFailed: true },
    { bufferExceeded: true },
  ])
    expect(
      isAbsentWorkflowGroup(path, { ...bare, stdout: body, ...broken }),
    ).toBe(false);
});

test("keeps other validation failures unreadable", () => {
  expect(
    isAbsentWorkflowGroup(
      "repos/{owner}/{repo}/actions/runs/42/concurrency_groups?per_page=100",
      response(422),
    ),
  ).toBe(false);
});
