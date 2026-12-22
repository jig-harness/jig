import type { WorkListFilter, WorkListReply } from "@jig/protocol/contract";
import { h } from "./dom.ts";

export type WorkGroup = NonNullable<WorkListFilter["group"]>;
type Counts = NonNullable<WorkListReply["payload"]["groupCounts"]>;

export const workGroups = [
  ["active", "Being worked on"],
  ["pulls", "Pull requests"],
  ["backlog", "Backlog"],
] as const satisfies readonly (readonly [WorkGroup, string])[];

const storageKey = "jig-work-group";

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

export function workGroupAtAddress(): WorkGroup {
  const value = new URL(location.href).searchParams.get("work");
  return valid(value) ? value : fromDevice();
}

export function rememberWorkGroup(group: WorkGroup, push: boolean): void {
  const url = new URL(location.href);
  url.searchParams.set("work", group);
  if (push) url.hash = "work";
  try {
    if (push) window.history.pushState(window.history.state, "", url);
    else window.history.replaceState(window.history.state, "", url);
    window.localStorage.setItem(storageKey, group);
  } catch {
    // The choice can still be used with storage or history disabled.
  }
}

export function makeWorkGroups(pick: (group: WorkGroup) => void) {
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
  return {
    root,
    update(group: WorkGroup, counts: Counts | undefined, hidden: boolean) {
      root.hidden = hidden;
      for (const control of controls) {
        control.radio.checked = control.group === group;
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
