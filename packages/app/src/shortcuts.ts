// Scope: what a key means where it is pressed. Who acts on it is keyboard.ts.
import type { Section } from "./routes.ts";

/** The letter that opens each page after "g". */
export const destinations = {
  w: "work",
  m: "merge",
  i: "inbox",
  t: "topics",
  q: "queue",
  h: "health",
  a: "account",
} as const satisfies Record<string, Section>;

export type Destination = (typeof destinations)[keyof typeof destinations];
export type Shortcut =
  | "palette"
  | "help"
  | "search"
  | "goto"
  | "epic"
  | "next"
  | "previous"
  | "escape"
  | { readonly page: Destination };

type Key = Pick<KeyboardEvent, "key"> &
  Partial<
    Pick<
      KeyboardEvent,
      | "target"
      | "defaultPrevented"
      | "isComposing"
      | "keyCode"
      | "metaKey"
      | "ctrlKey"
      | "altKey"
      | "shiftKey"
    >
  >;

const letters: Readonly<Record<string, Shortcut>> = {
  g: "goto",
  "?": "help",
  "/": "search",
  j: "next",
  k: "previous",
  e: "epic",
};

function ignored(event: Key, target: HTMLElement | null): boolean {
  return !!(
    event.defaultPrevented ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.altKey ||
    // Some keyboards need Shift for these two.
    (event.shiftKey && event.key !== "?" && event.key !== "/") ||
    target?.isContentEditable ||
    target?.closest?.('dialog, [role="dialog"]')
  );
}

function destination(key: string): Shortcut | undefined {
  return Object.hasOwn(destinations, key)
    ? { page: destinations[key as keyof typeof destinations] }
    : undefined;
}

/** `going` is set while "g" waits for the letter of a page. */
export function shortcut(event: Key, going = false): Shortcut | undefined {
  const target = event.target as HTMLElement | null;
  if (ignored(event, target)) return undefined;
  const key = event.key.toLowerCase();
  if (event.metaKey || event.ctrlKey)
    return key === "k" && !(event.metaKey && event.ctrlKey)
      ? "palette"
      : undefined;
  if (target?.closest?.('input, select, textarea, [role="textbox"]'))
    // Escape leaves the list's search. Elsewhere it belongs to the control.
    return key === "escape" && target.matches?.(".query-find input")
      ? "escape"
      : undefined;
  if (key === "escape") return "escape";
  if (going) return destination(key);
  return Object.hasOwn(letters, key) ? letters[key] : undefined;
}
