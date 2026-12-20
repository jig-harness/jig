import { expect, test } from "bun:test";
import { enumerateThreads } from "../../../../packages/harness/src/skills/resolve-review-comments/enumerate-threads.ts";
import type { run } from "../../../../plugin/shared/proc.ts";

test("enumeration does not label or publish a failed producer's partial stream", async () => {
  let calls = 0;
  const execute: typeof run = async () => {
    calls++;
    return {
      code: 7,
      stdout: "partial",
      stderr: "failed",
      timedOut: false,
      bufferExceeded: false,
      spawnFailed: false,
      stderrTail: "",
    };
  };
  expect(await enumerateThreads(["123"], execute)).toEqual({
    code: 7,
    stdout: "",
  });
  expect(calls).toBe(1);
});

test("enumeration feeds literal NDJSON to the labeler and propagates its failure", async () => {
  const stream = '{"body":"`code` $(literal) $HOME"}\n';
  const answer = {
    stdout: "",
    stderr: "",
    timedOut: false,
    bufferExceeded: false,
    spawnFailed: false,
    stderrTail: "",
  };
  const labelled: unknown[] = [];
  expect(
    await enumerateThreads(
      ["123", "--bots-only"],
      async () => ({ ...answer, code: 0, stdout: stream }),
      async (skill, script, args, options) => {
        labelled.push({ skill, script, args, stdin: options?.stdin });
        return { ...answer, code: 1, stdout: "partial label" };
      },
    ),
  ).toEqual({ code: 1, stdout: "" });
  expect(labelled).toEqual([
    {
      skill: "drive-pr",
      script: "self-inflicted",
      args: ["123"],
      stdin: stream,
    },
  ]);
});
