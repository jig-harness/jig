/**
 * The names the process runtime never passes on to a pass, and a credential
 * command's variables may never take: a credential, a directory, a session
 * marker, or what changes the program that runs.
 */
import {
  credentialVariables,
  directoryVariables,
  isSessionMarker,
} from "../../../../../plugin/shared/agent-harness/index.ts";
import { HOOK_WORKTREE_ENV } from "../worktree-hooks.ts";

const BLOCKED = new Set([
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "CLAUDECODE",
  "JIG_LAUNCH",
  // A drive's own choice of the targeted local checks, which only its driver
  // sets: a credential command's value would opt in a drive nobody opted in.
  "JIG_TARGETED_CHECKS",
  // A pass carrying it would be read as a worktree hook's leftover.
  HOOK_WORKTREE_ENV,
  "PATH",
  "BASH_ENV",
  "ENV",
  "NODE_OPTIONS",
  "BUN_OPTIONS",
]);

/** Whether the process runtime never passes `name` on: a credential, a directory, a session marker, or what changes the program that runs. */
export function isBlockedVariable(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    BLOCKED.has(upper) ||
    directoryVariables().some((v) => v.toUpperCase() === upper) ||
    credentialVariables().some((v) => v.toUpperCase() === upper) ||
    isSessionMarker(name) ||
    isSessionMarker(upper) ||
    /^(CODEX_|LD_|DYLD_)/.test(upper)
  );
}
