/**
 * A drive pass's watch on its own pull request through the hub's change feed
 * ([design/control-plane.md § The change feed](../../../design/control-plane.md#the-change-feed)).
 *
 * The pass calls `changes` with the host's watch credential, which can call
 * `changes` and `read` (of pull requests only) within the host's scope and
 * nothing else. The answer names the kinds of fact that moved, never the
 * facts: the pass reads those through `read` (`pass-read.ts`) where the hub
 * serves its copy, and from the forge itself where it does not. A host with
 * no `hub` in its machine file, or not enrolled in the hub it names, has no
 * watch, and its drive passes poll.
 */
import { readMachineConfig } from "../../dispatch/lib/machine-config.ts";
import { isMapping } from "../../shared/config-layers.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import type { BudgetGovernor } from "../../shared/outbound/budget.ts";
import { failedBy } from "../../shared/outbound/failure.ts";
import {
  CHANGE_KINDS,
  type ChangeKind,
  isChangeKind,
} from "../core/change-kinds.ts";
import { callHub } from "./client.ts";
import { readHubCredentials } from "./credentials.ts";

/** The hub this host enrolled in, pinned, and its watch credential. */
export interface HubWatch {
  readonly target: { readonly url: string; readonly fingerprint: string };
  readonly credential: string;
}

/**
 * The host's watch, `null` when its machine file names no hub, and a
 * failure when it names one this host cannot watch: no enrollment, or an
 * enrollment in another hub.
 */
export function hostHubWatch(
  machineFile?: string,
  credentialsFile?: string,
): Outcome<HubWatch | null, "unusable"> {
  const machine = readMachineConfig(machineFile);
  if (!machine.ok) return failed("unusable", machine.failure.reason);
  const hub = machine.value?.hub;
  if (hub === undefined) return ok(null);
  const credentials = readHubCredentials(credentialsFile);
  if (!credentials.ok) return failed("unusable", credentials.failure.reason);
  const enrolled = credentials.value;
  if (enrolled === null)
    return failed("unusable", "this host is not enrolled in its hub");
  if (enrolled.url !== hub.url || enrolled.fingerprint !== hub.fingerprint)
    return failed(
      "unusable",
      "this host's enrollment names another hub than its machine file",
    );
  return ok({
    target: { url: hub.url, fingerprint: hub.fingerprint },
    credential: enrolled.watchCredential,
  });
}

/** One pull request a pass watches. */
export interface WatchedPull {
  /** `owner/name`. */
  readonly repository: string;
  readonly pull: number;
}

/** What one `changes` call said: the cursor to send next, and the kinds of the pull request that moved (none: nothing did). */
export interface WatchAnswer {
  readonly cursor: string;
  readonly moved: readonly ChangeKind[];
}

export interface WatchCall extends WatchSend {
  /** The cursor the previous answer gave; null for the first call. */
  readonly cursor: string | null;
  /** How long the hub may hold the call when nothing has moved. */
  readonly holdMs: number;
}

/** The kinds `entry` names for `pull`, every kind for one this release does not know. */
function entryKinds(entry: Record<string, unknown>): readonly ChangeKind[] {
  const { kinds } = entry;
  if (!Array.isArray(kinds) || !kinds.every(isChangeKind)) return CHANGE_KINDS;
  return kinds;
}

function samePull(entry: Record<string, unknown>, pull: WatchedPull): boolean {
  return (
    entry.kind === "pull" &&
    typeof entry.repository === "string" &&
    entry.repository.toLowerCase() === pull.repository.toLowerCase() &&
    entry.pull === pull.pull
  );
}

/** The answer's cursor and the kinds that moved for `pull`; null when the answer is not one. */
export function readWatchAnswer(
  body: unknown,
  pull: WatchedPull,
): WatchAnswer | null {
  if (
    !isMapping(body) ||
    typeof body.cursor !== "string" ||
    body.cursor === "" ||
    !Array.isArray(body.changes)
  )
    return null;
  // A resynchronization (a first call, an expired cursor, a subscription the
  // cursor did not cover) means every kind moved once.
  if (body.resync !== undefined)
    return { cursor: body.cursor, moved: CHANGE_KINDS };
  const moved = new Set<ChangeKind>();
  for (const entry of body.changes) {
    if (!isMapping(entry)) return null;
    if (samePull(entry, pull))
      for (const kind of entryKinds(entry)) moved.add(kind);
  }
  return {
    cursor: body.cursor,
    moved: CHANGE_KINDS.filter((kind) => moved.has(kind)),
  };
}

/** How one call under the watch credential is sent: its deadline, and a test's transport and budget. */
export interface WatchSend {
  readonly timeoutMs: number;
  readonly fetchImpl?: typeof fetch;
  readonly governor?: BudgetGovernor;
}

/** One `call` to the hub under the watch credential, for `pull` alone, with `body` beside its target: one request to the hub. */
export function callAsWatch(
  watch: HubWatch,
  call: "changes" | "read",
  pull: WatchedPull,
  body: Record<string, unknown>,
  send: WatchSend,
) {
  return callHub<unknown>(
    watch.target,
    call,
    {
      targets: [{ kind: "pull", repository: pull.repository, pull: pull.pull }],
      ...body,
    },
    {
      credential: watch.credential,
      timeoutMs: Math.max(1, Math.floor(send.timeoutMs)),
      ...(send.fetchImpl === undefined ? {} : { fetchImpl: send.fetchImpl }),
      ...(send.governor === undefined ? {} : { governor: send.governor }),
    },
  );
}

/** One `changes` call for one pull request, under the watch credential; one request to the hub and none to the forge. */
export async function watchPull(
  watch: HubWatch,
  pull: WatchedPull,
  call: WatchCall,
): Promise<Outcome<WatchAnswer>> {
  const answer = await callAsWatch(
    watch,
    "changes",
    pull,
    {
      ...(call.cursor === null ? {} : { cursor: call.cursor }),
      holdMs: Math.max(0, Math.floor(call.holdMs)),
    },
    call,
  );
  if (!answer.ok)
    return answer.failure.protocolCode === undefined
      ? answer
      : failedBy(answer.failure.protocolCode, answer.failure);
  const read = readWatchAnswer(answer.value.body, pull);
  return read === null
    ? failed("invalid", "the hub's changes answer is not one")
    : ok(read);
}
