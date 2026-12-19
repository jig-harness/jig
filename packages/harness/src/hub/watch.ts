import { setTimeout as delay } from "node:timers/promises";
import {
  isViewerError,
  isWatchRecord,
  viewerError,
  viewerExit,
} from "@jig/protocol/bindings/cli";
import type {
  ErrorEnvelope,
  ViewerHelloReply,
  ViewerRowUpdate,
  ViewerSnapshotReply,
  WatchRecord,
} from "@jig/protocol/contract";
import { cliRequest, type WatchOptions } from "./arguments.ts";
import type { HubClient } from "./client.ts";
import { watchCursorFile } from "./cursor-file.ts";
import { ioReason } from "./io-errors.ts";
import { completeBatch, type CompleteBatch, readBatch } from "./watch-batch.ts";

const PAGE_LIMIT = 200;
const SNAPSHOT_LIMIT = 500;
const RECONNECT_CODES = new Set([
  "deadline-passed",
  "dependency-unavailable",
  "hub-busy",
  "rate-limited",
]);
const MAX_RECONNECT_RETRIES = 8;
const MIN_RECONNECT_MS = 250;
const MAX_RECONNECT_MS = 10_000;

/**
 * Returns the next reconnect delay. The delay stays at or above the minimum
 * and at most the maximum backoff, and an undefined result means the retry
 * budget is spent.
 */
export function reconnectDelay(
  retries: number,
  random: () => number = Math.random,
): number | undefined {
  if (retries >= MAX_RECONNECT_RETRIES) return undefined;
  const ceiling = Math.min(
    MAX_RECONNECT_MS,
    MIN_RECONNECT_MS * 2 ** Math.min(retries + 1, 6),
  );
  return MIN_RECONNECT_MS + random() * (ceiling - MIN_RECONNECT_MS);
}

type Grant = Pick<
  ViewerHelloReply["payload"],
  "grantRevision" | "grantExpiresAtMs" | "scopeDigest" | "serverTimeMs"
>;
type Write = (text: string) => Promise<void>;
type CursorFile = Awaited<ReturnType<typeof watchCursorFile>>;

interface Watch {
  client: HubClient;
  options: WatchOptions;
  signal: AbortSignal;
  output: Write;
  file: CursorFile;
  grant: Grant;
  expiresAt: number;
  cursor: string | undefined;
  streamSeq: number;
}

function problem(
  code: ErrorEnvelope["payload"]["code"],
  reason: string,
): ErrorEnvelope {
  return viewerError(code, reason);
}

function sameGrant(
  watch: Watch,
  grant: Pick<Grant, "grantRevision" | "scopeDigest">,
): boolean {
  return (
    grant.grantRevision === watch.grant.grantRevision &&
    grant.scopeDigest === watch.grant.scopeDigest
  );
}

function allowedRows(watch: Watch, rows: ViewerRowUpdate[]): boolean {
  return rows.every(
    (row) =>
      watch.options.repo === undefined || row.repoId === watch.options.repo,
  );
}

async function emit(
  watch: Watch,
  records: WatchRecord[],
  cursor?: string,
): Promise<void> {
  watch.signal.throwIfAborted();
  if (performance.now() >= watch.expiresAt)
    throw problem("grant-stale", "The viewer grant expired before output.");
  if (!records.every(isWatchRecord))
    throw problem(
      "internal-defect",
      "The Hub watch could not encode a versioned record.",
    );
  const text = records.map((record) => `${JSON.stringify(record)}\n`).join("");
  await watch.output(text).catch((error: unknown) => {
    throw problem(
      "dependency-unavailable",
      ioReason("Could not write watch output", error),
    );
  });
  if (cursor !== undefined)
    await watch.file.save(cursor).catch((error: unknown) => {
      throw problem(
        "dependency-unavailable",
        ioReason("Could not save the watch cursor", error),
      );
    });
  watch.cursor = cursor;
}

async function snapshotPage(watch: Watch, pageCursor: string | undefined) {
  const result = await watch.client.call(
    "viewer.snapshot",
    cliRequest("viewer.snapshot", {
      views: ["work"],
      ...(watch.options.repo === undefined
        ? {}
        : { repoFilter: watch.options.repo }),
      ...(pageCursor === undefined ? {} : { pageCursor }),
      limit: PAGE_LIMIT,
    }),
  );
  if (!result.ok) throw result.error;
  const value = result.reply.payload;
  if (!sameGrant(watch, value) || !allowedRows(watch, value.rows))
    throw problem(
      "grant-changed",
      "The snapshot no longer matches the authorized watch.",
    );
  watch.expiresAt = Math.min(watch.expiresAt, result.expiresAt);
  return result.reply;
}

function nextSnapshotPage(
  value: ViewerSnapshotReply["payload"],
  fetched: Set<string>,
): string {
  const next = value.page.nextCursor;
  if (next === null || fetched.has(next) || value.rows.length === 0)
    throw problem(
      "internal-defect",
      "The Hub returned inconsistent snapshot pagination.",
    );
  fetched.add(next);
  return next;
}

async function snapshot(watch: Watch): Promise<void> {
  const rows: ViewerRowUpdate[] = [];
  let first: ViewerSnapshotReply["payload"] | undefined;
  let pageCursor: string | undefined;
  const fetched = new Set<string>();
  for (;;) {
    const reply = await snapshotPage(watch, pageCursor);
    const value = reply.payload;
    first ??= value;
    if (value.page.watermarkRevision !== first.page.watermarkRevision)
      throw problem(
        "internal-defect",
        "The watch snapshot pages came from different revisions.",
      );
    const remaining = SNAPSHOT_LIMIT - rows.length;
    rows.push(...value.rows.slice(0, remaining));
    if (!value.page.hasMore || rows.length === SNAPSHOT_LIMIT) {
      watch.streamSeq = first.streamSeq;
      await emit(
        watch,
        [
          {
            kind: "watch.snapshot",
            v: 1,
            id: reply.id,
            payload: {
              cursor: first.cursor,
              streamSeq: first.streamSeq,
              grantRevision: value.grantRevision,
              scopeDigest: value.scopeDigest,
              grantExpiresAtMs: value.grantExpiresAtMs,
              serverTimeMs: value.serverTimeMs,
              complete: !value.page.hasMore && value.rows.length <= remaining,
              rows,
            },
          },
        ],
        first.cursor,
      );
      return;
    }
    pageCursor = nextSnapshotPage(value, fetched);
  }
}

async function reset(
  watch: Watch,
  reason: Extract<WatchRecord, { kind: "watch.reset" }>["payload"]["reason"],
  grant: Grant,
  expiresAt: number,
): Promise<void> {
  if (
    grant.grantRevision < watch.grant.grantRevision ||
    (!sameGrant(watch, grant) && reason !== "grant-narrowed")
  )
    throw problem(
      "grant-changed",
      "The Hub authorization changed during the watch.",
    );
  watch.grant = grant;
  watch.expiresAt = expiresAt;
  await emit(watch, [
    {
      kind: "watch.reset",
      v: 1,
      id: crypto.randomUUID(),
      payload: {
        reason,
        grantRevision: grant.grantRevision,
        scopeDigest: grant.scopeDigest,
        serverTimeMs: grant.serverTimeMs,
      },
    },
  ]);
  await watch.file.clear().catch((error: unknown) => {
    throw problem(
      "dependency-unavailable",
      ioReason("Could not clear the watch cursor after reset", error),
    );
  });
}

/** Returns whether the next poll is a transport retry of the same cursor. */
async function recoverPoll(
  watch: Watch,
  error: ErrorEnvelope,
  retries: number,
): Promise<boolean> {
  const { code, retryMs } = error.payload;
  if (code === "cursor-expired") {
    const hello = await watch.client.hello();
    if (!hello.ok) throw hello.error;
    await reset(watch, code, hello.reply.payload, hello.expiresAt);
    return false;
  }
  if (!RECONNECT_CODES.has(code) || performance.now() >= watch.expiresAt)
    throw error;
  const backoff = reconnectDelay(retries);
  if (backoff === undefined) throw error;
  const wait = Math.max(backoff, retryMs ?? 0);
  await delay(
    Math.min(wait, Math.max(0, watch.expiresAt - performance.now())),
    undefined,
    { signal: watch.signal },
  );
  if (performance.now() >= watch.expiresAt)
    throw problem(
      "grant-stale",
      "The viewer grant expired while reconnecting.",
    );
  return true;
}

type BatchPayload = Extract<WatchRecord, { kind: "watch.batch" }>["payload"];

/** A new revision starts above the committed sequence; only an empty reply may repeat it. */
function followsCommitted(
  watch: Watch,
  first: BatchPayload,
  parts: number,
): boolean {
  const empty =
    parts === 1 && first.updates.length === 0 && first.removals.length === 0;
  return empty
    ? first.streamSeq >= watch.streamSeq
    : first.streamSeq > watch.streamSeq;
}

async function publishBatch(
  watch: Watch,
  batch: Extract<CompleteBatch, { kind: "complete" }>,
): Promise<void> {
  const first = batch.records[0]?.payload;
  const last = batch.records.at(-1)?.payload;
  if (
    first === undefined ||
    last === undefined ||
    !sameGrant(watch, first) ||
    batch.records.some((record) => !allowedRows(watch, record.payload.updates))
  )
    throw problem(
      "grant-changed",
      "The change batch no longer matches the authorized watch.",
    );
  if (!followsCommitted(watch, first, batch.records.length))
    throw problem(
      "internal-defect",
      "The Hub returned an inconsistent watch batch.",
    );
  watch.streamSeq = last.streamSeq;
  watch.expiresAt = Math.min(watch.expiresAt, batch.expiresAt);
  await emit(watch, batch.records, batch.cursor);
}

async function follow(watch: Watch): Promise<void> {
  let retries = 0;
  while (!watch.signal.aborted) {
    const cursor = watch.cursor;
    if (cursor === undefined) {
      await snapshot(watch);
      continue;
    }
    const batch = await completeBatch(
      watch.client,
      cursor,
      await readBatch(watch.client, cursor),
    );
    switch (batch.kind) {
      case "error":
        if (await recoverPoll(watch, batch.error, retries)) {
          retries++;
          continue;
        }
        break;
      case "reset":
        await reset(
          watch,
          batch.payload.scopeInvalidation?.reason ?? "scope-changed",
          batch.payload,
          batch.expiresAt,
        );
        break;
      case "complete":
        await publishBatch(watch, batch);
        break;
    }
    retries = 0;
  }
}

export async function runWatch(
  client: HubClient,
  options: WatchOptions,
  signal: AbortSignal,
  output: Write,
): Promise<ErrorEnvelope | undefined> {
  let file: CursorFile;
  try {
    file = await watchCursorFile(options.cursorFile);
  } catch (error) {
    return problem(
      "invalid-cursor",
      ioReason("Could not read a valid Hub cursor from the file", error),
    );
  }
  try {
    const hello = await client.hello();
    if (!hello.ok) throw hello.error;
    if (!hello.reply.payload.capabilities.includes("work.read"))
      throw problem("outside-scope", "The viewer token lacks work.read.");
    await follow({
      client,
      options,
      signal,
      output,
      file,
      grant: hello.reply.payload,
      expiresAt: hello.expiresAt,
      cursor: options.startCursor ?? file.cursor,
      streamSeq: 0,
    });
  } catch (error) {
    if (signal.aborted) return undefined;
    if (!isViewerError(error))
      return problem("internal-defect", "The Hub watch failed locally.");
    if (viewerExit(error.payload.code) === 3) {
      try {
        await file.clear();
      } catch (cause) {
        return problem(
          error.payload.code,
          `${error.payload.reason} ${ioReason("Could not clear the watch cursor", cause)}`.slice(
            0,
            512,
          ),
        );
      }
    }
    return error;
  }
  return undefined;
}
