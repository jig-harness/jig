/**
 * A provider account's original transcripts: what its harness keeps of
 * each session under the account's configuration directory (the
 * transcript, file snapshots, debug logs, history; the harness's
 * `sessionStores`), removed once Jig has read what it needs from them.
 *
 * The original can hold anything the pass printed or read, the resolved
 * credential included, and only the process that holds the credential can
 * mask it. So a provider account's `config_dir` is Jig's own: it keeps no
 * session there beyond the launch that made it.
 *
 * - **When the launch ends.** The process that holds the credential reads
 *   the launch's cost from its sessions' transcripts, keeps the redacted
 *   copy where the steward asks for one (`transcript-copy.ts`), records the
 *   exit, and then removes every entry of the harness's session stores that
 *   carries one of the launch's session ids (`removeLaunchTranscripts`).
 *   Entries of other sessions, which a concurrent launch on the account may
 *   be writing, are left alone.
 * - **After a crash.** A process that dies before that step leaves its
 *   sessions behind, with no redacted copy, since no other process holds
 *   the credential to mask them with. Each tick removes the whole of the
 *   harness's session stores of every provider account no launch record
 *   holds a stage on (`sweepProviderTranscripts`), so what a crash left is
 *   gone by the first tick that finds the account idle. An account that is
 *   never idle keeps a crashed launch's sessions until it is.
 *
 * Nothing here reaches outside the account's own directory, and a failure
 * only says so: the next tick tries again.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { harnessNamed } from "../../shared/agent-harness/index.ts";
import { swallow } from "../../shared/errors.ts";
import { forEachDirEntry } from "../../skills/drive-pr/scripts/lib/quota/types.ts";
import { holds, type LaunchRecord, readLaunches } from "./launches.ts";
import type { MachineAccount } from "./machine-config.ts";

/** The most entries one removal visits, so a directory of any size costs a bounded walk. */
const MOST_ENTRIES = 20_000;

/** Remove, under each of `stores` in `configDir`, every entry whose name carries one of `sessions`; how many went. */
function removeSessionEntries(
  configDir: string,
  stores: readonly string[],
  sessions: readonly string[],
): number {
  const ids = sessions.filter((session) => session !== "");
  if (ids.length === 0) return 0;
  let seen = 0;
  let removed = 0;
  const walk = (dir: string): void => {
    forEachDirEntry(dir, (entry) => {
      if (++seen > MOST_ENTRIES) return false;
      const path = join(dir, entry.name);
      if (ids.some((id) => entry.name.includes(id))) {
        rmSync(path, { recursive: true, force: true });
        removed++;
      } else if (entry.isDirectory()) walk(path);
      return seen <= MOST_ENTRIES;
    });
  };
  for (const store of stores) walk(join(configDir, store));
  return removed;
}

/**
 * In the process that ends a provider account's launch, once its cost is
 * read and its copy kept: remove what the harness kept of the launch's
 * `sessions` under the account's directory. Nothing for a subscription
 * account's launch, whose directory is the host's login.
 */
export function removeLaunchTranscripts(
  record: Pick<LaunchRecord, "provider" | "vendor" | "configDir">,
  sessions: readonly string[],
): number {
  if (record.provider === undefined) return 0;
  const harness = harnessNamed(record.vendor);
  if (harness === null) return 0;
  try {
    return removeSessionEntries(
      record.configDir,
      harness.environment.sessionStores,
      sessions,
    );
  } catch (error) {
    swallow(error, "a provider launch's transcripts were not all removed");
    return 0;
  }
}

/**
 * At a tick: remove the harness's session stores of every provider account
 * in `accounts` that no launch record holds a stage on, whatever a launch
 * that crashed left there; the accounts swept. A launch table that does not
 * read whole sweeps nothing, since an account it hides may be busy.
 */
export async function sweepProviderTranscripts(
  accounts: readonly MachineAccount[],
  root?: string,
): Promise<string[]> {
  const providers = accounts.filter((a) => a.provider !== undefined);
  if (providers.length === 0) return [];
  try {
    const { records, unreadable } = await readLaunches(root);
    if (unreadable.length > 0) return [];
    const busy = new Set(
      records.filter((r) => holds(r.state)).map((r) => r.record.configDir),
    );
    const swept: string[] = [];
    for (const account of providers) {
      const harness = harnessNamed(account.vendor);
      if (harness === null || busy.has(account.configDir)) continue;
      for (const store of harness.environment.sessionStores)
        rmSync(join(account.configDir, store), {
          recursive: true,
          force: true,
        });
      swept.push(account.name);
    }
    return swept;
  } catch (error) {
    swallow(error, "provider accounts' transcripts were not swept");
    return [];
  }
}
