/**
 * The adoption guides' profile choice. A press shows that profile's plan in
 * the place of the last one; nothing around it moves and the address stays.
 * A guide opened from a plan's hand-over link (`?profile=`) opens on that
 * plan and says so.
 */
const figure = document.querySelector<HTMLElement>("[data-profiles]");
const options = [
  ...(figure?.querySelectorAll<HTMLButtonElement>("[data-profile-id]") ?? []),
];
const plans = [
  ...(figure?.querySelectorAll<HTMLElement>("[data-for-profile]") ?? []),
];
figure?.classList.add("live");
for (const option of options) option.disabled = false;

function choose(index: number): void {
  options.forEach((o, i) => {
    o.setAttribute("aria-checked", String(i === index));
    o.tabIndex = i === index ? 0 : -1;
  });
  for (const [i, plan] of plans.entries())
    plan.classList.toggle("now", i === index);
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
  option.addEventListener("click", () => choose(i));
  option.addEventListener("keydown", (event) => {
    const by = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[
      event.key
    ];
    if (!by) return;
    event.preventDefault();
    const next = (i + by + options.length) % options.length;
    options[next]?.focus({ preventScroll: true });
    choose(next);
  });
});
