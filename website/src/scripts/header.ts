/**
 * The header's interactions: the theme switch, the section bar's scroll, the
 * menus, and search. The search index loads the first time search opens.
 */
import { escapeHtml } from "../lib/escape-html.ts";
import { type SearchEntry, search } from "../lib/search.ts";

// ---------- theme: the system's until the reader picks light or dark ----------
type Theme = "light" | "dark";
const systemDark = window.matchMedia("(prefers-color-scheme: dark)");

/** The reader's pick, which the page's head script restores from storage
 *  before it paints; without one the system decides. */
const restored = document.documentElement.dataset.theme;
let chosenTheme: Theme | undefined =
  restored === "light" || restored === "dark" ? restored : undefined;

function themeInEffect(): Theme {
  return chosenTheme ?? (systemDark.matches ? "dark" : "light");
}

/** The switch's icon follows the theme in CSS; its name is set here. */
function labelThemeSwitch(): void {
  const theme = themeInEffect();
  const other = theme === "light" ? "dark" : "light";
  for (const button of document.querySelectorAll<HTMLButtonElement>(
    "[data-theme-switch]",
  )) {
    button.setAttribute(
      "aria-label",
      `Theme: ${theme}${chosenTheme ? "" : " (your system's)"}. Switch to ${other}`,
    );
  }
}

function chooseTheme(theme: Theme): void {
  chosenTheme = theme;
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem("jig-theme", theme);
  } catch {
    // Storage refused (private mode): the choice holds for this page only.
  }
  labelThemeSwitch();
}

labelThemeSwitch();
systemDark.addEventListener("change", labelThemeSwitch);
document.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.closest("[data-theme-switch]"))
    chooseTheme(themeInEffect() === "light" ? "dark" : "light");
});

// ---------- the section bar shows its current page ----------
// On a narrow screen the bar scrolls sideways; it starts at the page the
// reader is on.
{
  const row = document.querySelector<HTMLElement>(".section-row");
  const here = row?.querySelector<HTMLElement>("a[aria-current='page']");
  if (row && here && here.offsetLeft + here.offsetWidth > row.clientWidth)
    row.scrollLeft = here.offsetLeft - (row.clientWidth - here.offsetWidth) / 2;
}

// ---------- a header sub-menu closes on Escape ----------
// Escape closes the open menu and puts focus on its entry. Hover and focus
// each open the menu, so it stays closed until both the pointer and focus
// have left the entry, and opens again the next time either comes back.
for (const item of document.querySelectorAll<HTMLElement>(".nav-item")) {
  const reopen = () => item.classList.remove("dismissed");
  item.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || item.classList.contains("dismissed")) return;
    item.classList.add("dismissed");
    item.querySelector<HTMLElement>(".has-sub")?.focus();
  });
  item.addEventListener("mouseleave", () => {
    if (!item.contains(document.activeElement)) reopen();
  });
  item.addEventListener("focusout", (event) => {
    if (
      !item.contains(event.relatedTarget as Node | null) &&
      !item.matches(":hover")
    )
      reopen();
  });
}

// ---------- the phone menu closes on Escape and on a press outside it ----------
for (const menu of document.querySelectorAll<HTMLDetailsElement>(
  "[data-menu]",
)) {
  menu.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !menu.open) return;
    menu.open = false;
    menu.querySelector("summary")?.focus();
  });
  for (const type of ["click", "focusin"] as const)
    document.addEventListener(type, (event) => {
      if (event.target instanceof Node && !menu.contains(event.target))
        menu.open = false;
    });
}

// ---------- search ----------
let index: Promise<SearchEntry[] | undefined> | undefined;
/** The index, or undefined when it did not arrive; the next try asks again. */
function loadIndex(): Promise<SearchEntry[] | undefined> {
  index ??= fetch("/search.json")
    .then((r) => (r.ok ? r.json() : undefined))
    .catch(() => undefined)
    .then((entries: SearchEntry[] | undefined) => {
      if (!entries) index = undefined;
      return entries;
    });
  return index;
}

function setUpSearch(dialog: HTMLDialogElement): void {
  const input = dialog.querySelector<HTMLInputElement>("[data-search-input]");
  const list = dialog.querySelector<HTMLElement>("[data-search-results]");
  const status = dialog.querySelector<HTMLElement>("[data-search-status]");
  if (!input || !list || !status) return;
  let results: SearchEntry[] = [];
  let selected = 0;

  /** Marks the selected result, for the eye and for a screen reader. */
  const select = (at: number) => {
    selected = at;
    const options = [...list.querySelectorAll<HTMLElement>("[role=option]")];
    for (const [i, option] of options.entries())
      option.setAttribute("aria-selected", String(i === selected));
    const chosen = options[selected];
    if (chosen) {
      input.setAttribute("aria-activedescendant", chosen.id);
      chosen.scrollIntoView({ block: "nearest" });
    } else input.removeAttribute("aria-activedescendant");
  };
  const render = () => {
    list.innerHTML = results
      .map(
        (r, i) =>
          `<a role="option" id="search-${i}" tabindex="-1" aria-selected="false" href="${escapeHtml(r.href)}" class="result"><span class="result-kind">${escapeHtml(r.kind)}</span><span class="result-text"><span class="result-label">${escapeHtml(r.label)}</span><span class="result-sub">${escapeHtml(r.sub)}</span></span></a>`,
      )
      .join("");
    input.setAttribute("aria-expanded", String(results.length > 0));
    select(0);
  };
  const update = async () => {
    const query = input.value;
    const entries = await loadIndex();
    // A slower answer never replaces the one for what the reader typed since.
    if (query !== input.value) return;
    results = search(entries ?? [], query);
    render();
    status.textContent = !entries
      ? "Search did not load. Docs, in the menu, lists every page."
      : !query.trim()
        ? "Type a word, a module id (M7) or a skill (drive-pr)."
        : results.length
          ? "↑ ↓ move · Enter open · Esc close"
          : `Nothing matches “${query.trim()}”. Try a broader word, such as review.`;
  };
  const open = () => {
    if (document.querySelector("dialog[open]")) return;
    dialog.showModal();
    input.select();
    void update();
  };

  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest("[data-search-open]")) open();
    // A press on the dialog itself is a press on its backdrop.
    else if (
      event.target === dialog ||
      event.target.closest("[data-search-close], .result")
    )
      dialog.close();
  });
  input.addEventListener("input", () => void update());
  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!results.length) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      select((selected + step + results.length) % results.length);
    } else if (event.key === "Enter") {
      list.querySelectorAll<HTMLElement>("[role=option]")[selected]?.click();
    }
  });
  document.addEventListener("keydown", (event) => {
    const target = event.target;
    const typing =
      target instanceof HTMLElement &&
      (target.isContentEditable ||
        /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
    const slash =
      event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey;
    const commandK = event.key === "k" && (event.metaKey || event.ctrlKey);
    if (!(commandK || (slash && !typing))) return;
    event.preventDefault();
    open();
  });
}

for (const dialog of document.querySelectorAll<HTMLDialogElement>(
  "[data-search]",
))
  setUpSearch(dialog);
