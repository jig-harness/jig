// Scope: shows the ready-to-merge count on the page title and the installed
// app icon (via the Badging API where supported), keeping open windows
// consistent and clearing cleanly at zero.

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

function parsePeerCount(data: unknown): number | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const record = data as { type?: unknown; count?: unknown };
  if (record.type !== "ready-count") return undefined;
  if (typeof record.count !== "number" || !Number.isFinite(record.count))
    return undefined;
  return normalizeReadyCount(record.count);
}

/**
 * Keeps the browser tab title and installed app icon badge aligned with the
 * viewer's live ready-to-merge count, including across multiple open windows.
 */
export class ReadyBadge {
  readonly #doc: TitleDocument | undefined;
  readonly #badgeHost: AppBadgeHost | undefined;
  readonly #baseTitle: string;
  readonly #channel: BadgeChannelLike | undefined;
  #count: number | undefined;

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
      const peerCount = parsePeerCount(event.data);
      if (peerCount !== undefined) this.#apply(peerCount, false);
    });
  }

  /** Applies the current ready-to-merge count and shares changes with sibling tabs. */
  update(ready: number): void {
    this.#apply(normalizeReadyCount(ready), true);
  }

  /** Clears the page title prefix and app icon badge (for sign-out or loss of scope). */
  clear(broadcast = false): void {
    this.#apply(0, broadcast);
  }

  dispose(): void {
    this.#channel?.close();
  }

  #apply(count: number, broadcast: boolean): void {
    if (this.#count === count) return;
    this.#count = count;
    if (this.#doc) {
      const next = formatReadyTitle(this.#baseTitle, count);
      if (this.#doc.title !== next) this.#doc.title = next;
    }
    void applyAppBadge(this.#badgeHost, count);
    if (broadcast) {
      try {
        this.#channel?.postMessage({ type: "ready-count", count });
      } catch {
        // Ignore closed or restricted BroadcastChannel instances.
      }
    }
  }
}
