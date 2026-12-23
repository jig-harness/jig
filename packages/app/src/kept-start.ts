// Scope: what a viewer brings to a start from the device. The kept list is
// shown before the Hub is asked, with every row's readiness spent, and gives
// way as soon as the Hub says what changed since; a confirmed list is kept
// again for the next start.
import type {
  ViewerHealthSummary,
  ViewerHelloReply,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import type { KeptWork, KeptWorkPage } from "./kept-work.ts";
import { hostInScope } from "./query.ts";
import type { KeptView, ViewStore } from "./view-store.ts";
import type { CommittedView, SnapshotAssembly } from "./viewer-state.ts";
import { hasHealth, type LiveState } from "./viewer-rules.ts";
import { deviceNow } from "./wall-time.ts";

type Authority = ViewerHelloReply["payload"];

export type WorkAnswer = Omit<KeptWorkPage, "readAtMs">;

/** What the viewer keeps on the device and gives back at a start. */
export type ViewKeep = Pick<ViewStore, "load" | "keep" | "flush" | "clear">;

/** The pages of a snapshot read so far, to go on from after a pause. */
export interface Staged {
  readonly scopeEpoch: number;
  readonly views: string;
  readonly pages: SnapshotAssembly;
  readonly cursor: string;
  readonly startedAtMs: number;
}

/** How long the pages read of a snapshot are worth going on from. The Hub
 * keeps a copy of a long snapshot for 5 minutes from its first page. */
const STAGED_MS = 4 * 60_000;
/** A start waits at most this long for the list kept on this device. */
const RESTORE_MS = 2_000;
/** How often a shown kept list asks whether its grant has ended. */
const EXPIRY_CHECK_MS = 1_000;

/** Whether `staged` is the same load of the same scope, young enough. */
export function stillStaged(
  staged: Staged | undefined,
  scopeEpoch: number,
  views: string,
): staged is Staged {
  const age = deviceNow() - (staged?.startedAtMs ?? 0);
  return (
    staged?.scopeEpoch === scopeEpoch &&
    staged.views === views &&
    age >= 0 &&
    age < STAGED_MS
  );
}

/** A kept row says nothing of whether it may merge now: its readiness is
 * spent until the Hub confirms the row again. */
function unconfirmed(row: ViewerRowUpdate): ViewerRowUpdate {
  return row.readinessExpiresAtMs == null
    ? row
    : { ...row, readinessExpiresAtMs: 0 };
}

/** The summary as Health shows it to this person. Without a right to Health it
 * names no `hosts`, and Health then shows nothing of it: the kept list says
 * nothing else of what the person may read. */
function shownHealth(
  health: ViewerHealthSummary,
  { capabilities, fleetScope }: Authority,
): ViewerHealthSummary {
  const { hosts, ...rest } = health;
  if (!hosts || !hasHealth(capabilities)) return rest;
  return {
    ...rest,
    hosts: hosts.filter((host) => hostInScope(host, fleetScope)),
  };
}

export class KeptStart {
  readonly #keep: ViewKeep | undefined;
  #loading: Promise<KeptView | undefined> | undefined;
  /** The kept list shown until the Hub confirms or replaces it. */
  #kept: KeptView | undefined;
  #work: KeptWork | undefined;
  /** The copies of its rows that are shown. */
  #shown: ReadonlyMap<string, ViewerRowUpdate> | undefined;
  /** The person signed out here: nothing more is kept on the device. */
  #leaving = false;
  /** Counts forgets, so a read begun before one shows nothing. */
  #forgets = 0;
  #expiry: ReturnType<typeof setTimeout> | undefined;

  constructor(keep?: ViewKeep) {
    this.#keep = keep;
  }

  /** Whether the rows shown are the kept ones, not yet confirmed. */
  get kept(): boolean {
    return this.#kept !== undefined;
  }

  get work(): KeptWork | undefined {
    return this.#work;
  }

  keepWork(
    { group, scope, page }: WorkAnswer,
    { authority, confirmedAtMs, current, now, view }: LiveState,
    grantExpiresAtMs: number,
  ): void {
    if (
      this.#leaving ||
      !current ||
      !authority ||
      confirmedAtMs === undefined ||
      !view ||
      authority.grantRevision !== page.grantRevision ||
      authority.scopeDigest !== page.scopeDigest
    )
      return;
    const at = deviceNow();
    const identified = !!authority.workIdentities?.length;
    const effectiveScope = identified ? scope : "everyone";
    const pages =
      this.#work?.pages.filter(
        (entry) => entry.group !== group || entry.scope !== effectiveScope,
      ) ?? [];
    this.#work = {
      identified,
      pages: [
        ...pages,
        { group, scope: effectiveScope, page, readAtMs: Math.floor(at) },
      ],
    };
    this.keep(
      view,
      authority,
      grantExpiresAtMs,
      confirmedAtMs,
      now - at + confirmedAtMs,
    );
  }

  /** The Hub's time as the kept list last knew it, for a start before hello. */
  now(): number {
    const kept = this.#kept;
    if (!kept) return 0;
    return kept.serverTimeMs + Math.max(0, deviceNow() - kept.confirmedAtMs);
  }

  /** The kept list, read once and waited for a short while at most. */
  load(): Promise<KeptView | undefined> {
    const forgets = this.#forgets;
    this.#loading ??= Promise.race([
      this.#keep?.load().catch(() => undefined),
      new Promise<undefined>((resolve) =>
        setTimeout(() => resolve(undefined), RESTORE_MS),
      ),
    ]).then((kept) => (forgets === this.#forgets ? kept : undefined));
    return this.#loading;
  }

  /** The view to show for `kept`: its rows with their readiness spent.
   * `expired` runs when its grant ends before the Hub has answered. */
  adopt(kept: KeptView, expired: () => void): CommittedView {
    const shown = new Map(
      [...kept.view.rows].map(([id, row]) => [id, unconfirmed(row)]),
    );
    this.#kept = kept;
    this.#work = kept.work;
    this.#shown = shown;
    const atMs = kept.scope.grantExpiresAtMs;
    this.#expireAt(atMs, performance.now() + atMs - this.now(), expired);
    return { ...kept.view, rows: shown };
  }

  /** Ends the kept list once either clock says its grant has ended: the
   * monotonic one ignores a clock set back, the device's counts a sleep. */
  #expireAt(atMs: number, atMark: number, expired: () => void): void {
    const waitMs = Math.max(0, atMark - performance.now());
    this.#expiry = setTimeout(
      () => {
        if (performance.now() >= atMark || this.now() >= atMs) expired();
        else this.#expireAt(atMs, atMark, expired);
      },
      Math.min(waitMs, EXPIRY_CHECK_MS),
    );
  }

  /** Whether hello names the person, Hub and grant the kept list is for. */
  matches(authority: Authority): boolean {
    const scope = this.#kept?.scope;
    return (
      !scope ||
      (scope.instanceId === authority.instanceId &&
        scope.principalId === authority.principalId &&
        scope.grantRevision === authority.grantRevision &&
        scope.scopeDigest === authority.scopeDigest)
    );
  }

  /** A new snapshot took the kept rows' place. */
  replaced(): void {
    clearTimeout(this.#expiry);
    this.#expiry = undefined;
    this.#kept = undefined;
    this.#shown = undefined;
  }

  /** Once the Hub has said what changed, kept rows it did not send again are
   * as it holds them, readiness and all. */
  trusted(view: CommittedView): CommittedView {
    const kept = this.#kept;
    const shown = this.#shown;
    this.replaced();
    if (!kept || !shown) return view;
    const rows = new Map<string, ViewerRowUpdate>();
    for (const [id, row] of view.rows) {
      const original = shown.get(id) === row && kept.view.rows.get(id);
      rows.set(id, original || row);
    }
    return { ...view, rows };
  }

  /** Keeps a confirmed list on the device, for the next start. */
  keep(
    view: CommittedView,
    authority: Authority | undefined,
    grantExpiresAtMs: number,
    confirmedAtMs: number,
    serverTimeMs: number,
  ): void {
    if (!this.#keep || this.#leaving || !authority) return;
    if (view.listed !== undefined) return;
    this.#keep.keep({
      scope: {
        instanceId: authority.instanceId,
        principalId: authority.principalId,
        grantRevision: authority.grantRevision,
        scopeDigest: authority.scopeDigest,
        grantExpiresAtMs,
      },
      view: { ...view, health: shownHealth(view.health, authority) },
      work: this.#work,
      confirmedAtMs,
      serverTimeMs,
    });
  }

  flush(): void {
    void this.#keep?.flush();
  }

  /** Forgets the kept rows here, and on the device when `drop`. */
  forget(drop: boolean): void {
    this.#forgotten();
    if (drop) void this.#keep?.clear().catch(() => undefined);
  }

  /** Removes the list kept on this device. After a sign-out (`leaving`) this
   * page keeps none again. */
  forgetDevice(leaving: boolean): Promise<void> {
    this.#leaving ||= leaving;
    this.#forgotten();
    return this.#keep?.clear() ?? Promise.resolve();
  }

  #forgotten(): void {
    this.replaced();
    this.#work = undefined;
    this.#forgets += 1;
    this.#loading = Promise.resolve(undefined);
  }
}
