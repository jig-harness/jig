import { button, h } from "./dom.ts";
import { icon } from "./icons.ts";

export function workSearch(input: HTMLInputElement) {
  input.setAttribute("aria-label", "Find work");
  input.placeholder = "Find work";
  const value = h("span", "work-search-value");
  value.setAttribute("aria-hidden", "true");
  const clear = button("", "work-search-clear");
  clear.append(icon("close", 16));
  clear.setAttribute("aria-label", "Clear search");
  const field = h(
    "div",
    "work-search-field",
    icon("search", 16),
    input,
    value,
    clear,
  );
  const root = h("div", "query-find work-search", field);

  const sync = () => {
    value.textContent = input.value;
    root.toggleAttribute("data-active", input.value.length > 0);
    clear.hidden = input.value.length === 0;
  };
  input.addEventListener("input", () => {
    root.removeAttribute("data-closed");
    sync();
  });
  input.addEventListener("pointerdown", () =>
    root.removeAttribute("data-closed"),
  );
  root.addEventListener("focusout", (event) => {
    if (!root.contains(event.relatedTarget as Node | null))
      root.removeAttribute("data-closed");
  });
  root.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    root.setAttribute("data-closed", "");
  });
  // Keep the clear button under the pointer until the click has landed.
  clear.addEventListener("pointerdown", (event) => event.preventDefault());
  clear.addEventListener("click", () => {
    input.focus();
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  sync();
  return { root, sync };
}
