// Scope: the one popover of Last 24 hours. Each figure says what it is when a
// pointer rests on it, when it takes keyboard focus, or when it is tapped; the
// popover closes on leaving, on Escape and on a tap elsewhere. A thin figure
// keeps a target of at least `AIM_PX` (`TOUCH_AIM_PX` for a finger): within
// that square around its centre it wins over any larger neighbour. The whole
// panel listens, so a figure at the chart's edge keeps its square there too.
// A part of a bar whose items Work can list links to them from its popover: the
// link follows the chart for the keyboard, stands on the side of the figure,
// and stays while a pointer crosses the gap to it. The rest of the popover
// lets presses through to the figures under it.
import { SHOW_ITEMS } from "./day-words.ts";
import { h } from "./dom.ts";

export const AIM_PX = 24;
export const TOUCH_AIM_PX = 44;
/** The popover's distance from the figure and from the edge of the window. */
const GAP_PX = 6;
const EDGE_PX = 8;
/** How far from its link a pointer on the way to it keeps the popover: the gap
 * and the popover's padding. */
const REACH_PX = 16;

const FIGURE = "[data-tip]";

/** The figure a point aims at, if any. A figure narrower than the target wins
 * within its square over any wider neighbour; two narrow ones share the space
 * between them at the middle, as the nearer centre wins. */
export function aimed(
  figures: readonly HTMLElement[],
  x: number,
  y: number,
  aim: number,
): HTMLElement | undefined {
  let best:
    | { figure: HTMLElement; narrow: boolean; distance: number }
    | undefined;
  for (const figure of figures) {
    const box = figure.getBoundingClientRect();
    if (!box.width && !box.height) continue;
    const cx = box.left + box.width / 2;
    const cy = box.top + box.height / 2;
    const left = Math.min(box.left, cx - aim / 2);
    const right = Math.max(box.right, cx + aim / 2);
    const top = Math.min(box.top, cy - aim / 2);
    const bottom = Math.max(box.bottom, cy + aim / 2);
    if (x < left || x > right || y < top || y > bottom) continue;
    const narrow = box.width < aim;
    const distance = Math.hypot(x - cx, y - cy);
    if (
      !best ||
      (narrow && !best.narrow) ||
      (narrow === best.narrow && distance < best.distance)
    )
      best = { figure, narrow, distance };
  }
  return best?.figure;
}

const CONTROL = "a, button, summary, input, select, textarea";

export class DayTips {
  // The figure itself carries the same words for a screen reader.
  readonly #text = h("span", "");
  readonly #link = h("a", "act-pop-link", SHOW_ITEMS);
  readonly popover = h("div", "act-pop", this.#text, this.#link);
  readonly #area: HTMLElement;
  readonly #chart: HTMLElement;
  /** The figure that takes the chart's one Tab stop. */
  #current: string | undefined;
  #open: string | undefined;
  /** Whether a tap, a click or focus opened it: then a pointer that moves off
   * the figures within the panel keeps it, though leaving the panel does not. */
  #pinned = false;
  #touch = false;
  /** Presses so far, and the one during which the popover opened: a press
   * that focuses a figure opens it, and its own click must not close it. */
  #presses = 0;
  #openedIn = -1;
  /** Focus goes back to the figure as the popover closes, and leaves it shut. */
  #returning = false;

  constructor(area: HTMLElement, chart: HTMLElement) {
    this.#area = area;
    this.#chart = chart;
    this.#text.setAttribute("aria-hidden", "true");
    this.popover.hidden = true;
    // Right after the chart, so that Tab from a figure reaches the link.
    if (chart.parentElement === area) chart.after(this.popover);
    else area.append(this.popover);
    area.addEventListener("pointerdown", (event) => {
      this.#touch = event.pointerType === "touch";
      this.#presses += 1;
    });
    area.addEventListener("pointermove", (event) => {
      if (event.pointerType === "touch" || this.#reaching(event)) return;
      const figure = this.#point(event, AIM_PX);
      if (figure)
        this.#show(figure, this.#pinned && figure.dataset.tip === this.#open);
      else if (!this.#pinned) this.close();
    });
    area.addEventListener("pointerleave", (event) => {
      if (event.pointerType !== "touch") this.close();
    });
    area.addEventListener("click", (event) => this.#click(event));
    chart.addEventListener("focusin", (event) => {
      const figure = (event.target as Element).closest<HTMLElement>(FIGURE);
      if (!figure) return;
      this.#rove(figure);
      if (!this.#returning) this.#show(figure, true);
    });
    chart.addEventListener("focusout", (event) => {
      const next = event.relatedTarget;
      if (!(next instanceof Node && area.contains(next))) this.close();
    });
    this.popover.addEventListener("focusout", (event) => {
      const next = event.relatedTarget;
      const within = (part: Node) =>
        next instanceof Node && part.contains(next);
      if (!within(chart) && !within(this.popover)) this.close();
    });
    chart.addEventListener("keydown", (event) => this.#key(event));
  }

  /** Gives the chart its one Tab stop, on figures not yet on the page. */
  rove(figures: readonly HTMLElement[]): void {
    const current =
      figures.find(({ dataset }) => dataset.tip === this.#current) ??
      figures[0];
    for (const figure of figures) figure.tabIndex = figure === current ? 0 : -1;
  }

  /** Keeps an open popover on its figure after the chart is painted again. */
  refresh(): void {
    if (this.#open === undefined) return;
    const figure = this.#figure(this.#open);
    if (figure) this.#show(figure, this.#pinned);
    else this.close();
  }

  close(): void {
    if (this.#open === undefined) return;
    this.#open = undefined;
    this.#pinned = false;
    this.popover.hidden = true;
    document.removeEventListener("pointerdown", this.#elsewhere, true);
    document.removeEventListener("keydown", this.#escape, true);
  }

  #figures(): HTMLElement[] {
    return [...this.#chart.querySelectorAll<HTMLElement>(FIGURE)];
  }

  #figure(key: string): HTMLElement | undefined {
    return this.#figures().find(({ dataset }) => dataset.tip === key);
  }

  #point(event: MouseEvent, aim: number): HTMLElement | undefined {
    const target = (event.target as Element).closest<HTMLElement>(FIGURE);
    if (!target)
      return aimed(this.#figures(), event.clientX, event.clientY, aim);
    // A neighbouring figure must not take a press from text or another bar.
    const track = target.closest(".act-seg[data-tip]")?.parentElement;
    if (!track) return target;
    const parts = [...track.querySelectorAll<HTMLElement>(FIGURE)];
    return aimed(parts, event.clientX, event.clientY, aim) ?? target;
  }

  #click(event: MouseEvent): void {
    const target = event.target as Element;
    // Another control of the panel answers its own click.
    const control = target.closest(CONTROL);
    // The popover's words take no click; its link answers its own.
    if (!control && this.popover.contains(target)) return;
    if (control && !control.matches(FIGURE)) {
      this.close();
      return;
    }
    // A key that presses a figure clicks it where it stands.
    const pressed = event.detail === 0;
    const figure = pressed
      ? target.closest<HTMLElement>(FIGURE)
      : this.#point(event, this.#touch ? TOUCH_AIM_PX : AIM_PX);
    if (!figure) {
      this.close();
      return;
    }
    const again =
      this.#pinned &&
      this.#open === figure.dataset.tip &&
      this.#openedIn < this.#presses;
    if (!pressed && again) {
      this.close();
      return;
    }
    figure.focus({ preventScroll: true });
    this.#rove(figure);
    this.#show(figure, true);
  }

  #key(event: KeyboardEvent): void {
    const figures = this.#figures();
    const at = figures.indexOf(event.target as HTMLElement);
    if (at < 0) return;
    const next =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? at + 1
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? at - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? figures.length - 1
              : undefined;
    if (next === undefined) return;
    event.preventDefault();
    figures[Math.max(0, Math.min(figures.length - 1, next))]?.focus();
  }

  #rove(figure: HTMLElement): void {
    this.#current = figure.dataset.tip;
    for (const other of this.#figures())
      other.tabIndex = other === figure ? 0 : -1;
  }

  /** A pointer on the popover's link, or on its way there from the figure. */
  #reaching(event: PointerEvent): boolean {
    if (this.#link.hidden || this.popover.hidden) return false;
    const box = this.#link.getBoundingClientRect();
    const reach = REACH_PX;
    return (
      event.clientX >= box.left - reach &&
      event.clientX <= box.right + reach &&
      event.clientY >= box.top - reach &&
      event.clientY <= box.bottom + reach
    );
  }

  #show(figure: HTMLElement, pinned: boolean): void {
    const says = figure.getAttribute("aria-label") ?? "";
    if (this.#text.textContent !== says) this.#text.textContent = says;
    const items = figure.dataset.items;
    this.#link.hidden = !items;
    if (items && this.#link.getAttribute("href") !== items)
      this.#link.setAttribute("href", items);
    if (this.#open === undefined) {
      document.addEventListener("pointerdown", this.#elsewhere, true);
      document.addEventListener("keydown", this.#escape, true);
    }
    // Opened, or pinned, during this press: its click keeps it open.
    if (this.#open !== figure.dataset.tip || (pinned && !this.#pinned))
      this.#openedIn = this.#presses;
    this.#open = figure.dataset.tip;
    this.#pinned = pinned;
    this.popover.hidden = false;
    this.#place(figure);
  }

  /** Below the figure, or above it where the window ends; never past a side. */
  #place(figure: HTMLElement): void {
    const pop = this.popover;
    pop.style.left = "0px";
    pop.style.top = "0px";
    const box = figure.getBoundingClientRect();
    const area = this.#area.getBoundingClientRect();
    const width = pop.offsetWidth;
    const height = pop.offsetHeight;
    const page = document.documentElement.clientWidth || window.innerWidth;
    const tall = window.innerHeight;
    const left = Math.max(
      EDGE_PX,
      Math.min(box.left + box.width / 2 - width / 2, page - width - EDGE_PX),
    );
    const below = box.bottom + GAP_PX;
    const above = box.top - GAP_PX - height;
    const top =
      below + height > tall - EDGE_PX && above >= EDGE_PX ? above : below;
    // The link stands next to the figure, whichever side the popover takes.
    pop.classList.toggle("act-pop-above", top === above && top !== below);
    pop.style.left = `${Math.round(left - area.left)}px`;
    pop.style.top = `${Math.round(top - area.top)}px`;
  }

  readonly #elsewhere = (event: PointerEvent) => {
    if (!(event.target instanceof Node && this.#area.contains(event.target)))
      this.close();
  };

  readonly #escape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || this.#open === undefined) return;
    // Escape closes the popover alone, not what holds it.
    event.stopPropagation();
    const figure = this.popover.contains(document.activeElement)
      ? this.#figure(this.#open)
      : undefined;
    this.close();
    this.#returning = true;
    figure?.focus({ preventScroll: true });
    this.#returning = false;
  };
}
