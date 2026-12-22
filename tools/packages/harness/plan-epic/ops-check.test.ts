/**
 * The repository's ops check: `plan_epic.ops_check_command`, run without a
 * shell with the child's key as its one argument, answering one JSON line.
 */

import { describe, expect, it } from "bun:test";
import type { RunOptions, RunResult } from "../../../../plugin/shared/proc.ts";
import { REPO_COMMAND_MAX_OUTPUT_BYTES } from "../../../../plugin/shared/repo-commands.ts";
import {
  OPS_CHECK_TIMEOUT_SEC,
  type OpsRunner,
  runOpsCheck,
} from "../../../../packages/harness/src/skills/plan-epic/lib/ops-check.ts";

const result = (over: Partial<RunResult> = {}): RunResult => ({
  code: 0,
  stdout: "",
  stderr: "",
  timedOut: false,
  bufferExceeded: false,
  spawnFailed: false,
  stderrTail: "",
  ...over,
});

/** A runner that answers with `answer` and records what it was asked to run. */
function runner(answer: RunResult | Error) {
  const calls: Array<{ argv: string[]; options: RunOptions }> = [];
  const run: OpsRunner = async (argv, options) => {
    calls.push({ argv, options });
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { run, calls };
}

const check = async (
  answer: RunResult | Error,
  command = ["bun", "ops.ts"],
) => {
  const { run } = runner(answer);
  return runOpsCheck(command, "ENG-2", run);
};

const said = (line: string) => result({ stdout: `${line}\n` });

describe("runOpsCheck", () => {
  it("runs the command's words and the child's key, as one argv with no shell, under a deadline and an output bound", async () => {
    const { run, calls } = runner(said('{"complete":true,"evidence":"done"}'));
    await runOpsCheck(["bun", "ops.ts", "--env", "prod"], "#12", run);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv).toEqual(["bun", "ops.ts", "--env", "prod", "#12"]);
    expect(calls[0]?.options.timeoutSec).toBe(OPS_CHECK_TIMEOUT_SEC);
    expect(calls[0]?.options.maxBufferBytes).toBe(
      REPO_COMMAND_MAX_OUTPUT_BYTES,
    );
  });

  it("passes a key that looks like shell syntax as one argument", async () => {
    const { run, calls } = runner(said('{"complete":false}'));
    await runOpsCheck(["check"], "ENG-2; rm -rf /", run);
    expect(calls[0]?.argv).toEqual(["check", "ENG-2; rm -rf /"]);
  });

  it("answers complete only for complete true with evidence", async () => {
    expect(
      await check(said('{"complete": true, "evidence": " rollout verified "}')),
    ).toEqual({ status: "complete", evidence: "rollout verified" });
  });

  it("reads one line of JSON among blank lines", async () => {
    expect(
      await check(result({ stdout: '\n{"complete":true,"evidence":"e"}\n\n' })),
    ).toEqual({ status: "complete", evidence: "e" });
  });

  it("keeps the child open when it said complete without evidence", async () => {
    for (const line of [
      '{"complete":true}',
      '{"complete":true,"evidence":""}',
      '{"complete":true,"evidence":"   "}',
      '{"complete":true,"evidence":7}',
    ])
      expect(await check(said(line))).toEqual({
        status: "unchecked",
        reason: "the ops check said complete without evidence",
      });
  });

  it("answers incomplete for complete false, with its evidence when it gave some", async () => {
    expect(
      await check(said('{"complete":false,"evidence":"staging only"}')),
    ).toEqual({ status: "incomplete", evidence: "staging only" });
    expect(await check(said('{"complete":false}'))).toEqual({
      status: "incomplete",
      evidence: null,
    });
  });

  it("is unchecked for an empty answer, several lines or a line that is not the answer", async () => {
    const cases: Array<[RunResult, string]> = [
      [result({ stdout: "" }), "exactly one line"],
      [result({ stdout: "\n \n" }), "exactly one line"],
      [
        result({
          stdout:
            '{"complete":true,"evidence":"a"}\n{"complete":true,"evidence":"b"}\n',
        }),
        "exactly one line",
      ],
      [said("done"), "not JSON"],
      [said("{"), "not JSON"],
      [said('["complete"]'), "did not answer"],
      [said('{"complete":"yes","evidence":"e"}'), "did not answer"],
      [said('{"evidence":"e"}'), "did not answer"],
      [said("null"), "did not answer"],
    ];
    for (const [answer, why] of cases) {
      const out = await check(answer);
      expect(out.status).toBe("unchecked");
      expect(out.status === "unchecked" ? out.reason : "").toContain(why);
    }
  });

  it("keeps evidence that spans lines out of the planner's messages", async () => {
    const out = await check(
      said('{"complete":true,"evidence":"line one\\nline two"}'),
    );
    expect(out).toEqual({
      status: "unchecked",
      reason: "the ops check's evidence spans more than one line",
    });
  });

  it("is unchecked after a non-zero exit, whatever it printed", async () => {
    expect(
      await check(
        result({ code: 2, stdout: '{"complete":true,"evidence":"e"}\n' }),
      ),
    ).toEqual({ status: "unchecked", reason: "the ops check exited 2" });
  });

  it("shows a bounded line of what the check said when it fails", async () => {
    const failed = await check(
      result({ code: 2, stderr: `\n  boom: ledger missing\nsecond line\n` }),
    );
    expect(failed).toEqual({
      status: "unchecked",
      reason: "the ops check exited 2 (boom: ledger missing)",
    });
    const long = await check(result({ code: 3, stderr: "x".repeat(500) }));
    const reason = long.status === "unchecked" ? long.reason : "";
    expect(reason).toBe(`the ops check exited 3 (${"x".repeat(200)}…)`);
    const coloured = await check(
      result({
        code: 4,
        stderr: "\u001b[31merror:\u001b[0m no\u0007 token\r\n",
      }),
    );
    expect(coloured).toEqual({
      status: "unchecked",
      reason: "the ops check exited 4 (error: no token)",
    });
    expect(await check(said("done now"))).toEqual({
      status: "unchecked",
      reason: "the ops check's line is not JSON (done now)",
    });
    const many = await check(result({ stdout: "first\nsecond\n" }));
    expect(many.status === "unchecked" ? many.reason : "").toBe(
      "the ops check did not print exactly one line of JSON (first)",
    );
  });

  it("is unchecked after a timeout, a failed start, oversized output or a runner that throws", async () => {
    expect(await check(result({ timedOut: true, code: 124 }))).toEqual({
      status: "unchecked",
      reason: `the ops check did not finish within ${OPS_CHECK_TIMEOUT_SEC}s`,
    });
    expect(await check(result({ spawnFailed: true, code: 127 }))).toEqual({
      status: "unchecked",
      reason: "the ops check could not be started",
    });
    expect(await check(result({ bufferExceeded: true }))).toEqual({
      status: "unchecked",
      reason: "the ops check printed more than 64 KiB",
    });
    const out = await check(new Error("EMFILE"));
    expect(out).toEqual({
      status: "unchecked",
      reason: "the ops check could not run: EMFILE",
    });
  });

  it("is unchecked for an empty command, without running anything", async () => {
    const { run, calls } = runner(said('{"complete":true,"evidence":"e"}'));
    expect(await runOpsCheck([], "ENG-2", run)).toEqual({
      status: "unchecked",
      reason: "the ops check command is empty",
    });
    expect(calls).toEqual([]);
  });
});
