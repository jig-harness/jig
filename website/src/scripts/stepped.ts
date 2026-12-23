/**
 * Walks each `[data-stepped]` figure (Stepped.astro) at the reader's word: a
 * button, or an arrow key while focus is inside. Without this script the page
 * keeps the whole figure and its ordered list.
 */
import { shownAt, stepAfter } from "../lib/stepped.ts";

for (const root of document.querySelectorAll<HTMLElement>("[data-stepped]"))
  start(root);

function start(root: HTMLElement) {
  const items = [...root.querySelectorAll<HTMLElement>("li[data-step]")];
  const direct = [...root.querySelectorAll<HTMLElement>("[data-go]")];
  const parts = [...root.querySelectorAll<SVGElement>("[data-from]")];
  const controls = root.querySelector<HTMLElement>("[data-controls]");
  const prev = root.querySelector<HTMLElement>("[data-prev]");
  const next = root.querySelector<HTMLElement>("[data-next]");
  const said = root.querySelector<HTMLElement>("[data-said]");
  if (!controls || !prev || !next || !said) return;
  const last = items.length;
  let step = 1;

  function show(to: number) {
    step = to;
    for (const part of parts) {
      const { shown, now } = shownAt(part.dataset, step);
      part.classList.toggle("shown", shown);
      part.classList.toggle("now", now);
    }
    mark(items, step);
    mark(direct, step);
    // aria-disabled keeps the focus where it is when a walk reaches an end.
    prev?.setAttribute("aria-disabled", String(step === 1));
    next?.setAttribute("aria-disabled", String(step === last));
  }

  /** A step the reader asked for: it may move, and it is read out. */
  function walk(to: number) {
    if (to === step) return;
    root.classList.toggle("forward", to > step);
    show(to);
    if (said)
      said.textContent = `Step ${to} of ${last}. ${wordsOf(items[to - 1])}`;
  }

  prev.addEventListener("click", () => walk(Math.max(1, step - 1)));
  next.addEventListener("click", () => walk(Math.min(last, step + 1)));
  for (const [i, button] of direct.entries())
    button.addEventListener("click", () => walk(i + 1));
  root.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return;
    const to = stepAfter(event.key, step, last);
    if (to === undefined) return;
    event.preventDefault();
    walk(to);
    // A direct button that had the focus hands it to the step now shown.
    if (direct.includes(document.activeElement as HTMLElement))
      direct[to - 1]?.focus();
  });

  root.classList.add("live");
  controls.hidden = false;
  show(1);
}

function mark(elements: readonly HTMLElement[], step: number) {
  for (const [i, element] of elements.entries())
    if (i + 1 === step) element.setAttribute("aria-current", "step");
    else element.removeAttribute("aria-current");
}

/** A step's title and sentence, as a screen reader hears them. */
function wordsOf(item: HTMLElement | undefined): string {
  return [...(item?.querySelectorAll("strong, p") ?? [])]
    .map((part) => part.textContent?.trim().replace(/\.$/, ""))
    .map((part) => `${part}.`)
    .join(" ");
}
