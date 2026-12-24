/**
 * The reading layout's two lists (layouts/Reading.astro): the documentation's
 * tree and the page's own sections. Beside the text they always show, and on
 * a narrow window each opens over the text from its button, so neither moves
 * the page.
 */
const lists = [...document.querySelectorAll<HTMLDetailsElement>("[data-list]")];

const isOver = (list: HTMLDetailsElement): boolean => {
  const body = list.querySelector("[data-list-body]");
  return !!body && getComputedStyle(body).position === "absolute";
};

for (const list of lists) {
  // A browser without ::details-content keeps a closed list hidden.
  if (!CSS.supports("selector(::details-content)")) list.open = !isOver(list);
  list.addEventListener("toggle", () => {
    if (!list.open || !isOver(list)) return;
    for (const other of lists) if (other !== list) other.open = false;
  });
  list.addEventListener("click", (event) => {
    if (
      event.target instanceof Element &&
      event.target.closest("a") &&
      isOver(list)
    )
      list.open = false;
  });
}
document.addEventListener("click", (event) => {
  for (const list of lists)
    if (list.open && isOver(list) && !list.contains(event.target as Node))
      list.open = false;
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  for (const list of lists)
    if (list.open && isOver(list)) {
      list.open = false;
      list.querySelector("summary")?.focus();
    }
});

// The tree opens with the page's own entry in the part of it that shows.
for (const body of document.querySelectorAll<HTMLElement>("[data-list-body]")) {
  const here = [...body.querySelectorAll<HTMLElement>("[aria-current]")].at(-1);
  if (here && here.offsetTop + here.offsetHeight > body.clientHeight)
    body.scrollTop = here.offsetTop - body.clientHeight / 2;
}

/**
 * The section being read is marked: the last whose top has risen into the
 * upper third of the window, or to where an anchor lands it.
 */
function followSections(nav: HTMLElement): void {
  const links = [...nav.querySelectorAll<HTMLAnchorElement>("a[href^='#']")];
  const parts = links.flatMap((link) => {
    const section = document.getElementById(
      decodeURIComponent(link.hash.slice(1)),
    );
    return section ? [{ link, section }] : [];
  });
  let marked: HTMLAnchorElement | undefined;
  let queued = false;
  const mark = () => {
    queued = false;
    const line = Math.max(window.innerHeight / 3, 60);
    const next = parts.findLast(
      ({ section }) => section.getBoundingClientRect().top <= line,
    )?.link;
    if (next === marked) return;
    marked?.removeAttribute("aria-current");
    next?.setAttribute("aria-current", "location");
    marked = next;
  };
  const queue = () => {
    if (!queued) requestAnimationFrame(mark);
    queued = true;
  };
  addEventListener("scroll", queue, { passive: true });
  addEventListener("resize", queue);
  mark();
}
for (const nav of document.querySelectorAll<HTMLElement>("[data-sections]"))
  followSections(nav);
