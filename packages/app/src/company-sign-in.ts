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
const ANSWER_MS = 8_000;
const AGAIN_MS = 5_000;

/** What the front offers, or undefined when it cannot say now. */
async function offered(): Promise<Offer | undefined> {
  const response = await fetch("/company/sign-in", {
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(ANSWER_MS),
  });
  // A front from before this sign-in does not know the address.
  if (response.status === 404) return NONE;
  if (!response.ok) return undefined;
  const body = Object(await response.json());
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
  readonly #told = h("p", "");
  readonly #leave: () => Promise<boolean>;
  readonly #reload: () => void;
  readonly #againMs: number;
  #offer = NONE;
  #lost = false;
  /** Why the page wants an offer. Another reason asks anew, since another tab
   * may have signed in meanwhile. */
  #wanted: "nobody" | "account" | undefined;
  #question = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    leave = endSession,
    reload = () => location.reload(),
    againMs = AGAIN_MS,
  ) {
    this.#againMs = againMs;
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
    this.#told.setAttribute("role", "status");
    this.root.append(this.#told, this.#link, this.#ended);
    this.root.hidden = true;
  }

  update({ phase, authority }: LiveState, account: boolean): void {
    // It stays while the page tries again by itself.
    this.#lost = !authority && (this.#lost || phase === "unavailable");
    const gateway =
      authority !== undefined &&
      identity(authority.principalId).via === GATEWAY;
    const atAccount = account && gateway ? "account" : undefined;
    const wanted = this.#lost ? "nobody" : atAccount;
    if (wanted !== this.#wanted) {
      this.#stop();
      if (wanted) void this.#ask();
    }
    this.#wanted = wanted;
    this.#show();
  }

  /** Say something that outlasts the person it is about. */
  tell(text: string): void {
    this.#told.textContent = text;
    this.#show();
  }

  dispose(): void {
    this.#stop();
  }

  /** The answer under way no longer counts, and nothing asks again. */
  #stop(): void {
    this.#question += 1;
    clearTimeout(this.#timer);
  }

  async #ask(): Promise<void> {
    const question = this.#question;
    const offer = await offered().catch(() => undefined);
    if (question !== this.#question) return;
    if (offer) this.#offer = offer;
    else this.#timer = setTimeout(() => void this.#ask(), this.#againMs);
    this.#show();
  }

  #show(): void {
    this.#link.hidden = !this.#wanted || !this.#offer.signIn;
    this.root.hidden = this.#link.hidden && !this.#told.textContent;
    this.#ended.hidden =
      this.#link.hidden || !this.#lost || !this.#offer.session;
    const href = signInHref();
    if (this.#link.getAttribute("href") !== href)
      this.#link.setAttribute("href", href);
  }

  async #forget(): Promise<void> {
    if (await this.#leave().catch(() => false)) return this.#reload();
    this.#said.textContent = "Could not sign you out. Try again in a moment.";
  }
}
