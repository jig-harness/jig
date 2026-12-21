// Scope: how one question of the Inbox is drawn, in its list and opened. What
// is chosen and sent is inbox-view.ts.
import type {
  ViewerDecision,
  ViewerInboxItem,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import { h, link, sourceLink, timestamp, words } from "./dom.ts";
import { age } from "./health-model.ts";
import { icon } from "./icons.ts";
import { prose, proseLine, revealProse } from "./prose.ts";
import { recordLinks } from "./record-presentation.ts";
import { type RepoIcons, repoName } from "./repo.ts";
import { relayHref } from "./routes.ts";

export type Stage = "Open" | "Answered" | "Outcome unknown";
export type Entry = { readonly item: ViewerInboxItem; readonly stage: Stage };
/** The record a question is about, as far as this viewer sees it. */
export type Origin = {
  readonly row: ViewerRowUpdate | undefined;
  readonly host: string | undefined;
  readonly repoIcons?: RepoIcons | undefined;
};
type Option = ViewerDecision["framing"]["call"]["options"][number];

export function titleOf({ decision, summary }: ViewerInboxItem): string {
  return decision?.framing.call.question ?? summary;
}

function kindOf({ decision, category }: ViewerInboxItem): string {
  return words(decision?.framing.class ?? category);
}

/** The name an answer goes to, then what is asked; one word when they agree. */
function nameOf(item: ViewerInboxItem, between: string): string {
  const { key } = item.decision ?? {};
  const kind = kindOf(item);
  return !key || words(key) === kind ? kind : `${key}${between}${kind}`;
}

export function stageText(stage: Stage): HTMLElement {
  const node = h("span", "inbox-stage", stage);
  node.dataset.stage = stage;
  return node;
}

const place = (
  item: ViewerInboxItem,
  { host, repoIcons }: Origin,
  brief = false,
) =>
  h("span", "", repoName(item.repoId, brief, repoIcons), host && ` · ${host}`);

export function entryRow(
  { item, stage }: Entry,
  origin: Origin,
  { opened, now }: { readonly opened: boolean; readonly now: number },
): HTMLElement {
  const title = link("", relayHref("inbox", item.inboxId), "record-title");
  title.append(...proseLine(titleOf(item), { links: false }));
  title.dataset.focus = item.inboxId;
  if (opened) title.setAttribute("aria-current", "true");
  return h(
    "li",
    `work-row inbox-row${opened ? " selected" : ""}`,
    h(
      "div",
      "inbox-line",
      h("span", "", nameOf(item, " · ")),
      h(
        "span",
        "",
        age(item.createdAtMs, now),
        h("span", "sr-only", " since it was asked"),
      ),
    ),
    h("div", "inbox-line", title, icon("open", 18)),
    h("div", "inbox-line", place(item, origin, true), stageText(stage)),
  );
}

export function cardHead(item: ViewerInboxItem): HTMLElement {
  return h("span", "eyebrow", nameOf(item, " / "));
}

/** Where the question comes from, with a way to it. */
export function originOf(item: ViewerInboxItem, origin: Origin): HTMLElement[] {
  const { row } = origin;
  const open = link("Open work", relayHref("work", item.workId), "open-work");
  open.append(icon("arrow", 15));
  open.dataset.focus = "open-work";
  return [
    h("div", "inbox-line", place(item, origin), open),
    ...(row
      ? [
          h(
            "div",
            "inbox-record",
            icon("from", 16),
            ...recordLinks(row).map(({ text, url }) => {
              const page = sourceLink(text, url);
              page.dataset.focus = `origin ${text}`;
              return page;
            }),
            row.title && h("strong", "", row.title),
          ),
        ]
      : []),
  ];
}

export function evidence(item: ViewerInboxItem): HTMLElement {
  const { alreadyDone, facts = [] } = item.decision?.framing ?? {};
  const summary = h("summary", "", "Evidence");
  summary.dataset.focus = "evidence";
  return h(
    "details",
    "detail-fold inbox-evidence",
    summary,
    facts.length > 0 &&
      h(
        "ul",
        "",
        ...facts.map(({ text, source }) =>
          h(
            "li",
            "",
            prose(text),
            " ",
            sourceLink(revealProse(source), source),
          ),
        ),
      ),
    alreadyDone && h("div", "", "Done so far: ", prose(alreadyDone)),
    h("p", "", "Asked ", timestamp(item.createdAtMs)),
  );
}

export function optionField(
  option: Option,
  suggested: boolean,
  choose: () => void,
): HTMLElement {
  const input = h("input");
  input.type = "radio";
  input.name = "relay-answer";
  input.value = option.id;
  input.addEventListener("change", choose);
  return h(
    "label",
    "answer-option",
    input,
    h(
      "span",
      "",
      h(
        "span",
        "",
        h("strong", "", revealProse(option.name)),
        suggested && h("em", "", " Suggested"),
      ),
      h("small", "", ...proseLine(option.summary, { links: false })),
      option.pay.length > 0 &&
        h(
          "small",
          "",
          "Costs: ",
          ...proseLine(option.pay.join(" · "), { links: false }),
        ),
      option.obligation &&
        h("small", "", ...proseLine(option.obligation, { links: false })),
      option.reversible === false && h("small", "bad", "Cannot be undone"),
    ),
  );
}
