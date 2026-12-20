// Scope: the standalone harness's reading of `agy -p` stream-json output: a
// structured error event is never accepted as a success.
import { expect, test } from "bun:test";
import { classifyAntigravityFailure } from "../../../packages/harness/src/antigravity.ts";

test("classifies NDJSON error events instead of accepting a following SUCCESS result", () => {
  const streamError = {
    code: 0,
    signal: null,
    stdout: [
      JSON.stringify({
        event: "error",
        error: {
          message:
            "tool action command(rm) requires approval and was soft-denied",
        },
      }),
      JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          structured_output: { verdict: "approve" },
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      }),
    ].join("\n"),
    stderr: "",
  };
  expect(classifyAntigravityFailure(streamError)?.code).toBe(
    "effect-forbidden",
  );
  const errorOnly = {
    code: 1,
    signal: null,
    stdout: JSON.stringify({
      event: "error",
      error: "authentication required: not signed in",
    }),
    stderr: "",
  };
  expect(classifyAntigravityFailure(errorOnly)?.code).toBe(
    "authority-unverified",
  );
  const errorThenBareError = {
    code: 1,
    signal: null,
    stdout: [
      JSON.stringify({
        event: "error",
        error: "429 quota exhausted",
      }),
      JSON.stringify({
        event: "result",
        result: { status: "ERROR" },
      }),
    ].join("\n"),
    stderr: "",
  };
  expect(classifyAntigravityFailure(errorThenBareError)?.code).toBe(
    "dependency-unavailable",
  );
});
