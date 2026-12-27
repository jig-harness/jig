/**
 * A map that moves by itself while nobody touches it (`data-hold` on a figure
 * whose controls scripts/pick.ts handles). When the reader presses one of its
 * marks, the page's motion pauses, so nothing passes under what they read;
 * Play lets it go on. With `data-hover`, resting the pointer on a mark, or
 * reaching it with the keyboard, shows its text as well.
 * `data-start` names the text the figure opens with.
 */
import { motion, setMotion } from "./motion.ts";
import { choose } from "./pick.ts";

/** Long enough to rest on a mark, longer than passing over it takes. */
const REST = 130;

function markAt(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element
    ? target.closest<HTMLElement>("[data-pick]")
    : null;
}

function hovers(figure: HTMLElement): void {
  let timer = 0;
  const show = (mark: HTMLElement) => {
    const { pick } = mark.dataset;
    if (pick && pick !== figure.dataset.picked) choose(figure, pick);
  };
  figure.addEventListener("pointerover", (event) => {
    window.clearTimeout(timer);
    const mark = markAt(event.target);
    if (mark && event.pointerType === "mouse")
      timer = window.setTimeout(() => show(mark), REST);
  });
  figure.addEventListener("pointerleave", () => window.clearTimeout(timer));
  figure.addEventListener("focusin", (event) => {
    const mark = markAt(event.target);
    if (mark?.matches(":focus-visible")) show(mark);
  });
}

for (const figure of document.querySelectorAll<HTMLElement>("[data-hold]")) {
  const { start } = figure.dataset;
  const named = figure.querySelector(
    `[data-for][id="${CSS.escape(location.hash.slice(1))}"]`,
  );
  if (start && !named) choose(figure, start);
  if ("hover" in figure.dataset) hovers(figure);
  const hold = () => {
    if (motion() === "on") setMotion("paused");
  };
  figure.addEventListener("click", (event) => {
    if (markAt(event.target)) hold();
  });
  figure.addEventListener("keydown", (event) => {
    if (markAt(event.target) && /^Arrow(Left|Right)$/.test(event.key)) hold();
  });
}
