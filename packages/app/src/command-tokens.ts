// Scope: short-lived Hub tokens for the person's command line and private
// tools (OP-ID-13). A token is shown once. After a lost reply the orphan is
// found by its correlation id and revoked, since issuing is never repeated.
import type {
  ViewerHelloReply,
  ViewerTokenListReply,
} from "@jig/protocol/contract";
import {
  button,
  choice,
  h,
  notice,
  replaceWithFocus,
  timestamp,
} from "./dom.ts";
import type { StorageLike } from "./credential-vault.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { OneTask } from "./one-task.ts";
import {
  diagnostic,
  randomHex,
  ViewerError,
  ViewerRefusal,
} from "./protocol.ts";
import {
  readScopes,
  scopeItems,
  type ScopeStore,
  withScope,
} from "./storage-scope.ts";
import { wallNow } from "./wall-time.ts";

type Capability = ViewerHelloReply["payload"]["capabilities"][number];
type Listed = ViewerTokenListReply["payload"]["items"][number];
const READS: readonly Capability[] = ["work.read", "health.read", "fleet.read"];
const PAGES_MAX = 10;
const PENDING_KEY = "jig-relay-pending-token";
/** Without Web Locks, an issuance older than this has settled at the Hub. */
const PENDING_ABANDONED_MS = 30_000;

interface PendingEntry {
  readonly clientCorrelationId: string;
  readonly at: number;
}

const STORE: ScopeStore<PendingEntry> = { version: 2, readItem: readItem };

function readItem(value: unknown): PendingEntry | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const read = value as Record<string, unknown>;
  return typeof read.clientCorrelationId === "string" &&
    typeof read.at === "number"
    ? { clientCorrelationId: read.clientCorrelationId, at: read.at }
    : undefined;
}

export class CommandTokens {
  readonly root = h("section", "account-panel");
  readonly #viewer: LiveViewer;
  readonly #storage: StorageLike | undefined;
  readonly #locks: LockManager | undefined;
  readonly #label = h("input");
  readonly #use = h(
    "select",
    "",
    choice("human-cli", "Command line"),
    choice("human-mcp", "Private tools (MCP)"),
  );
  readonly #access = h(
    "select",
    "",
    choice("read", "Read only"),
    choice("operate", "Read and operate"),
  );
  readonly #hours = h(
    "select",
    "",
    choice("1", "1 hour"),
    choice("8", "8 hours"),
    choice("24", "24 hours"),
  );
  readonly #issue = button("Create token");
  readonly #status = h("div", "token-status");
  #tokens: readonly Listed[] | undefined;
  #secret: string | undefined;
  /** What recovering a lost token did. */
  #notice: string | undefined;
  readonly #task = new OneTask(
    () => this.#paint(),
    (error) => diagnostic(error, "Hub tokens unavailable."),
  );
  #epoch: number;
  #live = false;

  constructor(viewer: LiveViewer, storage?: StorageLike, locks?: LockManager) {
    this.#viewer = viewer;
    this.#storage = storage;
    this.#locks = locks;
    this.#epoch = viewer.state.scopeEpoch;
    this.#label.type = "text";
    this.#label.required = true;
    this.#label.maxLength = 64;
    this.#issue.type = "submit";
    this.#status.tabIndex = -1;
    const form = h(
      "form",
      "facet-grid",
      h("label", "facet-field", "Name", this.#label),
      h("label", "facet-field", "For", this.#use),
      h("label", "facet-field", "Access", this.#access),
      h("label", "facet-field", "Lasts", this.#hours),
      this.#issue,
    );
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      this.#task.run((signal) => this.#create(signal));
    });
    this.root.append(
      h("h2", "", "Hub tokens"),
      h(
        "p",
        "muted",
        "Let the jig command line or a private tool read this Hub as you.",
      ),
      form,
      this.#status,
    );
  }

  update(state: LiveState): void {
    if (state.scopeEpoch !== this.#epoch) {
      this.dispose();
      this.#epoch = state.scopeEpoch;
      this.#tokens = undefined;
    }
    const { authority } = state;
    this.root.hidden = authority?.principalKind !== "human";
    const live = state.phase === "live" && !this.root.hidden;
    if (live === this.#live && this.#tokens) return;
    this.#live = live;
    if (live && !this.#tokens && !this.#task.message)
      this.#task.run((signal) => this.#load(signal, true));
    this.#paint();
  }

  dispose(): void {
    this.#task.stop();
    this.#secret = undefined;
    this.#status.replaceChildren();
  }

  async #fetchTokens(signal: AbortSignal): Promise<readonly Listed[]> {
    const tokens: Listed[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < PAGES_MAX; page += 1) {
      const part = await this.#viewer.tokens(cursor, signal);
      tokens.push(...part.items);
      if (part.page.nextCursor === null) return tokens;
      cursor = part.page.nextCursor;
    }
    throw new ViewerError("payload-too-large");
  }

  async #load(
    signal: AbortSignal,
    reconcile = false,
  ): Promise<readonly Listed[]> {
    let tokens = await this.#fetchTokens(signal);
    if (reconcile) tokens = await this.#reconcilePending(tokens, signal);
    this.#tokens = tokens;
    return tokens;
  }

  #pending(): PendingEntry[] {
    const authority = this.#viewer.state.authority;
    if (!this.#storage || !authority) return [];
    try {
      const raw = this.#storage.getItem(PENDING_KEY);
      if (raw === null) return [];
      const scopes = readScopes(raw, STORE) ?? [];
      return scopeItems(scopes, authority.instanceId, authority.principalId);
    } catch (error) {
      void error;
      return [];
    }
  }

  #savePending(entries: readonly PendingEntry[]): void {
    const authority = this.#viewer.state.authority;
    if (!this.#storage || !authority) return;
    try {
      const raw = this.#storage.getItem(PENDING_KEY);
      const scopes = raw === null ? [] : (readScopes(raw, STORE) ?? []);
      const next = withScope(
        scopes,
        authority.instanceId,
        authority.principalId,
        entries,
      );
      if (next.length === 0) this.#storage.removeItem(PENDING_KEY);
      else
        this.#storage.setItem(
          PENDING_KEY,
          JSON.stringify({ v: 2, scopes: next }),
        );
    } catch (error) {
      void error;
    }
  }

  #addPending(id: string): void {
    const entries = this.#pending();
    if (entries.some((entry) => entry.clientCorrelationId === id)) return;
    entries.push({ clientCorrelationId: id, at: wallNow() });
    this.#savePending(entries);
  }

  #removePending(id: string): void {
    this.#savePending(
      this.#pending().filter((entry) => entry.clientCorrelationId !== id),
    );
  }

  #isPending({ clientCorrelationId }: PendingEntry): boolean {
    return this.#pending().some(
      (entry) => entry.clientCorrelationId === clientCorrelationId,
    );
  }

  async #withIssueLock<T>(id: string, work: () => Promise<T>): Promise<T> {
    const locks = this.#locks;
    return locks
      ? await locks.request(`jig-relay-token-issue/${id}`, () => work())
      : await work();
  }

  /** Revokes the tokens earlier visits' lost answers left, when the Hub lists them. */
  async #reconcilePending(
    tokens: readonly Listed[],
    signal: AbortSignal,
  ): Promise<readonly Listed[]> {
    let revoked = false;
    for (const entry of this.#pending()) {
      const orphan = tokens.find(
        ({ clientCorrelationId }) =>
          clientCorrelationId === entry.clientCorrelationId,
      );
      if (!orphan) continue;
      if (await this.#revokeAbandoned(entry, orphan.tokenId, signal)) {
        this.#removePending(entry.clientCorrelationId);
        revoked = true;
      }
    }
    if (!revoked) return tokens;
    this.#notice =
      "A Hub token whose answer was lost was revoked, so you can try again.";
    return await this.#fetchTokens(signal);
  }

  /** Whether no other tab still holds the issuance, so it is abandoned. */
  async #revokeAbandoned(
    entry: PendingEntry,
    tokenId: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const locks = this.#locks;
    if (!locks) {
      if (wallNow() - entry.at <= PENDING_ABANDONED_MS) return false;
      await this.#revoke(tokenId, signal);
      return true;
    }
    let revoked = false;
    await locks.request(
      `jig-relay-token-issue/${entry.clientCorrelationId}`,
      { ifAvailable: true },
      async (lock) => {
        // The issuing tab may have shown the token since the list was read.
        if (!lock || !this.#isPending(entry)) return;
        await this.#revoke(tokenId, signal);
        revoked = true;
      },
    );
    return revoked;
  }

  async #create(signal: AbortSignal): Promise<void> {
    this.#secret = undefined;
    this.#notice = undefined;
    const granted = this.#viewer.state.authority?.capabilities ?? [];
    const asked: readonly Capability[] =
      this.#access.value === "operate" ? [...READS, "work.operate"] : READS;
    const clientCorrelationId = `relay-${randomHex(16)}`;
    this.#addPending(clientCorrelationId);
    try {
      const issued = await this.#withIssueLock(
        clientCorrelationId,
        async () => {
          const reply = await this.#viewer.change(
            "viewer.token.issue",
            {
              idempotencyKey: randomHex(16),
              clientCorrelationId,
              label: this.#label.value.trim(),
              tokenClass:
                this.#use.value === "human-mcp" ? "human-mcp" : "human-cli",
              capabilities: asked.filter((name) => granted.includes(name)),
              ttlMs: Number(this.#hours.value) * 3_600_000,
            },
            signal,
          );
          // Still under the lock, so no other tab takes it for an orphan.
          this.#removePending(clientCorrelationId);
          return reply;
        },
      );
      this.#secret = issued.token;
      this.#label.value = "";
    } catch (error) {
      if (error instanceof ViewerRefusal) {
        this.#removePending(clientCorrelationId);
        throw error;
      }
      signal.throwIfAborted();
      const lost = diagnostic(error, "The Hub's answer was lost.");
      this.#notice = `${lost} If a token you did not see appears here, revoke it.`;
      if (await this.#revokeOrphan(clientCorrelationId, signal))
        this.#notice = `${lost} The token it made was revoked, so you can try again.`;
    }
    await this.#load(signal);
  }

  /** Whether the Hub had made the token, which is then revoked. */
  async #revokeOrphan(id: string, signal: AbortSignal): Promise<boolean> {
    const tokens = await this.#load(signal);
    const orphan = tokens.find(
      ({ clientCorrelationId }) => clientCorrelationId === id,
    );
    if (!orphan) return false;
    await this.#revoke(orphan.tokenId, signal);
    this.#removePending(id);
    return true;
  }

  async #revoke(tokenId: string, signal: AbortSignal): Promise<void> {
    await this.#viewer.change(
      "viewer.token.revoke",
      { idempotencyKey: randomHex(16), tokenId },
      signal,
    );
  }

  #shownOnce(secret: string): HTMLElement {
    const hide = button("Hide token");
    hide.dataset.focus = "hide-token";
    hide.addEventListener("click", () => {
      this.#secret = undefined;
      this.#paint();
    });
    return h(
      "div",
      "extra-detail",
      h("strong", "", "Copy this token now. It is not shown again."),
      h("code", "command-text", secret),
      hide,
    );
  }

  #row(token: Listed, enabled: boolean): HTMLElement {
    const revoke = button("Revoke", "button subtle");
    revoke.dataset.focus = `revoke-${token.tokenId}`;
    revoke.disabled = !enabled;
    revoke.setAttribute(
      "aria-label",
      `Revoke token ${token.tokenId.slice(0, 8)}`,
    );
    revoke.addEventListener("click", () =>
      this.#task.run(async (signal) => {
        await this.#revoke(token.tokenId, signal);
        await this.#load(signal);
      }),
    );
    return h(
      "li",
      "",
      h("span", "mono", token.tokenId.slice(0, 8)),
      h(
        "span",
        "muted",
        ` ${token.tokenClass === "human-mcp" ? "Private tools" : "Command line"} · expires `,
        timestamp(token.expiresAtMs),
      ),
      revoke,
    );
  }

  #paint(): void {
    const enabled = this.#live && !this.#task.busy;
    this.#issue.disabled = !enabled;
    const now = this.#viewer.state.now;
    const active = (this.#tokens ?? []).filter(
      ({ expiresAtMs, revokedAtMs }) =>
        revokedAtMs === null && expiresAtMs > now,
    );
    const content: HTMLElement[] = [];
    for (const text of [this.#notice, this.#task.message])
      if (text) content.push(notice(text));
    if (this.#secret) content.push(this.#shownOnce(this.#secret));
    if (active.length)
      content.push(
        h(
          "ul",
          "link-list",
          ...active.map((token) => this.#row(token, enabled)),
        ),
      );
    else if (this.#tokens) content.push(notice("No active Hub tokens."));
    replaceWithFocus(this.#status, ...content);
  }
}
