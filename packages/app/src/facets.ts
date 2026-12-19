import type {
  HostCapacityEntry,
  LabelFilter,
  WorkListFilter,
  WorkListSortSpec,
} from "@jig/protocol/contract";
import { button, choice, h, words } from "./dom.ts";
import {
  blockerKinds,
  defaultSort,
  driveStates,
  lookupFilter,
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
    property.setAttribute("aria-label", `Sort field ${index + 1}`);
    direction.setAttribute("aria-label", `Sort direction ${index + 1}`);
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

function dateValue(control: HTMLInputElement): number | undefined {
  if (!control.value) return undefined;
  const value = control.valueAsNumber;
  if (!Number.isFinite(value) || value < 0)
    throw new FilterError("Choose a valid date from 1970 onward.");
  return value;
}

export function makeFacets(
  apply: (query: ListQuery) => void,
  mergeReadiness: readonly NonNullable<
    WorkListFilter["mergeReadiness"]
  >[number][] = readinessStates,
) {
  const query = input("search", 128);
  query.placeholder = "Title, issue, pull request";
  const title = input("search", 128);
  const repos = h("textarea");
  repos.rows = 2;
  repos.placeholder = "One owner/repo per line";
  const hosts = multiple();
  const hostField = field("Hosts", hosts);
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
  const readiness = multiple(mergeReadiness);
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
  const limit = input("number");
  limit.min = "1";
  limit.max = "200";
  limit.required = true;
  limit.defaultValue = "50";

  const error = h("p", "form-error");
  error.setAttribute("role", "alert");
  error.hidden = true;
  const submit = button("Apply", "button primary");
  submit.type = "submit";
  const reset = button("Clear");
  const group = h(
    "details",
    "facets",
    h("summary", "", "Filters and sort"),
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
      h(
        "fieldset",
        "facet-group",
        h("legend", "", "Sort and page size"),
        ...sort.map(({ property, direction }) =>
          h("div", "sort-term", property, direction),
        ),
        field("Rows per page", limit),
      ),
    ),
  );
  const count = h("span", "facet-count");
  group.querySelector("summary")?.append(count);
  const form = h(
    "form",
    "query-form",
    h("div", "query-bar", field("Find work", query), submit, reset),
    group,
    error,
  );

  const fail = (message: string) => {
    error.textContent = message;
    error.hidden = !message;
  };
  const readScope = (filter: WorkListFilter) => {
    const repoIds = lines(repos.value.toLowerCase(), "Repositories", 100, 200);
    if (repoIds.some((repo) => !/^[a-z0-9._-]+\/[a-z0-9._-]+$/.test(repo))) {
      throw new FilterError("Enter repositories as owner/repo.");
    }
    const hostIds = [...hosts.selectedOptions].map(({ value }) => value);
    if (hostIds.length > 20) throw new FilterError("Select up to 20 hosts.");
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
    const readinesses = selected(readiness, mergeReadiness);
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
  const readSort = () => {
    const terms: WorkListSortSpec[] = [];
    for (const term of sort) {
      const definition = sortFields.find(
        ([key]) => key === term.property.value,
      );
      if (definition) {
        terms.push({
          field: definition[0],
          direction: term.direction.value === "asc" ? "asc" : "desc",
        });
      }
    }
    return withTieBreak(terms.length ? terms : defaultSort);
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    try {
      const filter = lookupFilter(query.value);
      readScope(filter);
      readPeople(filter);
      readStates(filter);
      readLabelsAndDates(filter);
      const active = Object.keys(filter).length;
      count.textContent = active ? ` (${active} active)` : "";
      fail("");
      apply({ filter, sort: readSort(), limit: limit.valueAsNumber });
    } catch (issue) {
      if (!(issue instanceof FilterError)) throw issue;
      fail(issue.message);
    }
  });
  reset.addEventListener("click", () => {
    form.reset();
    count.textContent = "";
    fail("");
    apply(initialQuery);
  });
  let hostOptions = "";
  return {
    form,
    update(visible: readonly HostCapacityEntry[], live: boolean): void {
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
