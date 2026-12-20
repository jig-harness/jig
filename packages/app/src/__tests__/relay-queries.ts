// Scope: every `work.list` question Relay can ask. It is read off the pages
// themselves: each control of their forms is set to each of its values, so a new
// control or choice is in here without anybody naming it.
import type { WorkListRequest } from "@jig/protocol/contract";
import { EpicView } from "../epic-view.ts";
import { type LiveState, LiveViewer } from "../live-viewer.ts";
import { ViewerProtocol } from "../protocol.ts";
import { lookupFilter } from "../query.ts";
import { WorkList } from "../work-list.ts";
import { browser } from "./binding.ts";
import { openDocument } from "./dom.ts";
import { hello, NOW, snapshot } from "./fixtures.ts";
import { mine, shared } from "./health-case.ts";

export type WorkQuery = WorkListRequest["payload"];

/** One example of everything the search box tells apart. */
const lookups = [
  "7",
  "#7",
  "sample/widgets#7",
  "widgets#7",
  "ENG-42",
  "issue:12",
  "EPIC-4",
  "epic:E1",
  "title:widget",
  "widget",
];
const samples: Readonly<Record<string, readonly string[]>> = {
  "datetime-local": ["2026-01-01T00:00"],
  number: ["1", "200"],
  search: lookups,
  // A repository, and as good a label or name as any other.
  textarea: ["sample/widgets", "sample/widgets\nsample/other"],
};

const state: LiveState = {
  authority: { ...hello, fleetScope: "all" },
  view: {
    cursor: snapshot.cursor,
    streamSeq: snapshot.streamSeq,
    health: { ...snapshot.health, hosts: [mine, shared] },
    rows: new Map(),
    inbox: new Map(),
  },
  phase: "live",
  confirmedAtMs: NOW,
  current: true,
  problem: undefined,
  diagnostic: undefined,
  dataVersion: 1,
  scopeEpoch: 0,
  now: NOW,
};

type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

/** What puts a control back as it is now. */
function restorer(control: Control): () => void {
  if ("options" in control) {
    const chosen = [...control.options].filter(({ selected }) => selected);
    return () => {
      for (const option of control.options)
        option.selected = chosen.includes(option);
    };
  }
  const { value } = control;
  return () => {
    control.value = value;
    if ("checked" in control) control.checked = false;
  };
}

/** Put each value a person can give this control into it, one at a time. */
function* choices(control: Control): Generator<void> {
  if ("options" in control) {
    const options = [...control.options];
    // The test document keeps its first answer, and a browser does not.
    Object.defineProperty(control, "selectedOptions", {
      configurable: true,
      get: () => options.filter(({ selected }) => selected),
    });
    for (const option of options) {
      for (const other of options) other.selected = other === option;
      yield;
    }
    if (control.multiple) {
      for (const option of options) option.selected = true;
      yield;
    }
  } else if (control.type === "checkbox" && "checked" in control) {
    control.checked = true;
    yield;
  } else
    for (const value of samples[control.type] ?? []) {
      control.value = value;
      yield;
    }
}

function ask(form: HTMLFormElement): void {
  form.dispatchEvent(new Event("submit", { cancelable: true }));
  const refused = form.querySelector("[role=alert]")?.textContent;
  if (refused) throw new Error(`The form refuses its own choice: ${refused}`);
}

function askEverything(form: HTMLFormElement): void {
  const controls = [...form.querySelectorAll<Control>("input,select,textarea")];
  if (!controls.length) throw new Error("The page has no filters");
  for (const control of controls) {
    // What stands next to it, as a direction to its field, goes with each.
    const next = control.nextElementSibling;
    const beside = controls.find((other) => other === next);
    const restore = restorer(control);
    for (const _ of choices(control)) {
      ask(form);
      if (!beside) continue;
      const restoreBeside = restorer(beside);
      for (const _ of choices(beside)) ask(form);
      restoreBeside();
    }
    restore();
  }
  // And the last value of every control together.
  for (const control of controls) for (const _ of choices(control));
  ask(form);
}

export async function relayQueries(): Promise<readonly WorkQuery[]> {
  const close = openDocument();
  try {
    const asked = new Map<string, WorkQuery>();
    const viewer = new LiveViewer(new ViewerProtocol(browser));
    Object.defineProperties(viewer, {
      state: { value: state },
      list: {
        value: (query: WorkQuery) => {
          asked.set(JSON.stringify(query), query);
          return new Promise(() => undefined);
        },
      },
    });
    const pages = [
      new WorkList(viewer, "work", () => undefined),
      new WorkList(viewer, "merge", () => undefined),
      new EpicView(viewer, "E1"),
    ];
    for (const { root } of pages) {
      const form = [...root.querySelectorAll("form")].at(-1);
      if (form) askEverything(form);
    }
    for (const text of lookups) {
      const query: WorkQuery = { filter: lookupFilter(text), limit: 25 };
      asked.set(JSON.stringify(query), query);
    }
    for (const page of pages) page.dispose();
    return [...asked.values()];
  } finally {
    await close();
  }
}
