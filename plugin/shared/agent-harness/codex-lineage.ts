/**
 * Codex subagent lineage and role extraction from rollout `session_meta`
 * records, shared between session telemetry (`session-telemetry.ts`) and
 * pass-usage subagent discovery (`codex.ts`).
 *
 * A Codex rollout's `session_meta` records identify a subagent in three forms:
 * 1. `payload.source.subagent.thread_spawn.parent_thread_id` (multi-agent
 *    spawn, carrying an optional `agent_role` beside or on `payload`);
 * 2. `payload.session_id` naming another session than the first record's own
 *    `payload.id` (the tree root);
 * 3. a later `session_meta` record carrying the parent session's `payload.id`.
 */
import { normalizeRoleKey } from "./role-key.ts";

type Line = Record<string, unknown>;

/** A Codex session id: a canonical lowercase UUID. */
const CODEX_SESSION_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The canonical lowercase UUID at the end of a rollout file name (`...-<uuid>.jsonl`), or `null`. */
const ROLLOUT_UUID_RE =
  /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

function mapping(value: unknown): Line | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Line)
    : null;
}

/** A valid Codex session UUID in lowercase, or `null`. */
function codexSessionId(value: unknown): string | null {
  const id = typeof value === "string" ? value.toLowerCase() : null;
  return id !== null && CODEX_SESSION_RE.test(id) ? id : null;
}

/** The session UUID carried by a Codex rollout filename, or `null`. */
export function codexRolloutSessionId(name: string): string | null {
  const match = ROLLOUT_UUID_RE.exec(name);
  return match?.[1] === undefined ? null : match[1].toLowerCase();
}

/** The normalized role a subagent's own `session_meta` payload names; `null` when none is recorded. */
function codexSubagentRole(payload: Line): string | null {
  const source = mapping(payload.source);
  const rawSubagent = source?.subagent;
  const subagent = mapping(rawSubagent);
  const spawn = mapping(subagent?.thread_spawn);
  const candidates: unknown[] = [
    payload.agent_role,
    spawn?.agent_role,
    subagent?.agent_role,
    typeof rawSubagent === "string" ? rawSubagent : null,
    subagent?.other,
  ];
  for (const candidate of candidates) {
    const key = normalizeRoleKey(candidate);
    if (key !== null) return key;
  }
  return null;
}

/** Parent session UUID named by a subagent's opening `session_meta` payload, preferring root `session_id` over direct `thread_spawn.parent_thread_id`. */
function openingParent(payload: Line, own: string | null): string | null {
  const root = codexSessionId(payload.session_id);
  if (root !== null && root !== own) return root;
  const source = mapping(payload.source);
  const spawn = mapping(mapping(source?.subagent)?.thread_spawn);
  const spawnParent = codexSessionId(spawn?.parent_thread_id);
  return spawnParent !== null && spawnParent !== own ? spawnParent : null;
}

/**
 * Which session a Codex rollout belongs to, and which role it ran as, from its
 * `session_meta` records.
 */
export class CodexLineage {
  own: string | null = null;
  parent: string | null = null;
  role: string | null = null;

  meta(payload: Line): void {
    const id = codexSessionId(payload.id);
    if (this.own === null && this.parent === null) {
      this.own = id;
      this.parent = openingParent(payload, id);
      this.role = codexSubagentRole(payload);
      return;
    }
    if (
      this.own !== null &&
      this.parent === null &&
      id !== null &&
      id !== this.own
    )
      this.parent = id;
  }
}
