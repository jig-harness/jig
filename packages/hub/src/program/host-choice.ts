// Scope: which enrolled host an offer goes to. Each offer names one host, and
// the storage keeps one claimable offer and one open attempt per work, so two
// hosts never hold one work. A host is chosen only while its grant names the
// repository and it has connected with that grant. A host whose process said
// that none of its runners can start an agent gets nothing until it says
// otherwise. With several hosts, a host also needs a free slot (its enrolled
// slots less the attempts it holds and the offers it may still claim), and one
// that has not asked for its feed lately is passed over, so work does not wait
// on a busy host or one that went away. A single host is offered every work, as
// it always was, and claims each as a slot frees.
import type { StoredEnrollment } from "../storage/enrollment-records.ts";
import type { HostLoad } from "../storage/host-load.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { grantedHosts, type InTurn } from "./issue-offers.ts";

/** A host asks for its feed at least every 30 s while it runs. */
const PRESENT_MS = 120_000;

/** Why no host was chosen, from the least to the most specific. */
export type NoHost =
  /** No dispatcher host is enrolled with a grant that has not ended. */
  | "no-host"
  /** No such host's grant names the repository. */
  | "outside-scope"
  /** Each host that may serve it has not connected with its present grant. */
  | "grant-unavailable"
  /** Each host that may serve it has no free slot now, or no runner. */
  | "hosts-busy";

export type HostChoice =
  | { readonly host: StoredEnrollment }
  | { readonly host?: undefined; readonly why: NoHost };

type Storage = Pick<
  RecoveredHubStorage,
  "enrollments" | "hostLoads" | "feedAskedAt"
>;

/** The hosts as they are now. An offer is chosen for in its own turn, since
 * another one may take the last free slot meanwhile. */
export function hostChoice(storage: Storage, nowMs: number) {
  const hosts = grantedHosts(storage.enrollments(), nowMs);
  const loads = storage.hostLoads(hosts);
  const several = hosts.length > 1;

  const loadOf = (hostId: string): HostLoad =>
    loads.get(hostId) ?? {
      ready: false,
      held: 0,
      waiting: 0,
      runnersOut: true,
    };
  const free = (host: StoredEnrollment) => {
    const { held, waiting } = loadOf(host.hostId);
    return host.totalSlots - held - waiting;
  };
  const present = ({ hostId }: StoredEnrollment) =>
    !several || (storage.feedAskedAt(hostId) ?? -Infinity) > nowMs - PRESENT_MS;

  /** The host for an offer in `repo`, the one named by `prefer` when it may
   * take it, else the one with the most free slots. */
  function pick(repo: string, prefer?: string): HostChoice {
    if (!hosts.length) return { why: "no-host" };
    const serving = hosts.filter(({ scope }) =>
      scope.repositories.includes(repo),
    );
    if (!serving.length) return { why: "outside-scope" };
    const ready = serving.filter(
      (host) => loadOf(host.hostId).ready && present(host),
    );
    if (!ready.length) return { why: "grant-unavailable" };
    const open = ready.filter(
      (host) => !loadOf(host.hostId).runnersOut && (!several || free(host) > 0),
    );
    const [host] = open.toSorted(
      (a, b) =>
        Number(b.hostId === prefer) - Number(a.hostId === prefer) ||
        free(b) - free(a) ||
        loadOf(a.hostId).held - loadOf(b.hostId).held ||
        a.hostId.localeCompare(b.hostId),
    );
    return host ? { host } : { why: "hosts-busy" };
  }

  return {
    pick,
    /** The repositories that some host may be offered work in now. */
    servedRepositories(): ReadonlySet<string> {
      return new Set(
        hosts
          .filter((host) => loadOf(host.hostId).ready && present(host))
          .flatMap(({ scope }) => scope.repositories),
      );
    },
    /** A host that could claim is passed over until it asks for its feed.
     * That is no decision of the Hub, so whoever waits for it looks again. */
    awaited: hosts.some((host) => loadOf(host.hostId).ready && !present(host)),
  };
}

export type HostChoices = ReturnType<typeof hostChoice>;

/** Choose a host for one offer and record the offer, in one turn, so that no
 * other offer takes the slot in between. Answers undefined when no host may
 * take it now, else whether the offer was recorded. */
export const offerToHost = (
  {
    storage,
    clock,
    inTurn,
  }: {
    readonly storage: Storage;
    readonly clock: { readonly wallMs: () => number };
    readonly inTurn: InTurn;
  },
  {
    repo,
    prefer,
  }: { readonly repo: string; readonly prefer?: string | undefined },
  offer: (host: StoredEnrollment) => Promise<{ readonly ok: boolean }>,
): Promise<boolean | undefined> =>
  inTurn(async () => {
    const { host } = hostChoice(storage, clock.wallMs()).pick(repo, prefer);
    return host ? (await offer(host)).ok : undefined;
  });
