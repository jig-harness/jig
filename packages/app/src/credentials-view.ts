// Scope: the settings for personal GitHub tokens: a sign-in through the Hub's
// GitHub App or a pasted token, which are kept, how they are protected, and
// for how long an unlock lasts.
import type {
  Account,
  CredentialVault,
  VaultState,
  VaultStatus,
} from "./credential-vault.ts";
import { MAX_MINUTES } from "./credential-vault.ts";
import { button, h, notice, replaceWithFocus, sourceLink } from "./dom.ts";

const NEW_TOKEN =
  "https://github.com/settings/personal-access-tokens/new?name=Jig%20Relay&description=Answers%20and%20assignments%20sent%20from%20Relay&expires_in=30&issues=write&pull_requests=write";

const statusText: Record<VaultStatus, string> = {
  unavailable: "Connect to the Hub to manage your tokens.",
  empty: "No GitHub token is kept in this browser.",
  locked: "Your tokens are kept encrypted and are locked.",
  open: "Your tokens are ready to use.",
  "other-viewer":
    "The tokens here belong to another person or Hub. Forget them to add yours.",
  damaged: "The kept tokens cannot be read. Forget them to start again.",
};

function field(label: string, input: HTMLElement, hint?: string): HTMLElement {
  return h(
    "label",
    "facet-field",
    label,
    input,
    hint && h("span", "muted", hint),
  );
}

function textInput(type = "text"): HTMLInputElement {
  const input = h("input");
  input.type = type;
  input.autocomplete = "off";
  input.spellcheck = false;
  return input;
}

export class CredentialsView {
  readonly root = h("section", "account-panel");
  readonly #vault: CredentialVault;
  readonly #phone: () => boolean;
  readonly #status = h("div", "credential-status");
  readonly #protection = h("div", "credential-protection");
  readonly #token = textInput("password");
  readonly #owners = textInput();
  readonly #dispatchTo = textInput();
  readonly #cannotMerge = h("input");
  readonly #minutes = textInput("number");
  readonly #add = button("Test and keep", "button primary");
  readonly #signIn = button("Sign in with GitHub", "button");
  readonly #code = h("div", "sign-in-code");
  readonly #addForm: HTMLFormElement;
  readonly #mergeField: HTMLElement;
  readonly #signInHint = h(
    "p",
    "muted",
    "Sign in through the Hub's GitHub App: GitHub shows you as the author, and the sign-in renews itself.",
  );
  readonly #tokenLead = h("span", "");
  #key = "";
  #signingIn = false;
  /** Whether the front offers the sign-in, once it was asked. */
  #offered: boolean | undefined;

  constructor(vault: CredentialVault, phone: () => boolean) {
    this.#vault = vault;
    this.#phone = phone;
    this.#status.tabIndex = -1;
    this.#status.setAttribute("aria-live", "polite");
    this.#protection.tabIndex = -1;
    this.#token.required = true;
    this.#cannotMerge.type = "checkbox";
    this.#mergeField = h(
      "label",
      "check-field",
      this.#cannotMerge,
      "This token has no access to repository contents, so it cannot merge.",
    );
    this.#add.type = "submit";
    this.#code.setAttribute("aria-live", "polite");
    this.#signIn.addEventListener("click", () => void this.#signInFlow());
    this.#addForm = h(
      "form",
      "facet-grid",
      field(
        "Act for these owners",
        this.#owners,
        "Organizations or accounts, separated by commas. Leave empty for every other owner.",
      ),
      field(
        "Assign dispatched issues to",
        this.#dispatchTo,
        "The account your factory picks work up as. Leave empty to turn dispatch off.",
      ),
      this.#signInHint,
      this.#signIn,
      this.#code,
      h(
        "p",
        "muted",
        this.#tokenLead,
        " with write access to issues and pull requests only. It goes to GitHub and never to the Hub. ",
        sourceLink("Create one on GitHub", NEW_TOKEN),
      ),
      field("GitHub token", this.#token),
      this.#mergeField,
      this.#add,
    );
    this.#addForm.addEventListener("submit", (event) => {
      event.preventDefault();
      void this.#submit();
    });
    this.root.append(
      h("h2", "", "GitHub tokens"),
      this.#status,
      this.#addForm,
      this.#protection,
    );
    this.update();
  }

  async #submit(): Promise<void> {
    const token = this.#token.value;
    this.#token.value = "";
    const kept = await this.#vault.add({
      token,
      owners: this.#owners.value,
      dispatchTo: this.#dispatchTo.value,
      cannotMerge: this.#cannotMerge.checked,
    });
    if (!kept) return;
    this.#owners.value = "";
    this.#dispatchTo.value = "";
    this.#cannotMerge.checked = false;
  }

  /** Show the code to enter at GitHub, then keep the sign-in with the owners
   * and dispatch chosen in the form. */
  async #signInFlow(): Promise<void> {
    this.#signingIn = true;
    const code = await this.#vault.startSignIn();
    if (code)
      this.#code.replaceChildren(
        h("p", "", "Enter this code at GitHub, then come back here:"),
        h("strong", "", code.userCode),
        sourceLink("Open github.com/login/device", code.verificationUri),
      );
    const kept =
      code &&
      (await this.#vault.finishSignIn(code, {
        owners: this.#owners.value,
        dispatchTo: this.#dispatchTo.value,
      }));
    this.#signingIn = false;
    this.#code.replaceChildren();
    if (!kept) return;
    this.#owners.value = "";
    this.#dispatchTo.value = "";
  }

  /** Offer the sign-in only where the front knows the Hub's App. */
  async #askOffer(): Promise<void> {
    this.#offered = false;
    // Without an answer, the next change of the page asks again.
    this.#offered = await this.#vault.signInOffered().catch(() => undefined);
    this.#showSignIn();
  }

  #showSignIn(): void {
    const hidden = !this.#offered || this.#phone();
    this.#signInHint.hidden = hidden;
    this.#signIn.hidden = hidden;
    this.#code.hidden = hidden;
    this.#tokenLead.textContent = hidden
      ? "Use a fine-grained token"
      : "Or use a fine-grained token of your own";
  }

  /** Nothing typed may outlive a lock or the page. */
  clear(): void {
    this.#token.value = "";
  }

  update(): void {
    const state = this.#vault.state;
    const phone = this.#phone();
    const key = JSON.stringify([
      state.status,
      state.unlock,
      state.minutes,
      state.problem,
      state.busy,
      phone,
      state.accounts.map(({ revision }) => revision),
    ]);
    if (key === this.#key) return;
    this.#key = key;
    const writable = state.status === "empty" || state.status === "open";
    this.#addForm.hidden = !writable;
    if (!writable) this.clear();
    if (writable && this.#offered === undefined) void this.#askOffer();
    this.#showSignIn();
    this.#add.disabled = state.busy;
    this.#signIn.disabled = state.busy;
    this.#mergeField.hidden = !phone;
    this.#cannotMerge.required = phone;
    this.#renderStatus(state);
    this.#renderProtection(state, writable);
  }

  #action(
    text: string,
    act: () => void,
    busy: boolean,
    style = "button",
  ): HTMLButtonElement {
    const control = button(text, style);
    control.dataset.focus = text;
    control.disabled = busy;
    control.addEventListener("click", act);
    return control;
  }

  #account(account: Account, busy: boolean): HTMLElement {
    const { login, owners, dispatchTo } = account;
    return h(
      "li",
      "",
      h("strong", "", login),
      h(
        "span",
        "muted",
        ` ${owners.length ? `For ${owners.join(", ")}` : "For every other owner"} · ${dispatchTo ? `Dispatches to ${dispatchTo}` : "Dispatch off"} `,
      ),
      this.#action(
        `Remove ${login}`,
        () => void this.#vault.remove(login),
        busy,
        "button subtle",
      ),
    );
  }

  #renderStatus(state: VaultState): void {
    const { status, accounts, busy, problem, unlock } = state;
    const content: HTMLElement[] = [h("p", "", statusText[status])];
    if (problem) content.push(notice(problem));
    if (busy)
      content.push(
        h(
          "p",
          "muted",
          this.#signingIn
            ? "Signing in with GitHub…"
            : "Follow your device's prompts…",
        ),
      );
    if (accounts.length)
      content.push(
        h(
          "ul",
          "link-list",
          ...accounts.map((account) => this.#account(account, busy)),
        ),
      );
    const actions = h("div", "detail-actions");
    if (status === "locked")
      actions.append(
        this.#action(
          "Unlock",
          () => void this.#vault.unlock(),
          busy,
          "button primary",
        ),
      );
    if (status === "open" && unlock)
      actions.append(this.#action("Lock now", () => this.#vault.lock(), false));
    if (status !== "empty" && status !== "unavailable")
      actions.append(
        this.#action(
          "Forget all tokens here",
          () => this.#vault.forget(),
          false,
          "button subtle",
        ),
      );
    if (actions.childElementCount) content.push(actions);
    replaceWithFocus(this.#status, ...content);
  }

  #renderProtection(state: VaultState, writable: boolean): void {
    const { unlock, minutes, busy } = state;
    this.#protection.hidden = !writable;
    const toggle = this.#action(
      unlock ? "Keep tokens without encryption" : "Turn on local unlock",
      () => void this.#vault.setUnlock(!unlock),
      busy,
      unlock ? "button subtle" : "button",
    );
    const content: HTMLElement[] = [
      h("h3", "", unlock ? "Local unlock is on" : "Local unlock is off"),
      h(
        "p",
        "muted",
        unlock
          ? "Tokens are encrypted with a key your device makes after it checks you. Turning this off lets anyone who can use this browser profile read and use them."
          : "Tokens are kept unencrypted. Anyone who can use this browser profile can read and use them.",
      ),
      toggle,
    ];
    if (unlock) {
      this.#minutes.min = "1";
      this.#minutes.max = String(MAX_MINUTES);
      this.#minutes.value = String(minutes);
      this.#minutes.dataset.focus = "minutes";
      const save = this.#action(
        "Save time",
        () => void this.#vault.setMinutes(Number(this.#minutes.value)),
        busy,
      );
      content.push(
        h(
          "div",
          "query-bar",
          field("Minutes before it locks again", this.#minutes),
          save,
        ),
      );
    }
    replaceWithFocus(this.#protection, ...content);
  }
}
