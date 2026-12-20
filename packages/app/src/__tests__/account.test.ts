// Scope: what the menu under the initials and the Account page say about the
// person the Hub knows, and what they leave out where it says nothing.
import { expect, test } from "bun:test";
import { AccountCard, identity, ProfileMenu } from "../account.ts";
import { h } from "../dom.ts";
import type { LiveState } from "../live-viewer.ts";
import { useDocument } from "./dom.ts";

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
  const menu = new ProfileMenu(theme);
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
  const leave = dialog?.querySelector<HTMLElement>(":scope > p");
  expect(leave?.textContent).toContain("access gateway");
  expect(leave?.hidden).toBe(false);
  expect(dialog?.textContent).not.toContain("Sign out");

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

test("a click beside the menu closes it, and one inside does not", () => {
  const menu = new ProfileMenu(h("label"));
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
  const menu = new ProfileMenu(h("label"));
  const card = new AccountCard();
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
  const card = new AccountCard();
  card.update(stateOf(maya));
  const said = () =>
    [...card.root.querySelectorAll("dd")].map((node) => node.textContent);
  expect(said().slice(0, 4)).toEqual([
    "Access gateway",
    "Managed externally",
    "View work, answer and steer it and see hosts",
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
