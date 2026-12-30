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
import { TopicChoice } from "./topic-choice.ts";

type Capability = ViewerHelloReply["payload"]["capabilities"][number];
type Listed = ViewerTokenListReply["payload"]["items"][number];
const READS: readonly Capability[] = ["work.read", "health.read", "fleet.read"];
type AgentTerms = Listed["forAgent"];
const PAGES_MAX = 10;
const FOR_PROGRAM =
  "A program’s token cannot lead a topic or ask you questions.";
const FOR_AGENT =
  "An agent you talk to can lead a topic and ask you questions. Never give this token to a program.";
const NOT_KNOWN =
  "Jig refused a token for an agent. An older version does not know them. Nothing was made.";
const TOPIC_GONE =
  "One of the topics you chose isn’t open to you any more. Nothing was made. Choose again.";
const NOT_CONFIRMED =
  "Jig did not confirm who this token is for, so you do not see it.";

/** Whether the Hub made the token on the terms that were asked for. A Hub that
 * says nothing knows no terms, so its token is a program's. */
const sameTerms = (made: AgentTerms, asked: AgentTerms): boolean =>
  made?.createTopics === asked?.createTopics &&
  made?.namedTopics === asked?.namedTopics;

/** An older Hub refuses a field it does not know, so a request for a program’s
 * token names none. */
const askedTerms = (terms: AgentTerms, topics: readonly string[]) =>
  terms
    ? {
        forAgent: {
          createTopics: terms.createTopics,
          ...(topics.length ? { topics: [...topics] } : {}),
        },
      }
    : {};

/** Who a listed token is for, unless an older Hub or front left it out. One for
 * an agent always says so. */
function termsText(terms: AgentTerms): string {
  if (terms === undefined) return "";
  if (terms === null) return "for a program · ";
  const { createTopics, namedTopics } = terms;
  const topics = `${namedTopics} named ${namedTopics === 1 ? "topic" : "topics"}`;
  return `for an agent · ${createTopics ? "creates topics" : "creates no topics"} · ${topics} · `;
}

const PENDING_KEY = "jig-relay-pending-token";

interface PendingEntry {
  readonly clientCorrelationId: string;
}

const STORE: ScopeStore<PendingEntry> = { version: 2, readItem: readItem };

function readItem(value: unknown): PendingEntry | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const read = value as Record<string, unknown>;
  return typeof read.clientCorrelationId === "string"
    ? { clientCorrelationId: read.clientCorrelationId }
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
  readonly #access = h("select", "", choice("read", "Read only"));
  readonly #operate = choice("operate", "Read and operate");
  readonly #hours = h(
    "select",
    "",
    choice("1", "1 hour"),
    choice("8", "8 hours"),
    choice("24", "24 hours"),
  );
  readonly #holder = h(
    "select",
    "",
    choice("program", "A program"),
    choice("agent", "An agent I talk to"),
  );
  readonly #holderField = h("label", "facet-field", "Used by", this.#holder);
  readonly #topics = h("input");
  readonly #topicsField = h(
    "label",
    "check-field",
    this.#topics,
    h("span", "", "Let it create topics. This opens the topics it creates."),
  );
  readonly #holderText = h("p", "muted");
  readonly #choice: TopicChoice;
  readonly #issue = button("Create token");
  readonly #status = h("div", "token-status");
  #tokens: readonly Listed[] | undefined;
  #secret: string | undefined;
  /** What recovering a lost token did. */
  #notice: string | undefined;
  readonly #task = new OneTask(
    () => this.#paint(),
    (error) => diagnostic(error, "Jig tokens unavailable."),
  );
  #epoch: number;
  #live = false;
  /** The person pressed the button, which takes no focus while it waits. */
  #submitted = false;

  constructor(viewer: LiveViewer, storage?: StorageLike, locks?: LockManager) {
    this.#viewer = viewer;
    this.#storage = storage;
    this.#locks = locks;
    this.#epoch = viewer.state.scopeEpoch;
    this.#choice = new TopicChoice((signal) => viewer.ownTopics(signal));
    this.#label.type = "text";
    this.#label.required = true;
    this.#label.maxLength = 64;
    this.#topics.type = "checkbox";
    this.#holder.addEventListener("change", () => this.#paintHolder());
    this.#paintHolder();
    this.#issue.type = "submit";
    this.#status.tabIndex = -1;
    const form = h(
      "form",
      "facet-grid",
      h("label", "facet-field", "Name", this.#label),
      h("label", "facet-field", "For", this.#use),
      h("label", "facet-field", "Access", this.#access),
      h("label", "facet-field", "Lasts", this.#hours),
      this.#holderField,
      this.#holderText,
      this.#topicsField,
      this.#choice.root,
      this.#issue,
    );
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      this.#submitted = true;
      this.#task.run((signal) => this.#create(signal));
    });
    this.root.append(
      h("h2", "", "Jig tokens"),
      h(
        "p",
        "muted",
        "Let the jig command line or a private tool read Jig as you.",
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
    const canOperate =
      authority?.capabilities.includes("work.operate") ?? false;
    if (canOperate && !this.#operate.parentElement)
      this.#access.append(this.#operate);
    if (!canOperate && this.#operate.parentElement) {
      this.#access.value = "read";
      this.#operate.remove();
    }
    this.root.hidden = authority?.principalKind !== "human";
    const live = state.phase === "live" && !this.root.hidden;
    if (live === this.#live && this.#tokens) return;
    this.#live = live;
    if (live && !this.#tokens && !this.#task.message)
      this.#task.run((signal) => this.#load(signal, true));
    this.#paint();
  }

  /** Only an agent’s token can have a right to topics. */
  #paintHolder(): void {
    const agent = this.#holder.value === "agent";
    this.#holderText.textContent = agent ? FOR_AGENT : FOR_PROGRAM;
    this.#topicsField.hidden = !agent;
    if (!agent) this.#topics.checked = false;
    if (agent) this.#choice.open();
    else this.#choice.close();
  }

  #agentTerms(): AgentTerms {
    return this.#holder.value === "agent"
      ? {
          createTopics: this.#topics.checked,
          namedTopics: this.#choice.chosen.length,
        }
      : undefined;
  }

  dispose(): void {
    this.#task.stop();
    this.#submitted = false;
    this.#secret = undefined;
    this.#holder.value = "program";
    this.#paintHolder();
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
    this.#savePending([...this.#pending(), { clientCorrelationId: id }]);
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
      "A token whose answer was lost was revoked, so you can try again.";
    return await this.#fetchTokens(signal);
  }

  /** Whether no other tab still holds the issuance, so it is abandoned. */
  async #revokeAbandoned(
    entry: PendingEntry,
    tokenId: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    let revoked = false;
    await this.#locks?.request(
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
    const terms = this.#agentTerms();
    const { chosen } = this.#choice;
    const clientCorrelationId = `relay-${randomHex(16)}`;
    this.#addPending(clientCorrelationId);
    const locks = this.#locks;
    // Read back, as a browser may drop the write without an error.
    if (!locks || !this.#isPending({ clientCorrelationId })) {
      this.#removePending(clientCorrelationId);
      this.#notice =
        "This browser cannot keep what is needed to revoke a lost token. Nothing was made.";
      return;
    }
    let unconfirmed: string | undefined;
    try {
      const issued = await locks.request(
        `jig-relay-token-issue/${clientCorrelationId}`,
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
              ...askedTerms(terms, chosen),
            },
            signal,
          );
          // Still under the lock, so no other tab takes it for an orphan.
          // One on other terms stays noted until it is revoked.
          if (sameTerms(reply.forAgent, terms))
            this.#removePending(clientCorrelationId);
          return reply;
        },
      );
      if (sameTerms(issued.forAgent, terms)) this.#show(issued.token);
      else unconfirmed = issued.tokenId;
    } catch (error) {
      if (error instanceof ViewerRefusal) {
        this.#removePending(clientCorrelationId);
        this.#explainRefusal(error, terms, chosen);
        return;
      }
      signal.throwIfAborted();
      const lost = diagnostic(error, "Jig’s answer was lost.");
      this.#notice = `${lost} If a token you did not see appears here, revoke it.`;
      if (await this.#revokeOrphan(clientCorrelationId, signal))
        this.#notice = `${lost} The token it made was revoked, so you can try again.`;
    }
    if (unconfirmed)
      await this.#endUnconfirmed(unconfirmed, clientCorrelationId, signal);
    else await this.#load(signal);
  }

  /** The panel shows every refusal but two that don’t name the cause: that of a
   * topic that closed meanwhile, and what an older Hub says to a request for an
   * agent’s token. */
  #explainRefusal(
    error: ViewerRefusal,
    terms: AgentTerms,
    chosen: readonly string[],
  ): void {
    if (chosen.length && error.code === "not-found") {
      this.#notice = TOPIC_GONE;
      this.#choice.open();
      return;
    }
    if (!terms || error.code !== "invalid-request") throw error;
    this.#notice = NOT_KNOWN;
  }

  /** Shows the new token, and starts the form over for the next one. */
  #show(secret: string): void {
    this.#secret = secret;
    this.#label.value = "";
    this.#holder.value = "program";
    this.#paintHolder();
  }

  /** Ends a token that the Hub made on other terms than the person chose. It
   * comes before any read, which could fail and leave the token alive. */
  async #endUnconfirmed(tokenId: string, id: string, signal: AbortSignal) {
    this.#notice = `${NOT_CONFIRMED} It still works: revoke ${tokenId.slice(0, 8)} below.`;
    try {
      await this.#revoke(tokenId, signal);
    } catch (error) {
      await this.#load(signal);
      throw error;
    }
    this.#removePending(id);
    this.#notice = `${NOT_CONFIRMED} It is revoked. Jig needs an update first. Ask whoever runs it.`;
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
        ` ${token.tokenClass === "human-mcp" ? "Private tools" : "Command line"} · ${termsText(token.forAgent)}expires `,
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
    else if (this.#tokens) content.push(notice("No active tokens."));
    replaceWithFocus(this.#status, ...content);
    if (!this.#submitted || this.#task.busy) return;
    this.#submitted = false;
    // The button lost the focus while it was off. What came of it stands here.
    if (document.activeElement === document.body) this.#status.focus();
  }
}
