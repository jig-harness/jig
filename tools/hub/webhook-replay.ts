#!/usr/bin/env bun
/**
 * Replays recorded GitHub deliveries against a running hub's webhook
 * listener at a steady rate, and prints how long each took to be
 * acknowledged: the real-time measurement of "20 deliveries a second for a
 * minute, acknowledged within 1 second at the 99th percentile".
 *
 * Each delivery is sent with a fresh delivery id and signed with the
 * newest secret in the secrets file, as GitHub signs one, so every one is
 * admitted rather than taken for a duplicate. The recorded deliveries are
 * a JSON Lines file of `{ "event": "...", "body": { ... } }`; without one,
 * synthetic check-run deliveries over a handful of repositories are sent.
 * A body is sent again with a field added (`jig_replay`), so a body
 * replayed under a fresh id is still a new body to the hub.
 *
 * Usage:
 *   bun tools/hub/webhook-replay.ts --url <http://host:port> --secrets <file>
 *     [--recorded <file.jsonl>] [--rate 20] [--seconds 60]
 *
 * Prints the answers' statuses, then p50 and p99 in milliseconds; exits 1
 * when p99 is 1 second or more, or when any answer is not 2xx.
 */
import { readFileSync } from "node:fs";
import { cli, strictOptions } from "../../lib/cli.ts";
import { signBody } from "../../plugin/hub/core/webhook-signature.ts";

const USAGE =
  "Usage: bun tools/hub/webhook-replay.ts --url <http://host:port> --secrets <file> [--recorded <file.jsonl>] [--rate 20] [--seconds 60]";

interface Recorded {
  readonly event: string;
  readonly body: Record<string, unknown>;
}

/** A refused command line or input, which `cli` prints and exits 2 for. */
class ReplayError extends Error {
  override name = "ReplayError";
}

/** One line of a recorded-deliveries file, checked. */
function recordedLine(line: string, at: number): Recorded {
  const value: unknown = JSON.parse(line);
  const entry =
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};
  const { event, body } = entry;
  if (
    typeof event !== "string" ||
    typeof body !== "object" ||
    body === null ||
    Array.isArray(body)
  )
    throw new ReplayError(
      `line ${at + 1} is not { "event": "...", "body": { ... } }`,
    );
  return { event, body: body as Record<string, unknown> };
}

function recordedDeliveries(path: string | undefined): Recorded[] {
  if (path === undefined)
    return Array.from({ length: 7 }, (_, n) => ({
      event: "check_run",
      body: {
        action: "completed",
        check_run: { id: n, conclusion: "success" },
        repository: { full_name: `acme/repo-${n}` },
      },
    }));
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map(recordedLine);
}

/** The value at `fraction` of sorted `values`. */
function percentile(values: readonly number[], fraction: number): number {
  return values[Math.max(0, Math.ceil(values.length * fraction) - 1)] ?? 0;
}

interface ReplayOptions {
  readonly endpoint: string;
  readonly secret: string;
  readonly recorded: readonly Recorded[];
  readonly rate: number;
  readonly total: number;
}

/** The newest secret in a secrets file. */
function newestSecret(path: string): string {
  const secret = readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .at(-1);
  if (secret === undefined) throw new ReplayError(`${path} holds no secret`);
  return secret;
}

/** The command line's options, or a usage error. */
function options(): ReplayOptions {
  const { values } = strictOptions(
    {
      options: {
        url: { type: "string" },
        secrets: { type: "string" },
        recorded: { type: "string" },
        rate: { type: "string", default: "20" },
        seconds: { type: "string", default: "60" },
      },
    },
    USAGE,
  );
  if (values.url === undefined || values.secrets === undefined)
    throw new ReplayError(USAGE);
  const rate = Number(values.rate);
  const seconds = Number(values.seconds);
  if (!(rate > 0) || !(seconds > 0))
    throw new ReplayError(`--rate and --seconds must be above 0\n${USAGE}`);
  const recorded = recordedDeliveries(values.recorded);
  if (recorded.length === 0) throw new ReplayError("no recorded deliveries");
  return {
    endpoint: `${values.url.replace(/\/+$/, "")}/webhooks/github`,
    secret: newestSecret(values.secrets),
    recorded,
    rate,
    total: Math.round(rate * seconds),
  };
}

/** Sends delivery `n`, signed, under a fresh id; its status and how long its answer took. */
async function sendOne(
  replay: ReplayOptions,
  runId: string,
  n: number,
): Promise<{ status: number; took: number }> {
  const { event, body } = replay.recorded[
    n % replay.recorded.length
  ] as Recorded;
  const bytes = new TextEncoder().encode(
    JSON.stringify({ ...body, jig_replay: `${runId}-${n}` }),
  );
  const headers = {
    "content-type": "application/json",
    "x-github-event": event,
    "x-github-delivery": `${runId}-${n}`,
    "x-hub-signature-256": `sha256=${await signBody(replay.secret, bytes)}`,
  };
  const sent = performance.now();
  const answer = await fetch(replay.endpoint, {
    method: "POST",
    headers,
    body: bytes,
  });
  await answer.arrayBuffer();
  return { status: answer.status, took: performance.now() - sent };
}

async function main(): Promise<number> {
  const replay = options();
  const runId = crypto.randomUUID();
  const sending: Promise<{ status: number; took: number }>[] = [];
  const start = performance.now();
  for (let n = 0; n < replay.total; n++) {
    const wait = start + (n * 1000) / replay.rate - performance.now();
    if (wait > 0) await Bun.sleep(wait);
    sending.push(sendOne(replay, runId, n));
  }
  const answers = await Promise.all(sending);
  const statuses = new Map<number, number>();
  for (const { status } of answers)
    statuses.set(status, (statuses.get(status) ?? 0) + 1);
  const took = answers.map((answer) => answer.took).sort((a, b) => a - b);
  const p99 = percentile(took, 0.99);
  console.log(
    `${replay.total} deliveries at ${replay.rate}/s: ${[...statuses]
      .map(([status, count]) => `${count}×${status}`)
      .join(", ")}`,
  );
  console.log(
    `p50 ${percentile(took, 0.5).toFixed(1)} ms, p99 ${p99.toFixed(1)} ms`,
  );
  const allAcknowledged = answers.every(
    ({ status }) => status >= 200 && status < 300,
  );
  return p99 < 1000 && allAcknowledged ? 0 : 1;
}

if (import.meta.main) cli(main);
