// Scope: what the menu under the initials and the Account page say about the
// person the Hub knows, and what they leave out where it says nothing.
import { expect, spyOn, test } from "bun:test";
import { AccountCard, identity, ProfileMenu } from "../account.ts";
import { h } from "../dom.ts";
import type { LiveState } from "../live-viewer.ts";
import { until, useDocument } from "./dom.ts";

useDocument();

const maya = {
  principalId: "front:maya.chen:40example.org",
  principalKind: "human",
  fleetScope: "all",
  grantRevision: 1,
  grantExpiresAtMs: Date.UTC(2027, 0, 5, 12),
  capabilities: ["work.read", "work.operate", "fleet.read"],
} as unknown as NonNullable<LiveState["authority"]>;
const stateOf = (authority: LiveState["authority"]) =>
  ({ authority }) as LiveState;

test("the name and initials come from the identity the Hub reports", () => {
  expect(identity("front:maya.chen:40example.org")).toEqual({
    name: "maya.chen",
    handle: "maya.chen@example.org",
    initials: "MC",
    via: "Access gateway",
  });
  // A character of several bytes, and one that is a letter of no word.
  expect(identity("front:zo:c3:ab-ada-b").initials).toBe("ZA");
  expect(identity("front:zo:c3:ab").name).toBe("zoë");
  expect(identity("github:octo-cat")).toEqual({
    name: "octo-cat",
    handle: undefined,
    initials: "OC",
    via: "GitHub",
  });
  // Only the gateway's names are written so.
  expect(identity("oidc:a:40b").name).toBe("a:40b");
  expect(identity("github:1001").initials).toBe("");
  expect(identity("other:9").via).toBeUndefined();
  expect(identity("other:9").name).toBe("other:9");
});

test("the menu names the person, leads to Account and tells how to leave", () => {
  const theme = h("label", "", "Theme");
  const menu = new ProfileMenu(theme, async () => true);
  document.body.append(menu.root);
  menu.update(stateOf(maya), false);
  const open = menu.root.querySelector<HTMLElement>("[aria-haspopup]");
  const dialog = menu.root.querySelector("dialog");
  expect(open?.getAttribute("aria-label")).toBe("Profile for maya.chen");
  expect(open?.textContent).toBe("MC");
  expect(open?.hasAttribute("aria-current")).toBe(false);
  open?.click();
  expect(dialog?.open).toBe(true);
  expect(dialog?.contains(theme)).toBe(true);
  expect(dialog?.querySelector("header small")?.textContent).toBe(
    "maya.chen@example.org",
  );
  const leave = dialog?.querySelector<HTMLElement>(".sign-out");
  expect(leave?.hidden).toBe(false);

  const close = () =>
    dialog?.querySelector<HTMLElement>("[aria-label='Close profile']");
  close()?.focus();
  menu.update(stateOf({ ...maya, principalId: "github:octo" }), true);
  expect(document.activeElement).toBe(close() ?? null);
  expect(open?.getAttribute("aria-current")).toBe("page");
  expect(leave?.hidden).toBe(true);
  close()?.click();
  expect(dialog?.open).toBe(false);

  open?.click();
  const account = dialog?.querySelector("a");
  expect(account?.getAttribute("href")).toBe("#account");
  account?.click();
  expect(dialog?.open).toBe(false);
});

test("Sign out ends this device's notices first, then names the gateway", async () => {
  for (const ended of [true, false]) {
    const calls: PromiseWithResolvers<boolean>[] = [];
    const endDevice = () => {
      const call = Promise.withResolvers<boolean>();
      calls.push(call);
      return call.promise;
    };
    const menu = new ProfileMenu(h("label"), endDevice);
    const card = new AccountCard(endDevice);
    for (const view of [menu, card]) {
      view.update(stateOf(maya), false);
      const button =
        view.root.querySelector<HTMLButtonElement>(".sign-out > button");
      const said = view.root.querySelector(".sign-out > p");
      expect(button?.textContent).toBe("Sign out");
      button?.click();
      button?.click();
      expect(said?.textContent).not.toContain("gateway");
      expect(calls).toHaveLength(1);
      calls.pop()?.resolve(ended);
      await Promise.resolve();
      await Promise.resolve();
      expect(said?.textContent).toContain(
        ended ? "gets no more notices" : "could not be ended",
      );
      expect(said?.textContent).toContain("access gateway");
    }
    // The next person does not read what the last one was told.
    menu.update(stateOf({ ...maya, principalId: "front:bob" }), false);
    expect(menu.root.querySelector(".sign-out > p")?.textContent).toBe("");
  }
});

test("Sign out ends a company's session, and says that the provider's goes on", async () => {
  const ada = { ...maya, principalId: "oidc:0a1b" };
  for (const [ended, left, words] of [
    [true, true, "You are signed out."],
    [false, true, "You are signed out."],
    [true, false, "Could not sign you out"],
    [true, "unreachable", "Could not sign you out"],
  ] as const) {
    const steps: string[] = [];
    const session = {
      end: async () => {
        steps.push("session");
        if (left === "unreachable") throw new TypeError("offline");
        return left;
      },
      left: (notices: boolean) => void steps.push(`left ${notices}`),
    };
    const endDevice = async () => {
      steps.push("notices");
      return ended;
    };
    const menu = new ProfileMenu(h("label"), endDevice, session);
    const card = new AccountCard(endDevice, session);
    for (const view of [menu, card]) {
      view.update(stateOf(ada), false);
      const leave = view.root.querySelector<HTMLElement>(".sign-out");
      expect(leave?.hidden).toBe(false);
      const said = leave?.querySelector<HTMLElement>("p:last-child");
      expect(said?.hidden).toBe(false);
      expect(said?.textContent).toContain("own sign-in stays open");
      leave?.querySelector("button")?.click();
      await until(() => leave?.textContent?.includes(words) === true);
      // The notices need the session, so they end before it.
      expect(steps.splice(0)).toEqual([
        "notices",
        "session",
        ...(left === true ? [`left ${ended}`] : []),
      ]);
      expect(leave?.textContent).not.toContain("gateway");
    }
    menu.update(stateOf(maya), false);
    const note = menu.root.querySelector<HTMLElement>(
      ".sign-out > p:last-child",
    );
    expect(note?.hidden).toBe(true);
  }
});

test("notices that never end do not keep a person signed in", async () => {
  const deadline = new AbortController();
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(
    deadline.signal,
  );
  try {
    const left: boolean[] = [];
    const card = new AccountCard(() => new Promise(() => undefined), {
      end: async () => true,
      left: (notices) => void left.push(notices),
    });
    card.update(stateOf({ ...maya, principalId: "oidc:0a1b" }));
    card.root.querySelector<HTMLElement>(".sign-out button")?.click();
    expect(timeout).toHaveBeenCalledWith(15_000);
    deadline.abort();
    await until(() => left.length > 0);
    expect(left).toEqual([false]);
  } finally {
    timeout.mockRestore();
  }
});

test("a click beside the menu closes it, and one inside does not", () => {
  const menu = new ProfileMenu(h("label"), async () => true);
  document.body.append(menu.root);
  menu.update(stateOf(maya), false);
  const dialog = menu.root.querySelector("dialog");
  if (!dialog) throw new Error("No menu");
  dialog.getBoundingClientRect = () => new window.DOMRect(100, 50, 300, 200);
  const at = (target: Element, clientX: number, clientY: number) => {
    if (!dialog.open) dialog.showModal();
    target.dispatchEvent(
      new window.MouseEvent("click", { clientX, clientY, bubbles: true }),
    );
    return dialog.open;
  };
  expect(at(dialog, 200, 100)).toBe(true);
  for (const [x, y] of [
    [99, 100],
    [401, 100],
    [200, 49],
    [200, 251],
  ] as const)
    expect(at(dialog, x, y)).toBe(false);
  // The keyboard presses a control at no place at all.
  expect(at(dialog.querySelector("header") ?? dialog, 0, 0)).toBe(true);
  const head = dialog.querySelector("h2");
  menu.update(stateOf({ ...maya }), false);
  expect(dialog.querySelector("h2")).toBe(head);
});

test("a lost connection takes the person out of the page", () => {
  const menu = new ProfileMenu(h("label"), async () => true);
  const card = new AccountCard(async () => true);
  for (const view of [menu, card]) view.update(stateOf(maya), false);
  for (const view of [menu, card]) {
    view.update(stateOf(undefined), false);
    expect(view.root.textContent).not.toContain("maya");
    expect(view.root.textContent).toContain("Identity unknown");
  }
  expect(card.root.querySelector("dl")).toBeNull();
  expect(menu.root.querySelector("button .avatar .icon")).not.toBeNull();
});

test("the card says how long and what for, and stays as a person left it", () => {
  const card = new AccountCard(async () => true);
  card.update(stateOf(maya));
  const said = () =>
    [...card.root.querySelectorAll("dd")].map((node) => node.textContent);
  expect(said().slice(0, 4)).toEqual([
    "Access gateway",
    "Managed externally",
    "View work, answer and steer it and see machines",
    "All",
  ]);
  expect(said()[4]).toContain("2027");
  const more = () => card.root.querySelector<HTMLElement>(".account-more");
  expect(card.root.hasAttribute("data-folded")).toBe(true);
  expect(more()?.getAttribute("aria-expanded")).toBe("false");
  more()?.click();
  card.update(stateOf({ ...maya, capabilities: ["work.read"] }));
  expect(said().slice(2, 4)).toEqual(["View work", "All"]);
  card.update(
    stateOf({ ...maya, capabilities: ["work.read"], fleetScope: "none" }),
  );
  expect(card.root.hasAttribute("data-folded")).toBe(false);
  expect(more()?.getAttribute("aria-expanded")).toBe("true");
  expect(said().slice(2, 4)).toEqual(["View work", "None"]);
  more()?.click();
  expect(card.root.hasAttribute("data-folded")).toBe(true);
  card.update(stateOf({ ...maya, principalId: "github:octo" }));
  expect(said().slice(0, 2)).toEqual(["GitHub", "Unknown"]);
  expect(card.root.textContent).not.toContain("Sign out");
});
