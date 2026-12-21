// Scope: shows the ready-to-merge count on the page title and the installed
// app icon (via the Badging API where supported), keeping open windows for the
// same instance, principal, and scope consistent and clearing cleanly at zero.

export interface AppBadgeHost {
  setAppBadge?(contents?: number): Promise<void>;
  clearAppBadge?(): Promise<void>;
}

interface TitleDocument {
  title: string;
}

interface BadgeChannelLike {
  postMessage(message: unknown): void;
  addEventListener(
    type: "message",
    listener: (event: { readonly data: unknown }) => void,
  ): void;
  close(): void;
}

export interface ReadyBadgeEnv {
  readonly doc?: TitleDocument;
  readonly badgeHost?: AppBadgeHost;
  readonly createChannel?: (name: string) => BadgeChannelLike | undefined;
}

const CHANNEL_NAME = "jig-relay-ready-badge";
const DEFAULT_TITLE = "Relay · Jig";
const TITLE_PREFIX = /^\(\d+\)\s+/;

function normalizeReadyCount(count: number): number {
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

function formatReadyTitle(baseTitle: string, count: number): string {
  const n = normalizeReadyCount(count);
  return n > 0 ? `(${n}) ${baseTitle}` : baseTitle;
}

/** Updates the installed app icon badge where the browser supports it. */
export async function applyAppBadge(
  host: AppBadgeHost | undefined,
  count: number,
): Promise<void> {
  if (!host) return;
  const n = normalizeReadyCount(count);
  try {
    if (n > 0) {
      if (typeof host.setAppBadge === "function") await host.setAppBadge(n);
    } else if (typeof host.clearAppBadge === "function") {
      await host.clearAppBadge();
    }
  } catch {
    // Badging is optional and may reject when unsupported or unfocused.
  }
}

function defaultChannel(name: string): BadgeChannelLike | undefined {
  if (typeof BroadcastChannel !== "function") return undefined;
  let channel: BadgeChannelLike | undefined;
  try {
    channel = new BroadcastChannel(name);
  } catch (error) {
    void error;
  }
  return channel;
}

function parsePeerMessage(data: unknown):
  | {
      readonly scopeKey: string;
      readonly count: number;
      readonly streamSeq?: number;
    }
  | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const record = data as {
    type?: unknown;
    scopeKey?: unknown;
    count?: unknown;
    streamSeq?: unknown;
  };
  if (record.type !== "ready-count") return undefined;
  if (typeof record.scopeKey !== "string" || record.scopeKey.length === 0)
    return undefined;
  if (typeof record.count !== "number" || !Number.isFinite(record.count))
    return undefined;
  const streamSeq =
    typeof record.streamSeq === "number" && Number.isFinite(record.streamSeq)
      ? record.streamSeq
      : undefined;
  return {
    scopeKey: record.scopeKey,
    count: normalizeReadyCount(record.count),
    ...(streamSeq === undefined ? {} : { streamSeq }),
  };
}

function finiteSeq(streamSeq: number | undefined): number | undefined {
  return typeof streamSeq === "number" && Number.isFinite(streamSeq)
    ? streamSeq
    : undefined;
}

/**
 * Keeps the browser tab title and installed app icon badge aligned with the
 * viewer's live ready-to-merge count, scoped strictly to `(instanceId,
 * principalId, scopeDigest)` so peer tabs from another grant or after scope
 * loss can never overwrite the badge.
 */
export class ReadyBadge {
  readonly #doc: TitleDocument | undefined;
  readonly #badgeHost: AppBadgeHost | undefined;
  readonly #baseTitle: string;
  readonly #channel: BadgeChannelLike | undefined;
  #scopeKey: string | undefined;
  #count: number | undefined;
  #appliedSeq: number | undefined;
  #localCount: number | undefined;
  #localSeq: number | undefined;

  constructor(env: ReadyBadgeEnv = {}) {
    this.#doc =
      env.doc ?? (typeof document !== "undefined" ? document : undefined);
    this.#badgeHost =
      env.badgeHost ??
      (typeof navigator !== "undefined"
        ? (navigator as unknown as AppBadgeHost)
        : undefined);
    const initial = this.#doc?.title.replace(TITLE_PREFIX, "").trim();
    this.#baseTitle = initial || DEFAULT_TITLE;
    const factory = env.createChannel ?? defaultChannel;
    this.#channel = factory(CHANNEL_NAME);
    this.#channel?.addEventListener("message", (event) => {
      const peer = parsePeerMessage(event.data);
      if (!peer || this.#scopeKey === undefined) return;
      if (peer.scopeKey !== this.#scopeKey) return;
      if (
        peer.streamSeq !== undefined &&
        this.#appliedSeq !== undefined &&
        peer.streamSeq < this.#appliedSeq
      ) {
        return;
      }
      if (peer.streamSeq !== undefined) this.#appliedSeq = peer.streamSeq;
      this.#apply(peer.count, false, true);
    });
  }

  /** Binds the active authority scope; clearing it ignores peer messages and
   * unconditionally clears the page title and app icon badge. */
  setScope(scopeKey: string | undefined): void {
    if (this.#scopeKey === scopeKey) return;
    this.#scopeKey = scopeKey;
    this.#resetTracking();
    if (scopeKey === undefined) this.#apply(0, false, true);
  }

  /** Applies the current ready-to-merge count and shares changes with sibling
   * tabs in the same authority scope. Always forwards explicit updates to the
   * app icon so a delayed background push count is overwritten by live state.
   * Ignores repaints whose own feed sequence is older than a peer's update or
   * whose local state did not change after a peer updated the badge. */
  update(ready: number, streamSeq?: number): void {
    if (this.#scopeKey === undefined) return;
    const count = normalizeReadyCount(ready);
    const seq = finiteSeq(streamSeq);
    const localUnchanged = this.#localCount === count && this.#localSeq === seq;
    if (
      seq !== undefined &&
      this.#appliedSeq !== undefined &&
      seq < this.#appliedSeq
    ) {
      this.#localCount = count;
      this.#localSeq = seq;
      return;
    }
    if (localUnchanged && this.#count !== count) return;
    this.#localCount = count;
    this.#localSeq = seq;
    if (seq !== undefined) this.#appliedSeq = seq;
    this.#apply(count, !localUnchanged, true, seq);
  }

  /** Unconditionally clears the page title prefix and app icon badge (even if
   * a background service worker push previously set a non-zero badge). */
  clear(broadcast = false): void {
    this.#resetTracking();
    this.#apply(0, broadcast && this.#scopeKey !== undefined, true);
  }

  dispose(): void {
    this.#channel?.close();
  }

  #resetTracking(): void {
    this.#appliedSeq = undefined;
    this.#localCount = undefined;
    this.#localSeq = undefined;
  }

  #apply(
    count: number,
    broadcast: boolean,
    forceBadge: boolean,
    streamSeq?: number,
  ): void {
    const changed = this.#count !== count;
    this.#count = count;
    if (this.#doc) {
      const next = formatReadyTitle(this.#baseTitle, count);
      if (this.#doc.title !== next) this.#doc.title = next;
    }
    if (changed || forceBadge) void applyAppBadge(this.#badgeHost, count);
    if (broadcast && changed && this.#scopeKey !== undefined) {
      try {
        this.#channel?.postMessage({
          type: "ready-count",
          scopeKey: this.#scopeKey,
          count,
          ...(streamSeq === undefined ? {} : { streamSeq }),
        });
      } catch {
        // Ignore closed or restricted BroadcastChannel instances.
      }
    }
  }
}
