// Scope: whether this device keeps the last list it was shown, and the
// person's way to make it forget.
import { button, h, replaceWithFocus } from "./dom.ts";

/** The browser storage key that says this device keeps nothing. */
const KEEP_KEY = "jig-relay-keep-view";
/** Changes at each sign-out, so every open tab stops keeping. */
const ENDED_KEY = "jig-relay-keep-ended";

type Flags = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function keepsView(storage: Flags): boolean {
  return storage.getItem(KEEP_KEY) !== "off";
}

function mark(storage: Flags): void {
  try {
    storage.setItem(ENDED_KEY, crypto.randomUUID());
  } catch (error) {
    // Full storage still lets go of a key, and that is a change too.
    void error;
    storage.removeItem(ENDED_KEY);
  }
}

/** Whether the browser holds the mark that a kept list needs. Ask it once, as
 * the page starts: a later sign-out ends keeping in this page only, and another
 * tab may keep a list after it. */
export function holdsMark(storage: Flags): boolean {
  return storage.getItem(ENDED_KEY) !== null;
}

/** The sign-in this page may keep the list of, while the person lets it and
 * nobody has signed out in any tab since the page opened. Without a mark whose
 * change would tell it so, it keeps nothing. */
export function keepingHere(storage: Flags): () => string | undefined {
  if (storage.getItem(ENDED_KEY) === null) mark(storage);
  const ended = storage.getItem(ENDED_KEY);
  return () =>
    ended !== null && keepsView(storage) && storage.getItem(ENDED_KEY) === ended
      ? ended
      : undefined;
}

/** Whether a change of `key` in another tab is a sign-out there. Without a key
 * the site's whole storage went. */
export function endedBy(key: string | null): boolean {
  return key === ENDED_KEY || key === null;
}

/** A sign-out: no open tab keeps the list from now on. */
export function endKeeping(storage: Flags): void {
  mark(storage);
}

/** The browser would not remove the list: this device keeps and shows none,
 * so nobody after the person sees it. */
export function refuseKeeping(storage: Flags): void {
  try {
    storage.setItem(KEEP_KEY, "off");
  } catch (error) {
    // Full: the mark's room is enough for this.
    void error;
    storage.removeItem(ENDED_KEY);
    storage.setItem(KEEP_KEY, "off");
  }
}

/** Turns keeping off or on. Either way the list is removed first; keeping
 * comes back only once nothing old is left. */
export async function setKeeping(
  storage: Flags,
  keep: boolean,
  forget: () => Promise<void>,
): Promise<boolean> {
  if (!keep) refuseKeeping(storage);
  try {
    await forget();
  } catch (error) {
    void error;
    refuseKeeping(storage);
    return false;
  }
  if (keep) storage.removeItem(KEEP_KEY);
  return true;
}

/** The Account page's panel for what this device keeps. */
export class DeviceKeep {
  readonly root = h("section", "account-panel");
  readonly #storage: Flags;
  readonly #forget: () => Promise<void>;
  readonly #canKeep: boolean;
  #said = "";

  constructor(storage: Flags, forget: () => Promise<void>, canKeep: boolean) {
    this.#storage = storage;
    this.#forget = forget;
    this.#canKeep = canKeep;
    this.update();
  }

  update(): void {
    // Also after "Forget this device": keeping can't be turned on again here.
    if (!this.#canKeep) {
      this.root.replaceChildren(
        h("h2", "", "This device"),
        h(
          "p",
          "",
          "This browser has no place for the list, so this device keeps none. If it kept one before, clearing this site's data in the browser's settings removes it. Jig reads the whole list each time it opens. Only an open page can retry a question press.",
        ),
      );
      return;
    }
    const keeps = keepsView(this.#storage);
    const text = keeps
      ? "This device keeps the last list it was shown, so Jig opens at once. It holds the titles of your work, private repositories too, and no token. Nothing in it can be acted on until Jig answers. This device can retry a question press for up to a day. It keeps a mark of the words, without the words themselves."
      : "This device keeps nothing. Jig reads the whole list each time it opens.";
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
    const done = await setKeeping(this.#storage, !keeps, this.#forget);
    this.#said = !done
      ? "The browser did not remove what Jig kept, so this device keeps and shows none. Clearing this site's data in the browser's settings removes it."
      : keeps
        ? "Forgotten. This device keeps nothing now."
        : "";
    this.update();
  }
}
