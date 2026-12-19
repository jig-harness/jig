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

type Capability = ViewerHelloReply["payload"]["capabilities"][number];
type Listed = ViewerTokenListReply["payload"]["items"][number];
const READS: readonly Capability[] = ["work.read", "health.read", "fleet.read"];
const PAGES_MAX = 10;
const PENDING_KEY = "jig-relay-pending-token";

interface Pending {
  readonly v: 1;
  readonly instanceId: string;
  readonly principalId: string;
  readonly clientCorrelationId: string;
}

function pendingOf(value: unknown): Pending | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const read = value as Record<string, unknown>;
  return read.v === 1 &&
    typeof read.instanceId === "string" &&
    typeof read.principalId === "string" &&
    typeof read.clientCorrelationId === "string"
    ? {
        v: 1,
        instanceId: read.instanceId,
        principalId: read.principalId,
        clientCorrelationId: read.clientCorrelationId,
      }
    : undefined;
}

export class CommandTokens {
  readonly root = h("section", "account-panel");
  readonly #viewer: LiveViewer;
  readonly #storage: StorageLike | undefined;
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

  constructor(viewer: LiveViewer, storage?: StorageLike) {
    this.#viewer = viewer;
    this.#storage = storage;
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

  #pending(): Pending | undefined {
    if (!this.#storage) return undefined;
    try {
      const raw = this.#storage.getItem(PENDING_KEY);
      return raw === null ? undefined : pendingOf(JSON.parse(raw));
    } catch (error) {
      void error;
      return undefined;
    }
  }

  #keepPending(id: string | undefined): void {
    if (!this.#storage) return;
    try {
      if (id === undefined) {
        this.#storage.removeItem(PENDING_KEY);
        return;
      }
      const authority = this.#viewer.state.authority;
      if (!authority) return;
      const pending: Pending = {
        v: 1,
        instanceId: authority.instanceId,
        principalId: authority.principalId,
        clientCorrelationId: id,
      };
      this.#storage.setItem(PENDING_KEY, JSON.stringify(pending));
    } catch {
      // Storage unavailable; only this page can look for the token.
    }
  }

  /** Revokes the token an earlier visit's lost answer left, when the Hub lists it. */
  async #reconcilePending(
    tokens: readonly Listed[],
    signal: AbortSignal,
  ): Promise<readonly Listed[]> {
    const pending = this.#pending();
    const authority = this.#viewer.state.authority;
    if (
      !pending ||
      !authority ||
      authority.instanceId !== pending.instanceId ||
      authority.principalId !== pending.principalId
    )
      return tokens;
    const orphan = tokens.find(
      ({ clientCorrelationId }) =>
        clientCorrelationId === pending.clientCorrelationId,
    );
    if (!orphan) return tokens;
    await this.#revoke(orphan.tokenId, signal);
    this.#keepPending(undefined);
    this.#notice =
      "The Hub token whose answer was lost was revoked, so you can try again.";
    return await this.#fetchTokens(signal);
  }

  async #create(signal: AbortSignal): Promise<void> {
    this.#secret = undefined;
    this.#notice = undefined;
    const granted = this.#viewer.state.authority?.capabilities ?? [];
    const asked: readonly Capability[] =
      this.#access.value === "operate" ? [...READS, "work.operate"] : READS;
    const clientCorrelationId = `relay-${randomHex(16)}`;
    this.#keepPending(clientCorrelationId);
    try {
      const issued = await this.#viewer.change(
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
      this.#keepPending(undefined);
      this.#secret = issued.token;
      this.#label.value = "";
    } catch (error) {
      if (error instanceof ViewerRefusal) {
        this.#keepPending(undefined);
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
    this.#keepPending(undefined);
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
