/**
 * The site's few interactions, each an enhancement of a page that reads
 * fully without it: Copy buttons, term definitions beside a term, and a link
 * into a folded section. Definitions load on first use. The header's own
 * script is header.ts.
 */
import { escapeHtml } from "../lib/escape-html.ts";

// ---------- Copy buttons ----------
document.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const button = target.closest<HTMLElement>("[data-copy]");
  if (!button) return;
  const text =
    button.dataset.copyText ??
    button.closest("figure")?.querySelector("pre")?.innerText ??
    "";
  void navigator.clipboard?.writeText(text).then(() => {
    const before = button.textContent;
    button.textContent = "Copied";
    setTimeout(() => {
      button.textContent = before;
    }, 1200);
  });
});

// ---------- term definitions ----------
interface TermDef {
  term: string;
  group: string;
  html: string;
}

let terms: Promise<Record<string, TermDef>> | undefined;
function loadTerms(): Promise<Record<string, TermDef>> {
  terms ??= fetch("/glossary.json")
    .then((r) => (r.ok ? r.json() : {}))
    .catch(() => ({}));
  return terms;
}

const tip = document.querySelector<HTMLElement>("[data-tip]");
let tipFor: Element | null = null;
let hideTimer: number | undefined;

function place(anchor: Element): void {
  if (!tip) return;
  const r = anchor.getBoundingClientRect();
  const width = Math.min(340, window.innerWidth - 16);
  const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
  const below = r.bottom + 8;
  tip.style.left = `${left}px`;
  tip.style.top =
    below + tip.offsetHeight > window.innerHeight
      ? `${Math.max(8, r.top - tip.offsetHeight - 8)}px`
      : `${below}px`;
}

// What opens a definition beside it: a glossary term (`data-term`), or an
// element that carries its own (`data-tip-head`, `-kind`, `-body`, `-more`).
const TIPPED = "[data-term], [data-tip-body]";

async function tipHtml(anchor: HTMLElement): Promise<string | undefined> {
  const d = anchor.dataset;
  if (d.tipBody !== undefined) {
    const href = anchor.getAttribute("href");
    const more =
      href && d.tipMore
        ? `<a class="tip-more" href="${escapeHtml(href)}">${escapeHtml(d.tipMore)}</a>`
        : "";
    return `<div class="tip-head"><strong>${escapeHtml(d.tipHead ?? "")}</strong><span>${escapeHtml(d.tipKind ?? "")}</span></div><div class="tip-def">${escapeHtml(d.tipBody)}</div>${more}`;
  }
  const slug = d.term;
  const def = slug ? (await loadTerms())[slug] : undefined;
  if (!def) return undefined;
  return `<div class="tip-head"><strong>${def.term}</strong><span>${def.group}</span></div><div class="tip-def">${def.html}</div><a class="tip-more" href="/glossary/#${slug}">Open in the glossary →</a>`;
}

async function showTip(anchor: HTMLElement): Promise<void> {
  if (!tip) return;
  window.clearTimeout(hideTimer);
  if (tipFor === anchor && !tip.hidden) return;
  // A new anchor takes the panel over empty, so a definition that fails to
  // load never leaves the previous anchor's content showing beside it.
  if (tipFor !== anchor) {
    tip.hidden = true;
    release();
  }
  tipFor = anchor;
  const html = await tipHtml(anchor);
  if (!html || tipFor !== anchor) return;
  tip.innerHTML = html;
  tip.hidden = false;
  anchor.setAttribute("aria-describedby", "term-tip");
  place(anchor);
}

// Unlinks the current anchor from the panel; a definition still loading
// for it is dropped when it arrives, since it no longer owns the panel.
function release(): void {
  tipFor?.removeAttribute("aria-describedby");
  tipFor = null;
}

function dismiss(): void {
  window.clearTimeout(hideTimer);
  if (tip) tip.hidden = true;
  release();
}

// Hover and focus each keep the panel open: it closes only once neither
// the anchor nor the panel is hovered or holds focus.
function engaged(el: Element | null): boolean {
  return !!el && (el.matches(":hover") || el.contains(document.activeElement));
}

function hideTip(): void {
  window.clearTimeout(hideTimer);
  hideTimer = window.setTimeout(() => {
    if (!engaged(tipFor) && !engaged(tip)) dismiss();
  }, 160);
}

for (const type of ["mouseover", "focusin"] as const)
  document.addEventListener(type, (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (tip?.contains(target)) {
      window.clearTimeout(hideTimer);
      return;
    }
    const term = target.closest<HTMLElement>(TIPPED);
    if (term) void showTip(term);
  });
for (const type of ["mouseout", "focusout"] as const)
  document.addEventListener(type, (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest(TIPPED) || tip?.contains(target)) hideTip();
  });
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && tipFor) dismiss();
});

// ---------- a link into a folded section opens it ----------
function openTarget(): void {
  const id = decodeURIComponent(location.hash.slice(1));
  const target = id ? document.getElementById(id) : null;
  if (!target) return;
  let el: HTMLElement | null = target;
  while (el) {
    if (el instanceof HTMLDetailsElement) el.open = true;
    el = el.parentElement;
  }
  target.scrollIntoView();
}
openTarget();
window.addEventListener("hashchange", openTarget);
