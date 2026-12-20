#!/usr/bin/env bun
/**
 * Run one round task as the protocol's local worker: a `conflict.resolve`,
 * `review.respond` or `ci.repair` work-order frame on stdin, its
 * `*.proposed` or `worker.refused` reply frame on stdout
 * (`lib/round-tasks/run.ts`). The level-1 loop (`drive-local.ts`) calls the
 * same entry point in process.
 *
 * Usage:
 *   round-task.ts --output-root <dir>  < order.json
 *
 *   --output-root DIR  the absolute directory the order's relative
 *                      `execution.outputDir` is under
 *
 * Exit codes, from the worker exit-code table:
 *   0  a `*.proposed` reply is on stdout
 *   1  a `worker.refused` reply is on stdout
 *   2  the frame is not a work order this worker reads (`invalid-request`)
 *   4  the frame's version is not one this worker reads (`version-incompatible`)
 *   11 an internal defect; stderr says what
 */
import { isAbsolute } from "node:path";
import { currentMs } from "../../../../../plugin/shared/time.ts";
import { ExitError, runMain } from "../../../../../plugin/shared/drive/cli.ts";
import { commandAgent } from "./lib/round-tasks/agent.ts";
import { WORKER_EXIT } from "./lib/round-tasks/orders.ts";
import { runRoundTask } from "./lib/round-tasks/run.ts";

/** The protocol's cap on one order frame. */
const FRAME_MAX_BYTES = 64 * 1024;

const FRAME_READ_TIMEOUT_MS = 30_000;

async function readFrame(): Promise<unknown> {
  const reader = Bun.stdin.stream().getReader();
  const bytes = Buffer.alloc(FRAME_MAX_BYTES);
  let length = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("stdin read timed out")),
      FRAME_READ_TIMEOUT_MS,
    );
  });
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), deadline]);
      if (done) return JSON.parse(bytes.toString("utf8", 0, length));
      if (length + value.byteLength > bytes.length)
        throw new ExitError(
          WORKER_EXIT.invalidRequest,
          "the frame exceeds 64 KiB",
        );
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => undefined);
  }
}

export async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const at = argv.indexOf("--output-root");
  const outputRoot = at === -1 ? undefined : argv[at + 1];
  if (
    outputRoot === undefined ||
    !isAbsolute(outputRoot) ||
    argv.length !== 2
  ) {
    console.error(
      "usage: round-task.ts --output-root <absolute dir> < order.json",
    );
    return WORKER_EXIT.invalidRequest;
  }
  let frame: unknown;
  try {
    frame = await readFrame();
  } catch (error) {
    console.error(`invalid-request: ${String(error)}`);
    return WORKER_EXIT.invalidRequest;
  }
  const result = await runRoundTask(frame, {
    agent: commandAgent(currentMs),
    outputRoot,
    nowMs: currentMs,
  });
  if (result.reply !== null) console.log(JSON.stringify(result.reply));
  if (result.error !== undefined) console.error(result.error);
  return result.exit;
}

if (import.meta.main) runMain("round-task.ts", main);
