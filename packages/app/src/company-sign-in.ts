// Scope: signing in with the company's identity provider, as the page offers
// it. The Hub runs the sign-in and the browser keeps its session in a cookie no
// script can read, so the page asks its front whether there is one. Only a page
// that shows nobody, or the front's own viewer on the Account page, asks.
import { GATEWAY, identity } from "./account.ts";
import { h, link } from "./dom.ts";
import type { LiveState } from "./live-viewer.ts";
import { endSession } from "./protocol.ts";

interface Offer {
  /** Whether people can sign in here. */
  readonly signIn: boolean;
  /** Whether this browser holds a session, live or ended. */
  readonly session: boolean;
}

const NONE: Offer = { signIn: false, session: false };

async function offered(): Promise<Offer> {
  const response = await fetch("/company/sign-in", {
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
  });
  const body = Object(response.ok ? await response.json() : undefined);
  return { signIn: body.signIn === true, session: body.session === true };
}

/** Where to sign in, and come back to this page. */
const signInHref = () =>
  `/auth/login?return=${encodeURIComponent(`${location.pathname}${location.search}${location.hash}`)}`;

export class CompanySignIn {
  readonly root = h("section", "company-sign-in");
  readonly #link = link(
    "Sign in with your company",
    signInHref(),
    "button primary",
  );
  readonly #ended = h("div", "");
  readonly #said = h("p", "");
  readonly #leave: () => Promise<boolean>;
  readonly #reload: () => void;
  #offer = NONE;
  #lost = false;
  #wanted = false;

  constructor(leave = endSession, reload = () => location.reload()) {
    this.#leave = leave;
    this.#reload = reload;
    const other = h("button", "button", "Use the access gateway instead");
    other.type = "button";
    other.addEventListener("click", () => void this.#forget());
    this.#said.setAttribute("role", "status");
    this.#ended.append(
      h("p", "", "Your company sign-in has ended or gives no access here."),
      other,
      this.#said,
    );
    this.root.setAttribute("aria-label", "Company sign-in");
    this.root.append(this.#link, this.#ended);
    this.root.hidden = true;
  }

  update({ phase, authority }: LiveState, account: boolean): void {
    // It stays while the page tries again by itself.
    this.#lost = !authority && (this.#lost || phase === "unavailable");
    const gateway =
      authority !== undefined &&
      identity(authority.principalId).via === GATEWAY;
    const wanted = this.#lost || (account && gateway);
    if (wanted && !this.#wanted) void this.#ask();
    this.#wanted = wanted;
    this.#show();
  }

  async #ask(): Promise<void> {
    this.#offer = await offered().catch(() => NONE);
    this.#show();
  }

  #show(): void {
    this.root.hidden = !this.#wanted || !this.#offer.signIn;
    this.#ended.hidden = !this.#lost || !this.#offer.session;
    const href = signInHref();
    if (this.#link.getAttribute("href") !== href)
      this.#link.setAttribute("href", href);
  }

  async #forget(): Promise<void> {
    if (await this.#leave().catch(() => false)) return this.#reload();
    this.#said.textContent = "Could not sign you out. Try again in a moment.";
  }
}
