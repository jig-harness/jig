import type { WorkListFilter, WorkListReply } from "@jig/protocol/contract";
import { button, h, notice } from "./dom.ts";
import { relayHref } from "./routes.ts";

export type WorkGroup = NonNullable<WorkListFilter["group"]>;
type Counts = NonNullable<WorkListReply["payload"]["groupCounts"]>;

const workGroups = [
  ["active", "Being worked on"],
  ["pulls", "Pull requests"],
  ["queue", "Queue"],
] as const satisfies readonly (readonly [WorkGroup, string])[];

export const emptyGroup: Record<WorkGroup, string> = {
  active: "No work in progress.",
  pulls: "No open pull requests.",
  queue: "Nothing in the queue.",
  outside: "No work in progress outside Jig.",
};

const storageKey = "jig-work-group";
const scopeKey = "jig-work-scope";

export type WorkScope = NonNullable<WorkListFilter["workScope"]>;

export function savedWorkScope(): WorkScope {
  try {
    if (window.localStorage.getItem(scopeKey) === "everyone") return "everyone";
  } catch {
    // The preference can still be changed for the open page.
  }
  return "mine";
}

export function rememberWorkScope(scope: WorkScope): void {
  try {
    window.localStorage.setItem(scopeKey, scope);
  } catch {
    // The preference can still be changed for the open page.
  }
}

function valid(value: string | null): value is WorkGroup {
  return workGroups.some(([group]) => group === value);
}

function fromDevice(): WorkGroup {
  try {
    const saved = window.localStorage.getItem(storageKey);
    if (valid(saved)) return saved;
  } catch {
    // The address still works when storage is disabled.
  }
  return "active";
}

function addressParts(hash: string) {
  const [path = "", query = ""] = hash.slice(1).split("?", 2);
  return { path, params: new URLSearchParams(query) };
}

export function workGroupAtAddress(): WorkGroup {
  const value = addressParts(location.hash).params.get("work");
  return value === "outside" || valid(value) ? value : fromDevice();
}

export function outsideWorkHref(workId?: string): string {
  return `${relayHref("work", workId)}?work=outside`;
}

export function rememberWorkGroup(group: WorkGroup, push: boolean): void {
  const url = new URL(location.href);
  const { path, params } = addressParts(url.hash);
  params.set("work", group);
  // The service worker treats a query as a fresh navigation. Keep this
  // list choice inside the Work route, which already lives in the fragment.
  url.hash = `${push ? "work" : path || "work"}?${params}`;
  try {
    // An address that already says this is left alone: a reload adds no step.
    const same = url.href === location.href;
    if (push && !same) window.history.pushState(window.history.state, "", url);
    else if (!same && (!path || path === "work"))
      window.history.replaceState(window.history.state, "", url);
  } catch {
    // The device preference still works when address changes are disabled.
  }
  try {
    if (group !== "outside") window.localStorage.setItem(storageKey, group);
  } catch {
    // The address still works when storage is disabled.
  }
}

export function makeWorkGroups(
  pick: (group: WorkGroup) => void,
  chooseScope: (scope: WorkScope) => void,
) {
  const selector = h(
    "select",
    "work-scope",
    h("option", "", "Mine"),
    h("option", "", "Everyone"),
  );
  selector.setAttribute("aria-label", "Whose work");
  selector.addEventListener("change", () => {
    chooseScope(selector.value === "Everyone" ? "everyone" : "mine");
  });
  const note = h(
    "p",
    "work-scope-note",
    "No accounts are linked. Showing everyone's work.",
  );

  const root = h(
    "fieldset",
    "work-groups",
    h("legend", "sr-only", "Work to show"),
  );
  const controls = workGroups.map(([group, label]) => {
    const radio = h("input", "sr-only");
    radio.type = "radio";
    radio.name = "work-group";
    radio.value = group;
    radio.addEventListener("change", () => {
      if (radio.checked) pick(group);
    });
    const count = h("span", "work-group-count");
    root.append(h("label", "work-group", radio, h("span", "", label), count));
    return { group, radio, count };
  });
  const panel = h("div", "work-choices", root);
  return {
    root: panel,
    scope: { control: selector, note },
    update(
      group: WorkGroup,
      counts: Counts | undefined,
      hidden: boolean,
      scope: WorkScope,
      identified: boolean,
      live: boolean,
    ) {
      panel.hidden = hidden;
      root.hidden = hidden;
      note.hidden = hidden || !live || identified;
      selector.value =
        !identified || scope === "everyone" ? "Everyone" : "Mine";
      selector.disabled = !identified;
      selector.hidden = hidden;
      for (const control of controls) {
        control.radio.checked =
          control.group === (group === "outside" ? "queue" : group);
        const text = counts?.[control.group].toLocaleString() ?? "";
        if (control.count.textContent !== text)
          control.count.textContent = text;
      }
    },
    focus(group: WorkGroup) {
      controls.find((control) => control.group === group)?.radio.focus();
    },
  };
}

export function hasWorkSearch(filter: WorkListFilter): boolean {
  return !!(
    filter.query ||
    filter.titleContains ||
    filter.issueKeys ||
    filter.epicIds
  );
}

/** An empty list, with the way out of its filters and to matches elsewhere. */
export function emptyResults(
  text: string,
  reset: (() => void) | undefined,
  filter: WorkListFilter | undefined,
  counts: Counts | undefined,
  current: WorkGroup,
  onPick: (group: WorkGroup) => void,
): HTMLElement {
  const empty = notice(text);
  if (reset) {
    const back = button("Reset filters");
    back.dataset.focus = "reset-filters";
    back.addEventListener("click", reset);
    empty.append(" ", back);
  }
  if (counts && filter && hasWorkSearch(filter)) {
    const links = workGroups
      .filter(([group]) => group !== current)
      .map(([group, label]) => {
        const go = button(`${label} (${counts[group].toLocaleString()})`);
        go.disabled = counts[group] === 0;
        go.addEventListener("click", () => onPick(group));
        return go;
      });
    empty.append(h("span", "work-group-matches", ...links));
  }
  return empty;
}
