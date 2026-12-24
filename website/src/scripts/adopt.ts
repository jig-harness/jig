/**
 * The adoption guides' profile choice. A press shows that profile's plan in
 * the place of the last one and nothing around it moves. The address keeps
 * the choice (`?profile=`), without a history step, so the hand-over link
 * opens on the same plan; a guide opened from such a link says so.
 */
const figure = document.querySelector<HTMLElement>("[data-profiles]");
const options = [
  ...(figure?.querySelectorAll<HTMLButtonElement>("[data-profile-id]") ?? []),
];
const plans = [
  ...(figure?.querySelectorAll<HTMLElement>("[data-for-profile]") ?? []),
];
figure?.classList.add("live");

function choose(index: number): void {
  options.forEach((o, i) => {
    o.setAttribute("aria-checked", String(i === index));
    o.tabIndex = i === index ? 0 : -1;
  });
  for (const [i, plan] of plans.entries())
    plan.classList.toggle("now", i === index);
}

function press(index: number): void {
  choose(index);
  const url = new URL(location.href);
  url.searchParams.set("profile", options[index]?.dataset.profileId ?? "");
  history.replaceState(null, "", url);
}

const asked = new URLSearchParams(location.search).get("profile");
const start = options.findIndex((o) => o.dataset.profileId === asked);
choose(Math.max(start, 0));
const banner = document.querySelector<HTMLElement>("[data-handed-over]");
if (banner && start >= 0) {
  const slot = banner.querySelector("[data-profile-name]");
  if (slot)
    slot.textContent =
      options[start]?.querySelector("[data-name]")?.textContent ?? "";
  banner.hidden = false;
}

options.forEach((option, i) => {
  option.addEventListener("click", () => press(i));
  option.addEventListener("keydown", (event) => {
    const by = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[
      event.key
    ];
    if (!by) return;
    event.preventDefault();
    const next = (i + by + options.length) % options.length;
    options[next]?.focus({ preventScroll: true });
    press(next);
  });
});
