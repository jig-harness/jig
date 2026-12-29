import type {
  HostCapacityEntry,
  LabelFilter,
  WorkListFilter,
  WorkListSortSpec,
} from "@jig/protocol/contract";
import { button, choice, h, nameMenu, setChoices, words } from "./dom.ts";
import { workFilterLayout, type WorkScopeMenu } from "./filter-menu.ts";
import { icon } from "./icons.ts";
import { workSearch } from "./work-search.ts";
import {
  blockerKinds,
  defaultSort,
  driveStates,
  lookupFilter,
  namedOrders,
  readinessStates,
  recentDays,
  sortFields,
  withTieBreak,
  workflowStates,
} from "./query.ts";

export interface ListQuery {
  readonly filter: WorkListFilter;
  readonly sort: WorkListSortSpec[];
  readonly limit: number;
}

export const initialQuery: ListQuery = {
  filter: {},
  sort: withTieBreak(defaultSort),
  limit: 50,
};
/** Merge suggests an order, so it reads as much of the queue as one page holds. */
export const mergeQuery: ListQuery = { ...initialQuery, limit: 200 };

class FilterError extends Error {}

function field(name: string, input: HTMLElement): HTMLLabelElement {
  return h("label", "facet-field", h("span", "", name), input);
}

function input(type: string, maxLength?: number): HTMLInputElement {
  const control = h("input");
  control.type = type;
  if (maxLength !== undefined) control.maxLength = maxLength;
  return control;
}

function checkbox(label: string): {
  control: HTMLInputElement;
  node: HTMLLabelElement;
} {
  const control = input("checkbox");
  return { control, node: h("label", "check-field", control, label) };
}

function multiple(values: readonly string[] = []): HTMLSelectElement {
  const control = h("select");
  control.multiple = true;
  control.size = 3;
  control.append(...values.map((value) => choice(value, words(value))));
  return control;
}

function selected<T extends string>(
  control: HTMLSelectElement,
  values: readonly T[],
): T[] {
  const subset = new Set(
    [...control.selectedOptions].map((option) => option.value),
  );
  return values.filter((value) => subset.has(value));
}

function lines(
  text: string,
  name: string,
  count: number,
  length: number,
): string[] {
  const values = [...new Set(text.split(/\r?\n/).filter(Boolean))];
  if (values.length > count || values.some((value) => value.length > length)) {
    throw new FilterError(
      `${name} accepts up to ${count} entries of ${length} characters.`,
    );
  }
  return values;
}

function labelGroup(name: string) {
  const box = h("fieldset", "facet-group", h("legend", "", name));
  const clauses = (["any", "all", "none"] as const).map((type) => {
    const area = h("textarea");
    area.rows = 2;
    area.placeholder = "One label per line";
    box.append(field(words(type), area));
    return { type, area };
  });
  return {
    box,
    read(): LabelFilter | undefined {
      const filter: LabelFilter = {};
      for (const { type, area } of clauses) {
        const values = lines(area.value, name, 20, 64);
        if (values.length) filter[type] = values;
      }
      return Object.keys(filter).length ? filter : undefined;
    },
  };
}

function sortTerms() {
  return Array.from({ length: 4 }, (_, index) => {
    const property = h(
      "select",
      "",
      choice("", "No additional sorting"),
      ...sortFields.map(([key, title]) => choice(key, title)),
    );
    const direction = h(
      "select",
      "",
      choice("asc", "Ascending"),
      choice("desc", "Descending"),
    );
    nameMenu(property, `Sort field ${index + 1}`);
    nameMenu(direction, `Sort direction ${index + 1}`);
    const term = defaultSort[index];
    const field = term?.field ?? "";
    const order = term?.direction ?? "asc";
    for (const option of property.options)
      option.defaultSelected = option.value === field;
    for (const option of direction.options)
      option.defaultSelected = option.value === order;
    property.value = field;
    direction.value = order;
    return { property, direction };
  });
}

type SortTerms = ReturnType<typeof sortTerms>;

function readTerms(terms: SortTerms): WorkListSortSpec[] {
  const read: WorkListSortSpec[] = [];
  for (const { property, direction } of terms) {
    const definition = sortFields.find(([key]) => key === property.value);
    if (definition)
      read.push({
        field: definition[0],
        direction: direction.value === "asc" ? "asc" : "desc",
      });
  }
  return withTieBreak(read.length ? read : defaultSort);
}

/** The named orders over the terms they stand for: choosing one fills them in,
 * and terms that match none of them read as an order of one's own. */
function orderControl(terms: SortTerms, first: string) {
  const own = choice("", "Custom order");
  own.hidden = true;
  const control = h(
    "select",
    "",
    ...namedOrders.map(([name], index) =>
      choice(String(index), index ? name : first),
    ),
    own,
  );
  nameMenu(control, "Sort order");
  control.addEventListener("change", () => {
    const order: readonly WorkListSortSpec[] | undefined =
      namedOrders[Number(control.value)]?.[1];
    if (control.value === "" || !order) return;
    terms.forEach(({ property, direction }, index) => {
      property.value = order[index]?.field ?? "";
      direction.value = order[index]?.direction ?? "asc";
    });
  });
  return {
    control,
    follow(sort: readonly WorkListSortSpec[]): void {
      const key = JSON.stringify(sort);
      const named = namedOrders.findIndex(
        ([, order]) => JSON.stringify(withTieBreak(order)) === key,
      );
      own.hidden = named >= 0;
      control.value = named >= 0 ? String(named) : "";
    },
  };
}

/** How long a person may pause in a word before the list follows it. */
const TYPING_MS = 300;

function dateValue(control: HTMLInputElement): number | undefined {
  if (!control.value) return undefined;
  const value = control.valueAsNumber;
  if (!Number.isFinite(value) || value < 0)
    throw new FilterError("Choose a valid date from 1970 onward.");
  return value;
}

export function makeFacets(
  apply: (query: ListQuery) => void,
  section: "work" | "merge" = "work",
  ownership?: WorkScopeMenu,
) {
  const merging = section === "merge";
  const start = merging ? mergeQuery : initialQuery;
  const query = input("search", 128);
  query.placeholder = "Find a change or ID";
  const everywhere = choice("", "All repositories");
  const repository = h("select", "", everywhere);
  nameMenu(repository, "Repository");
  const title = input("search", 128);
  const repos = h("textarea");
  repos.rows = 2;
  repos.placeholder = "One owner/repo per line";
  const hosts = multiple();
  const hostField = field("Machines", hosts);
  hostField.hidden = true;
  const unclaimed = checkbox("Unclaimed only");
  const unassigned = checkbox("Unassigned only");
  const recentlyDone = checkbox(
    `Include recently done (default ${recentDays} days)`,
  );
  const people = [
    "Assignees",
    "Pull request authors",
    "Requested reviewers",
  ].map((name) => {
    const control = h("textarea");
    control.rows = 2;
    control.placeholder = "One name per line";
    return { control, name };
  });
  const workflow = multiple(workflowStates);
  const drive = multiple(driveStates);
  const blockers = multiple(blockerKinds);
  const readiness = multiple(readinessStates);
  const draft = h(
    "select",
    "",
    choice("", "Any"),
    choice("true", "Drafts only"),
    choice("false", "Exclude drafts"),
  );
  const after = input("datetime-local");
  const before = input("datetime-local");
  const closed = input("datetime-local");
  const issues = labelGroup("Issue labels");
  const pulls = labelGroup("Pull request labels");
  const sort = sortTerms();
  const order = orderControl(
    sort,
    merging ? "Suggested order" : namedOrders[0][0],
  );
  if (!merging) order.control.title = "Sorting does not affect scheduling.";
  const limit = input("number");
  limit.min = "1";
  limit.max = "200";
  limit.required = true;
  limit.defaultValue = String(start.limit);

  const error = h("p", "form-error");
  error.setAttribute("role", "alert");
  error.hidden = true;
  const submit = button("Apply", "button primary");
  submit.type = "submit";
  const reset = button("Clear");
  const count = h("span", "facet-count");
  const toggle = h("button", "button filter-toggle", icon("filters", 16));
  toggle.type = "button";
  toggle.title = "Filters";
  toggle.append(h("span", "", "Filters"), count);
  toggle.setAttribute("aria-expanded", "false");
  toggle.setAttribute("aria-controls", "relay-filters");
  const sortOptions = h(
    "fieldset",
    "facet-group",
    h("legend", "", "Sort and page size"),
    !merging && h("p", "", "Sorting does not affect scheduling."),
    ...sort.map(({ property, direction }) =>
      h("div", "sort-term", property, direction),
    ),
    field("Rows per page", limit),
  );
  const group = h(
    "div",
    "facets",
    h(
      "div",
      "facet-grid",
      h(
        "fieldset",
        "facet-group",
        h("legend", "", "Scope"),
        field("Repositories", repos),
        hostField,
        unclaimed.node,
        field("Title contains", title),
      ),
      h(
        "fieldset",
        "facet-group",
        h("legend", "", "People"),
        ...people.map(({ name, control }) => field(name, control)),
        unassigned.node,
      ),
      issues.box,
      pulls.box,
      h(
        "fieldset",
        "facet-group",
        h("legend", "", "State"),
        field("Issue status", workflow),
        field("Execution", drive),
        field("Blockers", blockers),
        field("Merge readiness", readiness),
        field("Draft status", draft),
        recentlyDone.node,
      ),
      h(
        "fieldset",
        "facet-group",
        h("legend", "", "Time"),
        field("Updated after (UTC)", after),
        field("Updated before (UTC)", before),
        field("Closed after (UTC)", closed),
      ),
      sortOptions,
    ),
    h("div", "facet-actions", submit, reset),
  );
  group.id = "relay-filters";
  group.hidden = true;
  const open = (shown: boolean) => {
    group.hidden = !shown;
    toggle.setAttribute("aria-expanded", String(shown));
  };
  toggle.addEventListener("click", () => open(group.hidden !== false));
  // A browser cannot point at a wrong value in a panel that is closed.
  group.addEventListener("invalid", () => open(true), true);
  const compact = ownership && workSearch(query);
  const bar = h(
    "div",
    ownership ? "query-bar work-query-bar" : "query-bar",
    compact?.root ??
      h(
        "label",
        "query-find",
        icon("search", 16),
        h("span", "sr-only", "Find work"),
        query,
      ),
    repository,
    order.control,
    toggle,
  );
  const form = h(
    "form",
    ownership ? "query-form work-query-form" : "query-form",
    bar,
    ownership?.note,
    group,
    error,
  );
  let active = 0;
  let orderInPanel = false;
  const showCount = () => {
    // An order other than the first one counts once it is under Filters.
    const hiddenOrder = orderInPanel && order.control.value !== "0" ? 1 : 0;
    const total = active + hiddenOrder;
    count.textContent = total > 0 ? String(total) : "";
  };
  const layout =
    ownership &&
    workFilterLayout(
      ownership,
      bar,
      repository,
      order.control,
      toggle,
      sortOptions,
      () => open(true),
      (inPanel) => {
        orderInPanel = inPanel;
        showCount();
      },
    );
  let live = false;
  let owed = false;
  let typing: ReturnType<typeof setTimeout> | undefined;
  /** Ask now, or as soon as the Hub answers again. */
  const ask = () => {
    clearTimeout(typing);
    owed = !live;
    if (live) form.requestSubmit();
  };
  query.addEventListener("input", () => {
    clearTimeout(typing);
    // A page that was left meanwhile asks for nothing.
    typing = setTimeout(() => {
      if (form.isConnected) ask();
    }, TYPING_MS);
  });
  repository.addEventListener("change", ask);
  order.control.addEventListener("change", ask);

  const fail = (message: string) => {
    error.textContent = message;
    error.hidden = !message;
  };
  const readScope = (filter: WorkListFilter) => {
    // The repository in the bar is the one that applies while it is chosen.
    const repoIds = repository.value
      ? [repository.value]
      : lines(repos.value.toLowerCase(), "Repositories", 100, 200);
    if (repoIds.some((repo) => !/^[a-z0-9._-]+\/[a-z0-9._-]+$/.test(repo))) {
      throw new FilterError("Enter repositories as owner/repo.");
    }
    const hostIds = [...hosts.selectedOptions].map(({ value }) => value);
    if (hostIds.length > 20) throw new FilterError("Select up to 20 machines.");
    if (repoIds.length) filter.repoIds = repoIds;
    if (hostIds.length && !hostField.hidden) filter.hostIds = hostIds;
    if (unclaimed.control.checked) filter.unclaimedOnly = true;
    const phrase = title.value.trim();
    if (phrase) filter.titleContains = phrase;
  };
  const readPeople = (filter: WorkListFilter) => {
    const [assignees, authors, reviewers] = people.map(({ control, name }) =>
      lines(control.value, name, 50, 128),
    );
    if (unassigned.control.checked) filter.unassigned = true;
    if (assignees?.length) filter.assignees = assignees;
    if (authors?.length) filter.authors = authors;
    if (reviewers?.length) filter.requestedReviewers = reviewers;
  };
  const readStates = (filter: WorkListFilter) => {
    const states = selected(workflow, workflowStates);
    const drives = selected(drive, driveStates);
    const kinds = selected(blockers, blockerKinds);
    const readinesses = selected(readiness, readinessStates);
    if (recentlyDone.control.checked) filter.includeRecentlyDone = true;
    if (states.length) filter.workflowStates = states;
    if (drives.length) filter.driveStates = drives;
    if (kinds.length) filter.blockerKinds = kinds;
    if (readinesses.length) filter.mergeReadiness = readinesses;
    if (draft.value) filter.isDraft = draft.value === "true";
  };
  const readLabelsAndDates = (filter: WorkListFilter) => {
    const issueLabels = issues.read();
    const pullLabels = pulls.read();
    const updatedAfterMs = dateValue(after);
    const updatedBeforeMs = dateValue(before);
    const closedAfterMs = dateValue(closed);
    if (
      updatedAfterMs !== undefined &&
      updatedBeforeMs !== undefined &&
      updatedAfterMs > updatedBeforeMs
    ) {
      throw new FilterError("Updated after must come before updated before.");
    }
    if (issueLabels) filter.issueLabels = issueLabels;
    if (pullLabels) filter.pullLabels = pullLabels;
    if (updatedAfterMs !== undefined) filter.updatedAfterMs = updatedAfterMs;
    if (updatedBeforeMs !== undefined) filter.updatedBeforeMs = updatedBeforeMs;
    if (closedAfterMs !== undefined) filter.closedAfterMs = closedAfterMs;
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    try {
      const filter = lookupFilter(query.value);
      // What stands open in the bar itself needs no count.
      const open = Object.keys(filter).length + (repository.value ? 1 : 0);
      readScope(filter);
      readPeople(filter);
      readStates(filter);
      readLabelsAndDates(filter);
      const terms = readTerms(sort);
      order.follow(terms);
      layout?.sync();
      active = Object.keys(filter).length - open;
      showCount();
      fail("");
      apply({ filter, sort: terms, limit: limit.valueAsNumber });
    } catch (issue) {
      if (!(issue instanceof FilterError)) throw issue;
      fail(issue.message);
    }
  });
  const clear = () => {
    clearTimeout(typing);
    owed = false;
    const scope = ownership?.control.value;
    form.reset();
    compact?.sync();
    if (ownership && scope !== undefined) ownership.control.value = scope;
    order.follow(start.sort);
    layout?.sync();
    active = 0;
    showCount();
    fail("");
    apply(start);
  };
  reset.addEventListener("click", clear);
  const offerRepositories = (visible: readonly string[]) => {
    const chosen = repository.value;
    const names =
      chosen && !visible.includes(chosen) ? [...visible, chosen] : visible;
    repository.hidden = names.length < 2;
    const offered = [...repository.options].slice(1).map(({ value }) => value);
    if (JSON.stringify(names) === JSON.stringify(offered)) return;
    setChoices(repository, [everywhere, ...names.map((name) => choice(name))]);
    repository.value = chosen;
  };
  let hostOptions = "";
  return {
    form,
    clear,
    dispose: () => layout?.dispose(),
    /** Without priorities the first order is only the Hub's own. */
    nameOrder(ranked: boolean): void {
      const [first] = order.control.options;
      if (first) first.text = ranked ? namedOrders[0][0] : "Default order";
      layout?.sync();
    },
    update(
      visible: readonly HostCapacityEntry[],
      repositories: readonly string[],
      connected: boolean,
    ): void {
      live = connected;
      // The list is being painted now, and asking again changes it.
      if (live && owed)
        queueMicrotask(() => {
          if (form.isConnected) ask();
        });
      offerRepositories(repositories);
      layout?.sync();
      submit.disabled = !live;
      reset.disabled = !live;
      hostField.hidden = visible.length === 0;
      const options = visible.map(
        (host) =>
          [
            host.hostId,
            host.hostKind === "shared"
              ? `${host.displayName} · Shared`
              : host.displayName,
          ] as const,
      );
      const key = JSON.stringify(options);
      if (key === hostOptions) return;
      hostOptions = key;
      const prior = new Set(
        [...hosts.selectedOptions].map(({ value }) => value),
      );
      hosts.replaceChildren(
        ...options.map(([id, name]) => {
          const option = choice(id, name);
          option.selected = prior.has(id);
          return option;
        }),
      );
    },
  };
}
