/**
 * What a launch on a provider account used, read when its wrapper ends it:
 * every session the launch ran (its own pass's, and a drive's per-round
 * passes, `round-sessions.ts`) is found in its harness's transcripts under the
 * account's configuration directory, and the harness's `usage` operation reads
 * the tokens, the model and any reported cost from them
 * (`shared/agent-harness/transcript-usage.ts`). A session's subagents'
 * transcripts, where its harness files them apart (Claude Code's sidechain
 * files, Codex's child rollouts), are read with it, and their tokens are also
 * kept apart by role.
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

/** What a launch's subagents used: their share of the launch's tokens (counted in its usage too, never on top of it), and that share by the role each ran as where it was recorded. */
export interface SubagentUsage {
  tokens: number;
  byRole: Record<string, number>;
}

/** What a launch's sessions report it used, with what its subagents used of it. */
export interface LaunchUsageRead {
  /** The whole launch's usage, its subagents' requests included; `null` when nothing was read. */
  usage: PassUsage | null;
  /** The model the launch's own session transcripts named, excluding subagents; `null` when none was named or nothing was read. */
  sessionModel: string | null;
  /** `null` where the harness files no subagent transcripts apart, or none was read. */
  subagents: SubagentUsage | null;
}

const NOTHING_READ: LaunchUsageRead = {
  usage: null,
  sessionModel: null,
  subagents: null,
};

/** The role a subagent with no recorded role is counted under. */
const UNKNOWN_ROLE = "unknown";

/** The subagents' shares of the launch's tokens, by role. */
function subagentUsage(
  subagents: readonly { role: string | null }[],
  shares: readonly number[],
): SubagentUsage | null {
  if (subagents.length === 0) return null;
  const byRole = new Map<string, number>();
  let tokens = 0;
  for (const [index, subagent] of subagents.entries()) {
    // A subagent first to report no request used nothing of its own.
    const used = shares[index] ?? 0;
    if (used === 0) continue;
    const role = subagent.role ?? UNKNOWN_ROLE;
    byRole.set(role, (byRole.get(role) ?? 0) + used);
    tokens += used;
  }
  // Role names come from harness metadata and may be any string, including
  // `__proto__`; an ordinary object would treat that as a prototype mutation.
  const roles: Record<string, number> = Object.create(null) as Record<
    string,
    number
  >;
  for (const [role, value] of byRole) roles[role] = value;
  return { tokens, byRole: roles };
}

type Harness = NonNullable<ReturnType<typeof harnessNamed>>;

/** A session's transcript text and its subagents'; `null` when any is not found or the launch's texts pass `MOST_BYTES`. */
interface SessionTexts {
  text: string;
  subagents: { text: string; role: string | null }[];
}

/** Read one session's transcripts, skipping subagent paths already in `seen` and adding their size to `bytes`. */
function sessionTexts(
  harness: Harness,
  path: string,
  seen: Set<string>,
  bytes: { read: number },
): SessionTexts | null {
  const readText = (file: string): string | null => {
    bytes.read += statSync(file).size;
    return bytes.read > MOST_BYTES ? null : readFileSync(file, "utf8");
  };
  const text = readText(path);
  if (text === null) return null;
  const subagents: SessionTexts["subagents"] = [];
  const listed =
    harness.subagentTranscripts === undefined
      ? []
      : harness.subagentTranscripts(path, forEachDirEntry);
  // Subagents that could not be listed leave the launch's usage unknown, never undercounted.
  if (listed === null) return null;
  for (const subagent of listed) {
    if (seen.has(subagent.path)) continue;
    seen.add(subagent.path);
    const sub = readText(subagent.path);
    if (sub === null) return null;
    subagents.push({ text: sub, role: subagent.role });
  }
  return { text, subagents };
}

/** Every session's transcripts; `null` when any could not be read whole. */
function launchTexts(
  harness: Harness,
  record: Pick<LaunchRecord, "configDir" | "createdAt">,
  sessions: readonly string[],
): SessionTexts[] | null {
  const bytes = { read: 0 };
  const read: SessionTexts[] = [];
  try {
    const paths: string[] = [];
    for (const session of sessions) {
      const path = harness.transcript({
        configDir: record.configDir,
        session,
        startedMs: parseMs(record.createdAt),
        walk: forEachDirEntry,
      });
      // A session whose transcript is not found leaves the launch's cost unknown, never undercounted.
      if (path === null) return null;
      paths.push(path);
    }
    // Every top-level session path is registered upfront so a subagent rollout
    // that also appears in `sessions` is never read and counted a second time.
    const seen = new Set<string>(paths);
    for (const path of paths) {
      const texts = sessionTexts(harness, path, seen, bytes);
      if (texts === null) return null;
      read.push(texts);
    }
  } catch (error) {
    swallow(error, "a launch's transcript was not read for its usage");
    return null;
  }
  return read;
}

/** The sessions' and their subagents' transcripts, read as one. */
function readTogether(
  harness: Harness,
  texts: readonly SessionTexts[],
): LaunchUsageRead {
  const sessions = texts.map((t) => t.text);
  const subagents = texts.flatMap((t) => t.subagents);
  const sources = [...sessions, ...subagents.map((s) => s.text)];
  if (harness.usageBySource === undefined) {
    const usage = harness.usage(sources.join("\n"));
    return usage.ok
      ? { usage: usage.value, sessionModel: usage.value.model, subagents: null }
      : NOTHING_READ;
  }
  const read = harness.usageBySource(sources, sessions.length);
  if (!read.ok) return NOTHING_READ;
  const sessionModel =
    read.value.sessionModel !== undefined
      ? read.value.sessionModel
      : read.value.usage.model;
  return {
    usage: read.value.usage,
    sessionModel,
    subagents: subagentUsage(
      subagents,
      read.value.shares.slice(sessions.length),
    ),
  };
}

/**
 * What the launch's sessions report it used. Each session's subagents'
 * transcripts, where its harness files them apart, are read with it through
 * one request index: a request counts once in the whole, and a subagent's
 * apart as `subagents`.
 */
export function launchUsageRead(
  record: Pick<LaunchRecord, "vendor" | "configDir" | "createdAt">,
  sessions: readonly string[] | null,
): LaunchUsageRead {
  const harness = harnessNamed(record.vendor);
  if (sessions === null || harness === null || !harness.capabilities.usage)
    return NOTHING_READ;
  const texts = launchTexts(harness, record, sessions);
  if (texts === null || texts.length === 0) return NOTHING_READ;
  return readTogether(harness, texts);
}

/** What the launch's sessions report it used; `null` when nothing was read. */
export function launchUsage(
  record: Pick<LaunchRecord, "vendor" | "configDir" | "createdAt">,
  sessions: readonly string[] | null,
): PassUsage | null {
  return launchUsageRead(record, sessions).usage;
}
