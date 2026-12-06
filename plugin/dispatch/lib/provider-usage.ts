/**
 * What a launch on a provider account used, read when its wrapper ends it:
 * every session the launch ran (its own pass's, and a drive's per-round
 * passes, `round-sessions.ts`) is found in its harness's transcripts under the
 * account's configuration directory, and the harness's `usage` operation reads
 * the tokens, the model and any reported cost from them
 * (`shared/agent-harness/transcript-usage.ts`).
 *
 * A launch with no session, any session whose transcript is not found, a
 * harness that reads no usage, or transcripts too large to read whole,
 * reports no usage: its cost is unknown
 * and its day keeps its reservation.
 */
import { readFileSync, statSync } from "node:fs";
import { harnessNamed } from "../../shared/agent-harness/index.ts";
import { swallow } from "../../shared/errors.ts";
import type { PassUsage } from "../../shared/outbound/provider-cost.ts";
import { parseMs } from "../../shared/time.ts";
import { forEachDirEntry } from "../../skills/drive-pr/scripts/lib/quota/types.ts";
import { stateRoot } from "../receipts.ts";
import type { LaunchRecord } from "./launches.ts";
import { ROUND_SESSIONS_MAX, readRoundSessions } from "./round-sessions.ts";
import { existingStateDb } from "./state.ts";

/** The most transcript text one launch's usage is read from. */
const MOST_BYTES = 64 * 1024 * 1024;

/** The sessions a launch ran: its own pass's, the one its program printed, and a drive's per-round passes. */
export function launchSessions(
  record: Pick<LaunchRecord, "id" | "sessionId">,
  printed: string | null,
  root = stateRoot(),
  /** Keep the sessions a full round list names, though its cost cannot be known whole. */
  retained = false,
): string[] | null {
  const sessions = new Set<string>();
  if (typeof record.sessionId === "string") sessions.add(record.sessionId);
  if (printed !== null) sessions.add(printed);
  try {
    const row = existingStateDb(root)
      ?.query("SELECT sessions FROM launches WHERE id = ?")
      .get(record.id) as { sessions: string | null } | null | undefined;
    const rounds = readRoundSessions(row?.sessions);
    // A full list was truncated: sessions are missing, so the cost cannot be known.
    if (!retained && rounds.length >= ROUND_SESSIONS_MAX) return null;
    for (const round of rounds) sessions.add(round.session);
  } catch (error) {
    swallow(error, "a launch's round sessions were not read for its usage");
  }
  return [...sessions];
}

/** What the launch's sessions report it used; `null` when nothing was read. */
export function launchUsage(
  record: Pick<LaunchRecord, "vendor" | "configDir" | "createdAt">,
  sessions: readonly string[] | null,
): PassUsage | null {
  if (sessions === null) return null;
  const harness = harnessNamed(record.vendor);
  if (harness === null || !harness.capabilities.usage) return null;
  const texts: string[] = [];
  let bytes = 0;
  for (const session of sessions) {
    const path = harness.transcript({
      configDir: record.configDir,
      session,
      startedMs: parseMs(record.createdAt),
      walk: forEachDirEntry,
    });
    // A session whose transcript is not found leaves the launch's cost unknown, never undercounted.
    if (path === null) return null;
    try {
      bytes += statSync(path).size;
      if (bytes > MOST_BYTES) return null;
      texts.push(readFileSync(path, "utf8"));
    } catch (error) {
      swallow(error, "a launch's transcript was not read for its usage");
      return null;
    }
  }
  if (texts.length === 0) return null;
  const usage = harness.usage(texts.join("\n"));
  return usage.ok ? usage.value : null;
}
