// Scope: how one item of the Inbox is drawn, in its list and opened. What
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

export type Stage =
  | "Open"
  | "Answered"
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
};
type Option = ViewerDecision["framing"]["call"]["options"][number];

/** Urgency order for Inbox action items: escalated writes, waiting
 * publications, handed-off rounds/follow-ups, merge-ready, human-blocked
 * merges, then remaining exhausted work. */
export function inboxRank({ category, inboxId }: ViewerInboxItem): number {
  switch (category) {
    case "escalated-effect":
      return 0;
    case "review-ready":
      return inboxId.startsWith("pull-review:") ? 4 : 1;
    case "budget-exhausted":
      return inboxId.startsWith("refused:") ||
        inboxId.startsWith("round:") ||
        inboxId.startsWith("followup")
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

export function titleOf({ decision, summary }: ViewerInboxItem): string {
  return decision?.framing.call.question ?? summary;
}

function escalatedKind(inboxId: string, summary: string): string {
  if (inboxId.startsWith("merge-escalation:")) return "Unknown merge";
  return summary.startsWith("Agent launch ")
    ? "Unknown launch"
    : "Unknown write";
}

function exhaustedKind(inboxId: string): string {
  if (inboxId.startsWith("refused:")) return "Publication refused";
  if (inboxId.startsWith("round:")) return "Repair handed off";
  return inboxId.startsWith("followup")
    ? "Follow-up handed off"
    : "Attempts spent";
}

function reviewKind(inboxId: string, summary: string): string {
  if (!inboxId.startsWith("pull-review:")) return "Needs approval";
  if (summary.startsWith("Changes requested")) return "Changes requested";
  return summary.startsWith("Approval needed")
    ? "Approval needed"
    : "Merge needs decision";
}

function kindOf({
  decision,
  category,
  inboxId,
  summary,
}: ViewerInboxItem): string {
  switch (category) {
    case "needs-decision":
      return words(decision?.framing.class ?? "Decision");
    case "escalated-effect":
      return escalatedKind(inboxId, summary);
    case "review-ready":
      return reviewKind(inboxId, summary);
    case "merge-ready":
      return "Ready to merge";
    case "budget-exhausted":
      return exhaustedKind(inboxId);
  }
}

function reviewGuidance(inboxId: string, summary: string): string {
  if (!inboxId.startsWith("pull-review:"))
    return "Inspect the prepared changes and approve publication here, or open in Work for full details.";
  if (summary.startsWith("Changes requested"))
    return "A reviewer requested changes on this pull request and no automatic repair is running. Open it in Merge to review the feedback.";
  return summary.startsWith("Approval needed")
    ? "This pull request needs an approval on GitHub before it can merge. Open it in Merge to review and approve it."
    : "This pull request is blocked on a person’s decision before it can merge. Open it in Merge to inspect it.";
}

/** Plain-language next step for Inbox items that are not structured questions. */
export function guidanceOf({
  category,
  inboxId,
  summary,
}: ViewerInboxItem): string {
  switch (category) {
    case "escalated-effect":
      if (inboxId.startsWith("merge-escalation:"))
        return "Jig could not confirm whether this merge completed on GitHub. Open it in Merge to check GitHub and acknowledge the outcome.";
      if (summary.startsWith("Agent launch "))
        return "Jig could not confirm whether this agent stopped. Wait for its host to reconnect and verify it, or revoke the host and resolve it with the Hub’s resolve-effect command.";
      return "Jig could not confirm whether this write succeeded. Check the destination on GitHub or your tracker before resolving it with the Hub’s resolve-effect command.";
    case "review-ready":
      return reviewGuidance(inboxId, summary);
    case "merge-ready":
      return "Checks and review requirements are met for this commit. Open it in Merge to inspect the diff and merge.";
    case "budget-exhausted":
      if (inboxId.startsWith("refused:"))
        return "The Hub placed this work on hold after publication was refused. Only a person can release it. Release the hold here or open in Work.";
      if (inboxId.startsWith("round:"))
        return "Automatic repair rounds stopped for this pull request. Open it in Work to inspect the latest rounds and take over.";
      if (inboxId.startsWith("followup-manual:"))
        return "The follow-up needs a person to check what happened. Open it in Work to review the evidence.";
      if (inboxId.startsWith("followup:"))
        return "Automatic follow-up retries are exhausted. Grant another retry here or open in Work to inspect what failed.";
      return "No automatic attempts remain for this item. Grant a retry here or open in Work to review what happened.";
    case "needs-decision":
      return "Open the source to settle this one.";
  }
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
  const ageSuffix =
    item.category === "needs-decision" ? " since it was asked" : " waiting";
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
  const [label, section] =
    item.category === "merge-ready" ||
    item.inboxId.startsWith("merge-escalation:") ||
    item.inboxId.startsWith("pull-review:")
      ? (["Open in Merge", "merge"] as const)
      : item.category === "review-ready"
        ? (["Review in Work", "work"] as const)
        : (["Open work", "work"] as const);
  const open = link(label, relayHref(section, item.workId), "open-work");
  open.append(icon("arrow", 15));
  open.dataset.focus = "open-work";
  return open;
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
  const label =
    item.category === "needs-decision" ? "Asked " : "Waiting since ";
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
    h("p", "", label, timestamp(item.createdAtMs)),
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
