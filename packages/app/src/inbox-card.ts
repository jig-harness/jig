// Scope: how one item of the Inbox is drawn, in its list and opened. What
// is chosen and sent is inbox-view.ts.
import type {
  ViewerDecision,
  ViewerInboxItem,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import { h, link, notice, sourceLink, timestamp, words } from "./dom.ts";
import { age } from "./health-model.ts";
import { icon } from "./icons.ts";
import { prose, proseLine, revealProse } from "./prose.ts";
import { readyReason, recordId, recordLinks } from "./record-presentation.ts";
import { asksHub, holdsWork } from "./hub-question.ts";
import {
  kindOf,
  labelOf,
  refOf,
  refusalOf,
  isFromRow,
  READY_FROM_WORK,
  titleOf,
} from "./inbox-words.ts";
import { type RepoIcons, repoName } from "./repo.ts";
import { inboxHref, type InboxTab, relayHref } from "./routes.ts";
import type { SentAnswer } from "./sent-answers.ts";

export type Stage =
  | "Open"
  | "Answered"
  | "Acted"
  | "Ended"
  | "Recorded"
  | "Outcome unknown"
  | "Needs check"
  | "Waiting"
  | "Handed off"
  | "Ready"
  | "Unconfirmed";
export type Entry = { readonly item: ViewerInboxItem; readonly stage: Stage };
/** The record an Inbox item is about, as far as this viewer sees it. */
export type Origin = {
  readonly row: ViewerRowUpdate | undefined;
  readonly host: string | undefined;
  readonly repoIcons?: RepoIcons | undefined;
  readonly now?: number | undefined;
};
type Option = ViewerDecision["framing"]["call"]["options"][number];

/** Urgency order for Inbox action items: escalated writes, waiting
 * publications, handed-off rounds/follow-ups and machines away, merge-ready,
 * human-blocked merges, then remaining exhausted work. */
export function inboxRank({ category, inboxId }: ViewerInboxItem): number {
  switch (category) {
    case "escalated-effect":
      return 0;
    case "review-ready":
      return /^(pull-review|review-asked):/.test(inboxId) ? 4 : 1;
    case "budget-exhausted":
      return /^(round|base-red|refused|hold|away):|^followup/.test(inboxId)
        ? 2
        : 5;
    case "merge-ready":
      return 3;
    case "needs-decision":
      return 6;
  }
}

export function stageOf({ category }: ViewerInboxItem): Stage {
  switch (category) {
    case "escalated-effect":
      return "Needs check";
    case "review-ready":
      return "Waiting";
    case "budget-exhausted":
      return "Handed off";
    case "merge-ready":
      return "Ready";
    case "needs-decision":
      return "Open";
  }
}

/** The name of an item, then its label; one word when they agree. */
function nameOf(item: ViewerInboxItem, between: string): string {
  const ref = refOf(item);
  const label = revealProse(labelOf(item));
  return !ref || words(ref) === label
    ? label
    : `${revealProse(ref)}${between}${label}`;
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

/** A card from a work row has no Inbox timestamp. */
const isTimed = ({ inboxId }: ViewerInboxItem): boolean => !isFromRow(inboxId);

export function entryRow(
  { item, stage }: Entry,
  origin: Origin,
  {
    opened,
    now,
    tab,
    title: line = titleOf(item),
  }: {
    readonly opened: boolean;
    readonly now: number;
    /** The tab the row stands under, which its address keeps. */
    readonly tab?: InboxTab;
    readonly title?: string;
  },
): HTMLElement {
  const title = link("", inboxHref(tab, item.inboxId), "record-title");
  title.append(revealProse(line));
  title.dataset.focus = item.inboxId;
  if (opened) title.setAttribute("aria-current", "true");
  const ageSuffix =
    item.category === "needs-decision"
      ? " since it was asked"
      : stage === "Recorded"
        ? " since it began to wait"
        : " waiting";
  return h(
    "li",
    `work-row inbox-row${opened ? " selected" : ""}`,
    h(
      "div",
      "inbox-line",
      h("span", "", nameOf(item, " · ")),
      isTimed(item) &&
        h(
          "span",
          "",
          age(item.createdAtMs, now),
          h("span", "sr-only", ageSuffix),
        ),
    ),
    h("div", "inbox-line", title, icon("open", 18)),
    h("div", "inbox-line", place(item, origin, true), stageText(stage)),
  );
}

export function cardHead(item: ViewerInboxItem): HTMLElement {
  return h("span", "eyebrow", nameOf(item, " / "));
}

function actionLink(item: ViewerInboxItem): HTMLAnchorElement {
  if (item.inboxId.startsWith(READY_FROM_WORK))
    return link(
      "Open in Merges",
      inboxHref("merges", item.workId),
      "open-work",
    );
  const [label, section] =
    item.category === "merge-ready" ||
    item.inboxId.startsWith("merge-escalation:") ||
    item.inboxId.startsWith("pull-review:") ||
    !isTimed(item)
      ? (["Open in Merge", "merge"] as const)
      : item.category === "review-ready"
        ? (["Review in Work", "work"] as const)
        : (["Open work", "work"] as const);
  const open = link(label, relayHref(section, item.workId), "open-work");
  open.append(icon("arrow", 15));
  open.dataset.focus = "open-work";
  return open;
}

/** What the Hub reports about work that Jig gave up on, which says why. */
export function reported(
  item: ViewerInboxItem,
  { row, now }: Origin,
): HTMLElement[] {
  if (item.category === "merge-ready") return readyReason(row, now ?? Infinity);
  if (item.category !== "budget-exhausted") return [];
  const { attemptDecline } = item;
  // Why the rounds stopped says nothing of what the last one found.
  const reasons =
    kindOf(item) === "round"
      ? [
          row?.reason,
          attemptDecline && `The last round said: ${attemptDecline}`,
        ]
      : [attemptDecline ?? row?.reason ?? refusalOf(item)];
  return reasons.flatMap((reason) =>
    reason ? [h("p", "inbox-reported", revealProse(reason))] : [],
  );
}

/** The pull request itself, where a person goes on when Jig stopped. */
function pullLink(item: ViewerInboxItem, { row }: Origin): HTMLElement[] {
  if (kindOf(item) !== "round" || !row?.url) return [];
  const page = sourceLink("Open the pull request on GitHub", row.url);
  page.dataset.focus = "open-pull";
  return [h("div", "inbox-line", page)];
}

/** Where the item comes from, with a direct link to act on it when confirmed. */
export function originOf(
  item: ViewerInboxItem,
  origin: Origin,
  kept = false,
): HTMLElement[] {
  const { row } = origin;
  return [
    h("div", "inbox-line", place(item, origin), !kept && actionLink(item)),
    ...(row
      ? [
          h(
            "div",
            "inbox-record",
            icon("from", 16),
            ...recordLinks(row).map(({ text, url }) => {
              const page = sourceLink(revealProse(text), url);
              page.dataset.focus = `origin ${text}`;
              return page;
            }),
            row.title && h("strong", "", revealProse(row.title)),
          ),
        ]
      : []),
    ...pullLink(item, origin),
  ];
}

/** The same for a question that the Hub passes on: every word stands as the
 * characters it is, and none of them is a link. */
function plainEvidence(
  item: ViewerInboxItem,
  summary: HTMLElement,
): HTMLElement {
  const {
    alreadyDone,
    facts = [],
    interplay = [],
    sheet,
  } = item.decision?.framing ?? {};
  const lines = [
    ...facts.map(({ text, source }) => `${text} (${source})`),
    ...interplay.map(({ from, to, text }) => `${from} and ${to}: ${text}`),
    ...(sheet ? [`Sheet: ${sheet}`] : []),
  ];
  return h(
    "details",
    "detail-fold inbox-evidence inbox-plain",
    summary,
    lines.length > 0 &&
      h("ul", "", ...lines.map((text) => h("li", "", revealProse(text)))),
    alreadyDone && h("p", "", `Done so far: ${revealProse(alreadyDone)}`),
    h("p", "", "Asked ", timestamp(item.createdAtMs)),
  );
}

/** What an agent gave as the facts behind its question. An action's evidence
 * stands with its control, so only its age is told here. */
export function evidence(item: ViewerInboxItem): HTMLElement {
  if (!isTimed(item)) return h("p", "muted inbox-since", "Asked on GitHub");
  if (item.category !== "needs-decision")
    return h(
      "p",
      "muted inbox-since",
      "Waiting since ",
      timestamp(item.createdAtMs),
    );
  const summary = h("summary", "", "Evidence");
  summary.dataset.focus = "evidence";
  if (asksHub(item)) return plainEvidence(item, summary);
  const { alreadyDone, facts = [] } = item.decision?.framing ?? {};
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

/** What became of an answer that the Hub recorded. */
export function answerReceipt(
  { option, note, fate }: SentAnswer,
  row: ViewerRowUpdate | undefined,
): HTMLElement[] {
  if (fate.state !== "recorded") return [];
  const { attempt, recordedAtMs } = fate;
  const next =
    attempt !== undefined
      ? h(
          "p",
          "good send-step",
          icon("ready", 17),
          `Acted · Attempt ${attempt} started after your answer`,
        )
      : h(
          "p",
          "muted",
          holdsWork(option)
            ? "The work stays on hold in your name until someone releases it in Work."
            : "Waiting for the next attempt to start with your answer.",
        );
  return receipt(revealProse(option.name), recordedAtMs, row, [
    ...(note
      ? [h("p", "inbox-reported", `Your note: ${revealProse(note)}`)]
      : []),
    next,
  ]);
}

/** An address whose item left the Inbox. Where its pull request is still there,
 * what the Hub reports of it now: so a reload, or another person, learns what
 * came of an answer that somebody gave here. */
export function leftCard(row: ViewerRowUpdate | undefined): HTMLElement[] {
  const gone = notice(
    "This item is no longer in your Inbox. It was settled, or newer evidence replaced it.",
  );
  if (!row?.reason) return [gone];
  const open = link("Open work", relayHref("work", row.workId), "open-work");
  open.append(icon("arrow", 15));
  open.dataset.focus = "open-work";
  return [
    gone,
    h("p", "muted inbox-now", "Jig reports now"),
    h("p", "inbox-reported", revealProse(row.reason)),
    h("div", "inbox-line", h("span", "", recordId(row)), open),
  ];
}

/** What a person pressed here and that the Hub has recorded it, then what the
 * Hub reports about the work now. The record alone is no proof of an effect. */
export function receipt(
  press: string,
  atMs: number,
  row: ViewerRowUpdate | undefined,
  more: readonly HTMLElement[] = [],
): HTMLElement[] {
  return [
    h("h3", "", "Decision receipt"),
    h("strong", "", `You · ${press}`),
    h(
      "p",
      "good send-step",
      icon("ready", 17),
      h("span", "", "Recorded by Jig · ", timestamp(atMs)),
    ),
    ...more,
    row?.reason
      ? h(
          "div",
          "",
          h("p", "muted", "Jig reports now"),
          h("p", "inbox-reported", revealProse(row.reason)),
        )
      : h(
          "p",
          "muted",
          row
            ? "Jig reports nothing further yet."
            : "Jig no longer lists this among the open work.",
        ),
  ];
}
