// Scope: who the Hub says is looking, as the initials in the bar with their
// menu, and as the card on the Account page.
import type { ViewerHelloReply } from "@jig/protocol/contract";
import { closesOutside, h, link, replaceWithFocus, timestamp } from "./dom.ts";
import { icon, type IconName } from "./icons.ts";
import type { LiveState } from "./live-viewer.ts";
import { endSession } from "./protocol.ts";
import { relayHref } from "./routes.ts";

type Authority = ViewerHelloReply["payload"];

export interface Identity {
  readonly name: string;
  /** The whole identity, where the name is only a part of it. */
  readonly handle: string | undefined;
  readonly initials: string;
  /** Who verified the sign-in, or undefined for a kind this page lacks. */
  readonly via: string | undefined;
}

const SIGN_INS: Readonly<Record<string, string>> = {
  front: "Access gateway",
  github: "GitHub",
  oidc: "Organization SSO",
};
export const GATEWAY = SIGN_INS.front;
const COMPANY = SIGN_INS.oidc;

/** The Hub writes each character that a principal ID lacks as `:` and its
 * bytes in hex. What is no such text stays as it came. */
function decoded(name: string): string {
  return name.replace(/(?::[0-9a-f]{2})+/g, (part) =>
    new TextDecoder().decode(
      Uint8Array.from(part.slice(1).split(":"), (byte) =>
        Number.parseInt(byte, 16),
      ),
    ),
  );
}

/** The Hub knows no display name, so the name is what the identity says. */
export function identity(principalId: string): Identity {
  const [, prefix = "", rest = ""] = /^([a-z]+):(.+)$/.exec(principalId) ?? [];
  const via = SIGN_INS[prefix];
  const full =
    via === GATEWAY && via ? decoded(rest) : via ? rest : principalId;
  const name = full.split("@")[0] || full;
  const initials = name
    .split(/[^\p{L}\p{N}]+/u)
    .flatMap((word) => word.match(/^\p{L}/u) ?? [])
    .slice(0, 2)
    .join("")
    .toUpperCase();
  return { name, handle: name === full ? undefined : full, initials, via };
}

function avatar(initials: string | undefined): HTMLElement {
  const node = h("span", "avatar", initials || icon("account", 17));
  node.setAttribute("aria-hidden", "true");
  return node;
}

function person(who: Identity | undefined): HTMLElement {
  return h(
    "div",
    "",
    h("h2", "", who?.name ?? "Identity unknown"),
    h("small", "", who ? who.handle : "Jig has not said who you are."),
  );
}

const whoIn = ({ authority }: LiveState) =>
  authority && identity(authority.principalId);

/** How a person leaves the session the Hub keeps for a company sign-in. */
interface SessionEnd {
  end(): Promise<boolean>;
  /** Take the person's work off the page, which then is whoever the browser is.
   * Says so when this device still gets their notices. */
  left(noticesEnded: boolean): void;
}
const sessionEnd: SessionEnd = {
  end: endSession,
  left: () => location.reload(),
};

const NOTICES_MS = 15_000;

/** Whether the notices ended, also when the browser never answers. */
async function inTime(ending: Promise<boolean>): Promise<boolean> {
  const late = Promise.withResolvers<boolean>();
  AbortSignal.timeout(NOTICES_MS).addEventListener(
    "abort",
    () => late.resolve(false),
    { once: true },
  );
  return Promise.race([ending.catch(() => false), late.promise]);
}

/** Ends this device's notices before the person leaves. A gateway tells the
 * Hub nothing when they sign out there, and has no address the Hub knows, so
 * that last step is said rather than taken. A company's session is the Hub's
 * own and ends here, while the one at the provider goes on. */
class SignOut {
  readonly root = h("div", "sign-out");
  readonly #button = h("button", "button", "Sign out");
  readonly #note = h(
    "p",
    "",
    "Your company’s own sign-in stays open in this browser, so signing in again may ask for no password.",
  );
  readonly #said = h("p", "");
  readonly #endDevice: () => Promise<boolean>;
  readonly #session: SessionEnd;
  #company = false;

  constructor(endDevice: () => Promise<boolean>, session: SessionEnd) {
    this.#endDevice = endDevice;
    this.#session = session;
    this.#button.type = "button";
    this.#button.dataset.focus = "sign-out";
    this.#said.setAttribute("role", "status");
    this.#button.addEventListener("click", () => {
      if (this.#button.getAttribute("aria-disabled") === "true") return;
      this.#button.setAttribute("aria-disabled", "true");
      this.#said.textContent = "Ending notices on this device…";
      const leaving = this.#company
        ? this.#leaveCompany()
        : this.#leaveGateway();
      void leaving.then((said) => {
        this.#button.removeAttribute("aria-disabled");
        this.#said.textContent = said;
      });
    });
    this.root.append(this.#button, this.#said, this.#note);
  }

  async #leaveGateway(): Promise<string> {
    return (await this.#endDevice())
      ? "This device gets no more notices. To finish, sign out at your organization’s access gateway."
      : "Notices could not be ended on this device. Block them in the browser’s settings for this site, then sign out at your organization’s access gateway.";
  }

  async #leaveCompany(): Promise<string> {
    const ended = await inTime(this.#endDevice());
    if (!(await this.#session.end().catch(() => false)))
      return "Could not sign you out. Try again in a moment.";
    this.#session.left(ended);
    return "You are signed out.";
  }

  /** Only a sign-in the page knows how to leave has the button. */
  show(via: string | undefined): void {
    this.#company = via === COMPANY && via !== undefined;
    this.#note.hidden = !this.#company;
    this.root.hidden = !this.#company && via !== GATEWAY;
  }

  /** Forgets what it said to the person before. */
  clear(): void {
    this.#said.textContent = "";
  }
}

/** The initials in the bar, and what opens under them. */
export class ProfileMenu {
  readonly root = h("div", "profile");
  readonly #open = h("button", "app-tool profile-open");
  readonly #menu = h("dialog", "profile-menu");
  readonly #head = h("header", "");
  readonly #leave: SignOut;
  #key: string | undefined;

  constructor(
    theme: HTMLElement,
    endDevice: () => Promise<boolean>,
    session = sessionEnd,
  ) {
    this.#leave = new SignOut(endDevice, session);
    this.#open.type = "button";
    this.#open.setAttribute("aria-haspopup", "dialog");
    this.#open.addEventListener("click", () => this.#menu.showModal());
    const account = link("Account", relayHref("account"), "profile-account");
    account.prepend(icon("account", 17));
    account.append(icon("open", 17));
    account.addEventListener("click", () => this.#menu.close());
    this.#menu.setAttribute("aria-label", "Profile");
    closesOutside(this.#menu);
    this.#menu.append(
      this.#head,
      account,
      h("div", "profile-theme", "Appearance", theme),
      this.#leave.root,
    );
    this.root.append(this.#open, this.#menu);
  }

  update(state: LiveState, current: boolean): void {
    if (current) this.#open.setAttribute("aria-current", "page");
    else this.#open.removeAttribute("aria-current");
    const key = state.authority?.principalId ?? "";
    if (key === this.#key) return;
    this.#key = key;
    const who = whoIn(state);
    const label = who ? `Profile for ${who.name}` : "Profile";
    this.#open.title = label;
    this.#open.setAttribute("aria-label", label);
    this.#open.replaceChildren(avatar(who?.initials));
    const close = h("button", "app-tool", icon("close", 18));
    close.type = "button";
    close.dataset.focus = "close-profile";
    close.setAttribute("aria-label", "Close profile");
    close.addEventListener("click", () => this.#menu.close());
    replaceWithFocus(this.#head, avatar(who?.initials), person(who), close);
    this.#leave.clear();
    this.#leave.show(who?.via);
  }
}

const abilities: Record<Authority["capabilities"][number], string> = {
  "work.read": "View work",
  "work.operate": "answer and steer it",
  "work.merge": "merge",
  "health.read": "see health",
  "fleet.read": "see machines",
  "fleet.admin": "manage machines",
  "hub.export": "export its data",
  "teams.configure": "set up teams",
};

const hosts: Record<Authority["fleetScope"], string> = {
  none: "None",
  owned: "Your own",
  "team-scoped": "Your team’s",
  all: "All",
};

function permissions({ capabilities }: Authority): string {
  const said = Object.entries(abilities)
    .filter(([name]) => capabilities.some((held) => held === name))
    .map(([, words]) => words);
  const text = [said.slice(0, -1).join(", "), said.at(-1)]
    .filter(Boolean)
    .join(" and ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function facts(
  ...items: readonly (readonly [IconName, string, Node | string])[]
): HTMLElement {
  return h(
    "dl",
    "",
    ...items.flatMap(([sign, term, value]) => [
      h("dt", "", icon(sign, 16), term),
      h("dd", "", value),
    ]),
  );
}

/** Who is signed in, how, and what the Hub lets them do. */
export class AccountCard {
  readonly root = h("aside", "account-card");
  #key: string | undefined;
  /** A narrow page folds the facts away until a person asks for them. */
  #folded = true;
  readonly #leave: SignOut;

  constructor(endDevice: () => Promise<boolean>, session = sessionEnd) {
    this.#leave = new SignOut(endDevice, session);
  }

  update(state: LiveState): void {
    const { authority } = state;
    const key = JSON.stringify([
      authority?.principalId,
      authority?.grantExpiresAtMs,
      authority?.capabilities,
      authority?.fleetScope,
      authority?.workIdentities,
    ]);
    if (key === this.#key) return;
    this.#key = key;
    const who = whoIn(state);
    replaceWithFocus(
      this.root,
      h("header", "", avatar(who?.initials), person(who)),
      ...(who && authority ? this.#access(who, authority) : []),
    );
  }

  #access({ via }: Identity, authority: Authority): HTMLElement[] {
    const managed = via === GATEWAY;
    const company = via === COMPANY;
    this.#leave.show(via);
    const until = timestamp(authority.grantExpiresAtMs);
    const body = h(
      "div",
      "",
      h(
        "section",
        "",
        h("h3", "", "Session"),
        facts(
          ["key", "Signed in via", via ?? "Unknown"],
          [
            "clock",
            "Session expiry",
            managed
              ? "Managed externally"
              : company
                ? "12 hours after signing in"
                : "Unknown",
          ],
        ),
        (managed || company) && this.#leave.root,
      ),
      h(
        "section",
        "",
        h("h3", "", "Access"),
        facts(
          ["checked", "Permissions", permissions(authority)],
          ["work", "Machines", hosts[authority.fleetScope]],
          ["clock", "Access ends", until],
        ),
        !!authority.workIdentities?.length &&
          facts([
            "account",
            "You are",
            authority.workIdentities
              .map(({ source, id }) => `${id} (${source})`)
              .join(", "),
          ]),
        h("p", "", "You can’t change permissions here."),
      ),
    );
    const toggle = h("button", "account-more", "Session and access");
    const sign = h("span", "");
    toggle.type = "button";
    toggle.dataset.focus = "account-more";
    toggle.append(sign);
    const show = () => {
      this.root.toggleAttribute("data-folded", this.#folded);
      toggle.setAttribute("aria-expanded", String(!this.#folded));
      sign.textContent = this.#folded ? "+" : "−";
    };
    toggle.addEventListener("click", () => {
      this.#folded = !this.#folded;
      show();
    });
    show();
    return [toggle, body];
  }
}
