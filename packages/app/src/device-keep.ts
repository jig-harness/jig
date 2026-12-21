// Scope: whether this device keeps the last list it was shown, and the
// person's way to make it forget.
import { button, h, replaceWithFocus } from "./dom.ts";

/** The browser storage key that says a person asked this device to keep nothing. */
const KEEP_KEY = "jig-relay-keep-view";

type Flags = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function keepsView(storage: Flags): boolean {
  return storage.getItem(KEEP_KEY) !== "off";
}

/** Removes the kept list; where the browser would not, this device keeps and
 * shows none from now on, so nobody after the person sees it. */
export async function forgetOrRefuse(
  storage: Flags,
  forget: () => Promise<void>,
): Promise<boolean> {
  try {
    await forget();
    return true;
  } catch (error) {
    void error;
    storage.setItem(KEEP_KEY, "off");
    return false;
  }
}

/** The Account page's panel for what this device keeps. */
export class DeviceKeep {
  readonly root = h("section", "account-panel");
  readonly #storage: Flags;
  readonly #forget: () => Promise<void>;
  #said = "";

  constructor(storage: Flags, forget: () => Promise<void>) {
    this.#storage = storage;
    this.#forget = forget;
    this.update();
  }

  update(): void {
    const keeps = keepsView(this.#storage);
    const text = keeps
      ? "This device keeps the last list it was shown, so Relay opens at once. It holds the titles of your work, private repositories too, and no token. Nothing in it can be acted on until the Hub answers."
      : "This device keeps nothing. Relay reads the whole list each time it opens.";
    const action = keeps
      ? button("Forget this device")
      : button("Keep the list on this device");
    action.dataset.focus = "device-keep";
    action.addEventListener("click", () => void this.#toggle(keeps));
    replaceWithFocus(
      this.root,
      h("h2", "", "This device"),
      h("p", "", text),
      action,
      ...(this.#said ? [h("p", "", this.#said)] : []),
    );
  }

  async #toggle(keeps: boolean): Promise<void> {
    if (keeps) {
      this.#storage.setItem(KEEP_KEY, "off");
      this.#said = (await forgetOrRefuse(this.#storage, this.#forget))
        ? "Forgotten. This device keeps no list now."
        : "The browser did not remove the list. This device shows it no more; clearing this site's data in the browser's settings removes it.";
    } else {
      this.#storage.removeItem(KEEP_KEY);
      this.#said = "";
    }
    this.update();
  }
}
