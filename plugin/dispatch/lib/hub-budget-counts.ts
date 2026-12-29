/**
 * The host's copy of the hub's count of the hosts that share each service's
 * budget (`plugin/hub/core/budget-counts.ts`), kept from the last `hello`
 * that answered, and applied while the host reads for itself
 * (`plugin/shared/outbound/fallback-share.ts`).
 *
 * The count is the service's: every enrolled host that may read the
 * service. The hub's answer also counts each scope, but a host's quota can
 * span scopes (a GitHub user's limit covers every owner the user's tokens
 * read), so only the service's count bounds the hosts sharing it.
 *
 * The kept copy lives beside the hub's retry record in the dispatcher's
 * state directory (`hub-budgets-<fingerprint>.json`), which it creates
 * (`0700`, the file `0600`) as the retry record's writer does, so a
 * fresh host keeps the count its first `hello` brings. A `hello` that
 * answers with no count (a hub older than the count) removes it, and with
 * no copy the host reads with its whole share, as it did before.
 */
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isMapping } from "../../shared/config-layers.ts";
import { errnoCode, swallow } from "../../shared/errors.ts";
import {
  type FallbackCounts,
  setFallbackCounts,
  validHostCount,
} from "../../shared/outbound/fallback-share.ts";
import { stateRoot } from "../receipts.ts";
import type { MachineConfig } from "./machine-config.ts";

/** Where the tick keeps the hub's retry record: present while the hub does not answer. */
export function hubRetryPath(root: string, fingerprint: string): string {
  return join(root, `hub-retry-${fingerprint}.json`);
}

function countsPath(root: string, fingerprint: string): string {
  return join(root, `hub-budgets-${fingerprint}.json`);
}

const SERVICES = ["forge", "tracker"] as const;

/** The services whose count `read` finds in `value`; `null` when it finds none. */
function countsOf(
  value: unknown,
  read: (entry: unknown) => unknown,
): FallbackCounts | null {
  if (!isMapping(value)) return null;
  const counts: FallbackCounts = {};
  for (const service of SERVICES) {
    const hosts = read(value[service]);
    if (validHostCount(hosts)) counts[service] = hosts;
  }
  return Object.keys(counts).length === 0 ? null : counts;
}

/** The service counts a `hello` answer's `budgets` field carries; `null` when it carries none. */
export function helloFallbackCounts(budgets: unknown): FallbackCounts | null {
  return countsOf(budgets, (entry) =>
    isMapping(entry) ? entry.hosts : undefined,
  );
}

/** Keep `counts` as the last `hello`'s, or remove the copy when it gave none. */
export function keepFallbackCounts(
  root: string,
  fingerprint: string,
  counts: FallbackCounts | null,
): void {
  const path = countsPath(root, fingerprint);
  if (counts === null) {
    try {
      rmSync(path, { force: true });
    } catch (error) {
      swallow(error, "a stale count of the hosts sharing a budget is kept");
    }
    return;
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, JSON.stringify(counts), {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temporary, path);
  } catch (error) {
    swallow(error, "the count of the hosts sharing a budget is not kept");
    try {
      rmSync(temporary, { force: true });
    } catch (cleanup) {
      swallow(
        cleanup,
        "the next count write ignores this private temporary file",
      );
    }
  }
}

/** The counts the last `hello` gave; `null` when none is kept or the copy does not read. */
function keptFallbackCounts(
  root: string,
  fingerprint: string,
): FallbackCounts | null {
  try {
    return countsOf(
      JSON.parse(readFileSync(countsPath(root, fingerprint), "utf8")),
      (hosts) => hosts,
    );
  } catch (error) {
    if (errnoCode(error) !== "ENOENT")
      swallow(
        error,
        "an unreadable count of the hosts sharing a budget reads as none",
      );
    return null;
  }
}

/**
 * Make this process read with the share the hub's last count leaves it, or
 * the whole share: the counts apply while the host reads for itself
 * (`fallingBack`), and only then.
 */
export function useFallbackCounts(
  root: string,
  fingerprint: string,
  fallingBack: boolean,
): void {
  setFallbackCounts(fallingBack ? keptFallbackCounts(root, fingerprint) : null);
}

/**
 * For a probe process: read with the divided share while the hub does not
 * answer (`fallingBack`, or when absent, while the tick's retry record says
 * the hub does not answer), and with the whole share otherwise, or with no
 * hub.
 */
export function useFallbackCountsFor(
  machine: MachineConfig | null,
  fallingBack?: boolean,
): void {
  const hub = machine?.hub;
  if (hub === undefined) {
    setFallbackCounts(null);
    return;
  }
  const root = stateRoot();
  useFallbackCounts(
    root,
    hub.fingerprint,
    fallingBack ?? existsSync(hubRetryPath(root, hub.fingerprint)),
  );
}
