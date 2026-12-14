/** The local capacity read runs beside the server so a transcript scan cannot block its other routes. */
import { join } from "node:path";
import { REVIEW_STAGE } from "../../shared/capacity/snapshot.ts";
import { validateSnapshot } from "../../shared/capacity/validate.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { collectCapacity } from "./capacity-collect.ts";
import type { DashboardCapacity } from "./dashboard-contract.ts";

const DAYS = 7;
const DEADLINE_MS = 20_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const REUSE_MS = 60_000;
const BUNFIG = join(import.meta.dir, "..", "..", "gc", "bunfig.toml");

export type CapacityReader = (
  nowMs: number,
) => Outcome<DashboardCapacity> | Promise<Outcome<DashboardCapacity>>;

const unavailable = () =>
  failed(
    "capacity-unreadable",
    "the host's capacity records could not be read",
  );

async function readCapacity(
  root: string,
  nowMs: number,
  signal: AbortSignal,
): Promise<Outcome<DashboardCapacity>> {
  // The executable, startup config, state root and report window come from
  // the server. No request parameter can change what files the read touches.
  const started = attempt(
    "capacity-unreadable",
    "capacity could not start",
    () =>
      Bun.spawn({
        cmd: [
          process.execPath,
          "--no-env-file",
          `--config=${BUNFIG}`,
          import.meta.path,
          root,
          String(nowMs),
        ],
        stdin: "ignore",
        stdout: "pipe",
        stderr: "inherit",
        signal,
        timeout: DEADLINE_MS,
        killSignal: "SIGKILL",
        maxBuffer: MAX_OUTPUT_BYTES,
      }),
  );
  if (!started.ok) return unavailable();
  const child = started.value;
  try {
    const [stdout, exit] = await Promise.all([
      new Response(child.stdout).text(),
      child.exited,
    ]);
    if (exit !== 0) return unavailable();
    const decoded = attempt(
      "capacity-unreadable",
      "capacity did not read as JSON",
      () => JSON.parse(stdout) as unknown,
    );
    if (!decoded.ok) return unavailable();
    const report = validateSnapshot(decoded.value);
    if (!report.ok) return unavailable();
    const { schema, generatedAt, window, stages, workers, unread } =
      report.value;
    return ok({
      schema,
      generatedAt,
      window,
      // Interactive sessions can include a worker's session, so only
      // sessions attributed to a dispatcher launch represent top-level work.
      stages: stages.filter(
        (s) => s.stage !== "interactive" && s.stage !== REVIEW_STAGE,
      ),
      ...(workers === undefined ? {} : { workers }),
      unread,
    });
  } catch (error) {
    return failed(
      "capacity-unreadable",
      "the host's capacity report did not read",
      error,
    );
  }
}

/** A server coalesces overlapping reads and briefly reuses the result in memory. */
export function localCapacityReader(
  root: string,
  signal: AbortSignal,
): CapacityReader {
  let latest:
    | { answer: Outcome<DashboardCapacity>; expires: number }
    | undefined;
  let pending: Promise<Outcome<DashboardCapacity>> | undefined;
  return (nowMs) => {
    if (latest !== undefined && performance.now() < latest.expires)
      return latest.answer;
    pending ??= readCapacity(root, nowMs, signal).then((answer) => {
      latest = { answer, expires: performance.now() + REUSE_MS };
      pending = undefined;
      return answer;
    });
    return pending;
  };
}

if (import.meta.main) {
  const [, , root, end] = process.argv;
  const nowMs = Number(end);
  if (root === undefined || !Number.isSafeInteger(nowMs)) {
    process.exitCode = 2;
  } else {
    const report = collectCapacity({
      root,
      nowMs,
      days: DAYS,
      consumptionOnly: true,
    });
    if (report.ok) console.log(JSON.stringify(report.value));
    else process.exitCode = 1;
  }
}
