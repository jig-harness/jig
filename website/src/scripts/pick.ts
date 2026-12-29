/**
 * The controls of a figure that explains its parts. A press changes only the
 * figure it stands in: it lights the chosen part and shows that part's text.
 * It never scrolls, never changes the address, and never moves what is
 * around it, because the texts lie over each other in a `.stack` as tall as
 * the longest one (styles/motion.css).
 *
 *   <div data-picks>
 *     <button type="button" data-pick="build">…</button>
 *     <div class="stack">
 *       <div data-for="build" id="build">…</div>
 *     </div>
 *   </div>
 *
 * The first text shows at the start, or the one the address names. The left
 * and right arrow keys go from one control to the next. On each change the
 * figure sends `jig:pick`, with the chosen name in `detail`.
 */
export function choose(figure: HTMLElement, name: string): void {
  for (const control of figure.querySelectorAll<HTMLElement>("[data-pick]"))
    control.setAttribute("aria-pressed", String(control.dataset.pick === name));
  for (const text of figure.querySelectorAll<HTMLElement>("[data-for]"))
    text.classList.toggle("now", text.dataset.for === name);
  figure.dataset.picked = name;
  figure.dispatchEvent(new CustomEvent("jig:pick", { detail: name }));
}

function setUp(figure: HTMLElement): void {
  const texts = [...figure.querySelectorAll<HTMLElement>("[data-for]")];
  const controls = [
    ...figure.querySelectorAll<HTMLButtonElement>("[data-pick]"),
  ];
  figure.classList.add("live");
  for (const control of controls) control.disabled = false;
  const stack = texts[0]?.parentElement;
  const named = texts.find((t) => t.id && t.id === location.hash.slice(1));
  const start = (named ?? texts[0])?.dataset.for;
  if (start) choose(figure, start);
  // Said from the first press on, so the page does not speak as it opens.
  const press = (control: HTMLButtonElement) => {
    stack?.setAttribute("aria-live", "polite");
    choose(figure, control.dataset.pick ?? "");
  };
  for (const control of controls)
    control.addEventListener("click", () => press(control));
  figure.addEventListener("keydown", (event) => {
    const by = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!by || event.altKey || event.ctrlKey || event.metaKey) return;
    const shown = controls.filter((c) =>
      c.checkVisibility({ visibilityProperty: true }),
    );
    const at = shown.findIndex((c) => c.contains(event.target as Node));
    const next = shown[at + by];
    if (at < 0 || !next) return;
    event.preventDefault();
    next.focus({ preventScroll: true });
    press(next);
  });
}

for (const figure of document.querySelectorAll<HTMLElement>("[data-picks]"))
  setUp(figure);
