export const destinations = {
  w: "Work",
  m: "Merge",
  i: "Inbox",
  q: "Queue",
  h: "Health",
  a: "Account",
} as const;

type Key = Pick<KeyboardEvent, "key"> &
  Partial<
    Pick<
      KeyboardEvent,
      | "target"
      | "defaultPrevented"
      | "isComposing"
      | "metaKey"
      | "ctrlKey"
      | "altKey"
      | "shiftKey"
    >
  >;
type Page = Lowercase<(typeof destinations)[keyof typeof destinations]>;

function ignored(e: Key, target: HTMLElement | null) {
  return (
    e.defaultPrevented ||
    e.isComposing ||
    e.altKey ||
    (e.shiftKey && e.key !== "?") ||
    target?.isContentEditable ||
    target?.closest?.('dialog, [role="dialog"]')
  );
}

function modified(e: Key, key: string) {
  if (e.metaKey || e.ctrlKey)
    return key === "k" && !(e.metaKey && e.ctrlKey) ? "palette" : null;
  return key === "escape" ? "escape" : null;
}

function destination(key: string) {
  if (!Object.hasOwn(destinations, key)) return null;
  const label = destinations[key as keyof typeof destinations];
  return `#${label.toLowerCase() as Page}` as const;
}

export function shortcut(e: Key, pendingG = false) {
  const target = e.target as HTMLElement | null;
  if (ignored(e, target)) return null;
  const key = e.key.toLowerCase();
  if (e.metaKey || e.ctrlKey || key === "escape") return modified(e, key);
  if (target?.closest?.('input, select, textarea, [role="textbox"]')) {
    return target.matches?.('main input[aria-label^="Search"]')
      ? modified(e, key)
      : null;
  }
  return pendingG ? destination(key) : singleKey(key, target);
}

function singleKey(key: string, target: HTMLElement | null) {
  switch (key) {
    case "g":
      return "goto";
    case "?":
      return "help";
    case "/":
      return "search";
    case "j":
      return "next";
    case "k":
      return "previous";
    case "enter":
      return target?.closest?.(
        'a[href], button, summary, [role="button"], [role="link"]',
      )
        ? null
        : "open";
    default:
      return null;
  }
}
