import { isSameRow } from "./row-key.ts";

type Child = Node | string | number | false | undefined | null;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  for (const child of children) {
    if (child != null && child !== false)
      node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

/** Leaves a text that did not change alone, so nothing announces it again. */
export function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

export function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attributes: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes))
    node.setAttribute(name, String(value));
  return node;
}

export function button(text: string, style = "button"): HTMLButtonElement {
  const node = h("button", style, text);
  node.type = "button";
  return node;
}

export function link(
  text: string,
  href: string,
  className = "",
): HTMLAnchorElement {
  const node = h("a", className, text);
  node.href = href;
  return node;
}

export function sourceLink(
  text: string,
  href: string | undefined,
): HTMLElement {
  if (href && URL.canParse(href)) {
    const url = new URL(href);
    if (url.protocol === "https:" || url.protocol === "http:") {
      const node = link(text, url.href, "source-link");
      node.rel = "noopener noreferrer";
      node.target = "_blank";
      return node;
    }
  }
  return h("span", "source-id", text);
}

/** Names a menu that has no visible label. Where a page may style its menus,
 * the open one shows the name. */
export function nameMenu(menu: HTMLSelectElement, name: string): void {
  menu.setAttribute("aria-label", name);
  const heading = h("div", "pick-heading", name);
  heading.setAttribute("aria-hidden", "true");
  menu.prepend(heading);
}

/** New choices for a menu, which keeps its name above them. */
export function setChoices(
  menu: HTMLSelectElement,
  choices: readonly HTMLOptionElement[],
): void {
  menu.replaceChildren(
    ...menu.querySelectorAll(":scope > .pick-heading"),
    ...choices,
  );
}

export function choice(value: string, label = value): HTMLOptionElement {
  const node = h("option", "", label);
  node.value = value;
  return node;
}

export function words(value: string): string {
  const label = value.replaceAll("-", " ").replace(/^ci\b/, "CI");
  return label.charAt(0).toUpperCase() + label.slice(1);
}

const displayTime = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

export function timestamp(ms: number): HTMLSpanElement {
  return h(
    "span",
    "",
    Number.isFinite(ms) && Math.abs(ms) <= 8.64e15
      ? displayTime.format(ms)
      : "Timestamp unavailable",
  );
}

/** Safari has no `closedby`, so a click beside the window is looked for. */
export function closesOutside(dialog: HTMLDialogElement): void {
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    if (
      event.clientX < left ||
      event.clientX > right ||
      event.clientY < top ||
      event.clientY > bottom
    )
      dialog.close();
  });
}

export function notice(text: string): HTMLElement {
  return h("p", "notice", text);
}

export function focusTarget(
  key: string | undefined,
  root: ParentNode = document,
): HTMLElement | undefined {
  if (!key) return undefined;
  const nodes = [...root.querySelectorAll<HTMLElement>("[data-focus]")];
  return (
    nodes.find(({ dataset }) => dataset.focus === key) ??
    nodes.find(({ dataset }) => isSameRow(dataset.focus ?? "", key))
  );
}

export function replaceWithFocus(node: HTMLElement, ...children: Node[]): void {
  const active = document.activeElement;
  const key =
    active instanceof HTMLElement && node.contains(active)
      ? active.dataset.focus
      : undefined;
  node.replaceChildren(...children);
  if (key) {
    const replacement = focusTarget(key, node);
    // A disabled control takes no focus, which would drop it to the page.
    const open = replacement?.matches(":disabled") ? undefined : replacement;
    (open ?? node).focus({ preventScroll: true });
  }
}

export function paint(node: HTMLElement, children: HTMLElement[]): void {
  const next = children.map((child) => child.outerHTML).join("");
  if (node.innerHTML !== next) replaceWithFocus(node, ...children);
}
