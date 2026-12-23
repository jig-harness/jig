import { h } from "./dom.ts";

export interface WorkScopeMenu {
  readonly control: HTMLSelectElement;
  readonly home: HTMLElement;
}

/** Let the selected label wrap while keeping the native select as the control. */
function filterMenu(control: HTMLSelectElement, empty?: string) {
  const value = h("span", "work-filter-value");
  value.setAttribute("aria-hidden", "true");
  const root = h("div", "work-filter-menu", value);
  const sync = () => {
    const label = control.selectedOptions[0]?.label ?? "";
    const text = control.value === "" && empty ? empty : label;
    if (value.textContent !== text) value.textContent = text;
  };
  control.addEventListener("change", sync);
  return { root, sync };
}

/** The same controls move between the bar and panel in keyboard order. */
export function workFilterLayout(
  scope: WorkScopeMenu,
  bar: HTMLElement,
  repository: HTMLSelectElement,
  order: HTMLSelectElement,
  toggle: HTMLButtonElement,
  sortOptions: HTMLFieldSetElement,
  showFilters: () => void,
  placed: (orderInPanel: boolean) => void,
) {
  const mine = filterMenu(scope.control);
  const repos = filterMenu(repository, "All repos");
  const sort = filterMenu(order);
  mine.root.classList.add("work-filter-scope");
  repos.root.classList.add("work-filter-repository");
  repos.root.append(repository);
  sort.root.append(order);
  const phone = window.matchMedia("(max-width: 760px)");
  const sync = () => {
    mine.sync();
    repos.sync();
    sort.sync();
  };
  const place = () => {
    const focused = [scope.control, repository, order].find(
      (control) => control === document.activeElement,
    );
    if (phone.matches) {
      mine.root.append(scope.control);
      bar.append(toggle, mine.root, repos.root);
      sortOptions.firstElementChild?.after(sort.root);
      if (focused === order) showFilters();
    } else {
      scope.home.append(scope.control);
      bar.append(repos.root, sort.root, toggle);
      mine.root.remove();
    }
    sync();
    placed(phone.matches);
    focused?.focus();
  };
  phone.addEventListener("change", place);
  place();
  return { sync, dispose: () => phone.removeEventListener("change", place) };
}
