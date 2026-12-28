/**
 * The module map's profile switch: fills in the chosen profile's targets.
 * Every cell already carries its state for each profile (`data-states`), and
 * every note stands in its place, so a press moves nothing.
 */
function showProfile(map: HTMLElement, index: number): void {
  for (const b of map.querySelectorAll<HTMLElement>("[data-profile]"))
    b.setAttribute("aria-checked", String(Number(b.dataset.profile) === index));
  for (const cell of map.querySelectorAll<HTMLElement>("[data-states]"))
    cell.dataset.state = cell.dataset.states?.split(" ")[index] ?? "off";
  for (const note of map.querySelectorAll<HTMLElement>("[data-for-profile]"))
    note.classList.toggle("now", Number(note.dataset.forProfile) === index);
}

for (const map of document.querySelectorAll<HTMLElement>("[data-map]")) {
  const pills = map.querySelector<HTMLElement>("[data-map-switch]");
  if (!pills) continue;
  pills.hidden = false;
  pills.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLElement>(
      "[data-profile]",
    );
    const index = Number(button?.dataset.profile);
    if (button && !Number.isNaN(index)) showProfile(map, index);
  });
}
