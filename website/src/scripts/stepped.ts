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

  function show(to: number, byReader = true) {
    if (byReader && to === step) return;
    root.classList.toggle("forward", byReader && to > step);
    step = to;
    for (const part of parts) {
      const { shown, now } = shownAt(part.dataset, step);
      part.classList.toggle("shown", shown);
      part.classList.toggle("now", now);
    }
    for (const [i, item] of items.entries()) mark(item, i + 1 === step);
    for (const [i, button] of direct.entries()) mark(button, i + 1 === step);
    // aria-disabled keeps the focus where it is when a walk reaches an end.
    prev?.setAttribute("aria-disabled", String(step === 1));
    next?.setAttribute("aria-disabled", String(step === last));
    if (!byReader || !said) return;
    const item = items[step - 1];
    const title = item?.querySelector("strong")?.textContent ?? "";
    const text = item?.querySelector("p")?.textContent ?? "";
    said.textContent = `Step ${step} of ${last}. ${title}. ${text}`;
  }

  prev.addEventListener("click", () => show(Math.max(1, step - 1)));
  next.addEventListener("click", () => show(Math.min(last, step + 1)));
  for (const [i, button] of direct.entries())
    button.addEventListener("click", () => show(i + 1));
  root.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return;
    const to = stepAfter(event.key, step, last);
    if (to === undefined) return;
    event.preventDefault();
    show(to);
    // A direct button that had the focus hands it to the step now shown.
    if (direct.includes(document.activeElement as HTMLElement))
      direct[to - 1]?.focus();
  });

  root.classList.add("live");
  controls.hidden = false;
  show(1, false);
}

function mark(element: HTMLElement, current: boolean) {
  if (current) element.setAttribute("aria-current", "step");
  else element.removeAttribute("aria-current");
}
