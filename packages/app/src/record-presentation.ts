import type {
  ApprovalEvidence,
  ViewerApproval,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import { h, link, sourceLink, timestamp, words } from "./dom.ts";
import { highlighted } from "./highlight.ts";
import type { LiveState } from "./live-viewer.ts";
import {
  currentApproval,
  type MergeStatus,
  mergeStatus,
} from "./merge-evidence.ts";
import { checkNoteIn as noteIn } from "@jig/protocol/ready-check-note";
import { prose } from "./prose.ts";
import { type RepoIcons, repoIcon, repoName } from "./repo.ts";

export function recordId(row: ViewerRowUpdate): string {
  return (
    [
      // A forge's issue key is a bare number, which says little on its own.
      row.issueKey?.replace(/^(?=\d+$)/, "#"),
      row.prNumber === undefined ? undefined : `PR #${row.prNumber}`,
    ]
      .filter(Boolean)
      .join(" · ") || row.workId
  );
}

/** The record's pull request and issue, each with its own page when known. An
 * item that has both shows both, so neither has to be looked up. */
export function recordLinks(
  row: ViewerRowUpdate,
): readonly { text: string; url: string | undefined }[] {
  const { prNumber, issueKey, url } = row;
  const pull =
    prNumber === undefined ? row.linkedPulls?.[0] : { prNumber, url };
  const issue =
    issueKey === undefined
      ? row.linkedIssues?.[0]
      : {
          issueKey,
          url:
            prNumber === undefined
              ? url
              : row.linkedIssues?.find((link) => link.issueKey === issueKey)
                  ?.url,
        };
  const links = [
    ...(pull ? [{ text: `PR #${pull.prNumber}`, url: pull.url }] : []),
    ...(issue
      ? [
          {
            text: issue.issueKey.replace(/^(?=\d+$)/, "Issue #"),
            url: issue.url,
          },
        ]
      : []),
  ];
  return links.length ? links : [{ text: row.workId, url }];
}

/** Ranks as the Hub sends them, from 1. */
const ranks = [
  ["⇈", "Urgent"],
  ["▴", "High"],
  ["◆", "Medium"],
  ["▾", "Low"],
] as const;

/** The sign and name of a priority somebody set. A list leaves out one that is
 * unset or unknown. */
export function priorityName(priority: number | null | undefined) {
  return ranks[(priority ?? 0) - 1];
}

/** The sign and name of a priority, or its sign alone where room is short. */
export function priorityMark(
  priority: number | null | undefined,
  named = true,
): HTMLElement | undefined {
  const [glyph, label] = priorityName(priority) ?? [];
  if (!glyph || !label) return undefined;
  const sign = h("span", "", glyph);
  sign.setAttribute("aria-hidden", "true");
  const node = h(
    "span",
    `record-priority ${label.toLowerCase()}`,
    sign,
    named && ` ${label}`,
    h("span", "sr-only", named ? " priority" : `${label} priority`),
  );
  if (!named) node.title = `${label} priority`;
  return node;
}

/** The line under a title in a list: the repository, and the record's pages. */
export function recordIdentity(
  row: ViewerRowUpdate,
  icons?: RepoIcons,
): HTMLElement {
  return h(
    "div",
    "record-identity",
    repoName(row.repoId, true, icons),
    "·",
    ...recordLinks(row).map(({ text, url }) => {
      const page = sourceLink(text, url);
      // A repainted line must not take focus from its links.
      page.dataset.focus = `${row.workId} ${text}`;
      return page;
    }),
  );
}

type Blocker = NonNullable<ViewerRowUpdate["blockerKinds"]>[number];

/** The record's own state, and the blocker it already names. An attempt asked
 * to stop or hold goes on until its host confirms it or its lease ends. */
function ownState(row: ViewerRowUpdate): {
  text: string;
  style?: string;
  names?: Blocker;
} {
  const blockers = row.blockerKinds ?? [];
  if (row.state === "running") {
    if (blockers.includes("stopped"))
      return { text: "Stop requested", style: "checking", names: "stopped" };
    if (blockers.includes("hold"))
      return { text: "Hold requested", style: "checking", names: "hold" };
    return { text: "Running", style: "execution" };
  }
  if (row.state === "waiting") {
    if (blockers.includes("human-decision"))
      return {
        text: "Waiting for approval",
        style: "checking",
        names: "human-decision",
      };
    if (blockers.includes("hold"))
      return { text: "On hold", style: "blocked", names: "hold" };
  }
  if (row.state === "stopped")
    return { text: "Stopped", style: "blocked", names: "stopped" };
  return { text: row.state === "queued" ? "Offered" : words(row.state) };
}

/** Whether a host works on the record now, and nobody has asked it to end. */
export function isRunning(row: ViewerRowUpdate): boolean {
  const { names } = ownState(row);
  return row.state === "running" ? !names : names === "human-decision";
}

const steps = ["Offered", "Running", "Draft PR"] as const;
const approvalSteps = ["Offered", "Running", "Approval", "Draft PR"] as const;

/** Which step of the way to a pull request an issue is at, if the Hub says. */
function stepOf(
  row: ViewerRowUpdate,
): { readonly names: readonly string[]; readonly at: number } | undefined {
  if (row.prNumber !== undefined) return undefined;
  if (openedPulls(row).length) return { names: steps, at: steps.length };
  if (row.state === "running") return { names: steps, at: 1 };
  if (row.state === "queued") return { names: steps, at: 0 };
  return ownState(row).names === "human-decision"
    ? { names: approvalSteps, at: 2 }
    : undefined;
}

/** The pull requests that attempts opened, rather than ones a person linked. */
function openedPulls(row: ViewerRowUpdate) {
  return (row.linkedPulls ?? []).filter(
    ({ linkSource }) => linkSource === "dispatcher",
  );
}

/** The way from an offer to a draft pull request, and how far the work is. */
export function progress(row: ViewerRowUpdate): HTMLElement | undefined {
  const current = stepOf(row);
  if (!current) return undefined;
  const list = h(
    "ol",
    "steps",
    ...current.names.map((name, index) => {
      const item = h("li", index < current.at ? "done" : "", name);
      if (index === current.at) item.setAttribute("aria-current", "step");
      return item;
    }),
  );
  list.setAttribute("aria-label", "Progress");
  return h(
    "div",
    "progress",
    list,
    ...openedPulls(row).map(({ prNumber, url }) =>
      sourceLink(`Open pull request #${prNumber}`, url),
    ),
  );
}

/** A time as the Hub writes it, which is shown to the minute. */
const utcTime = /(\d{4}-\d\d-\d\dT\d\d:\d\d):\d\d(?:\.\d+)?Z/;

function localTime(minute: string): HTMLElement {
  const [year = 0, month = 1, day, hour, minutes] = minute
    .split(/\D/)
    .map(Number);
  return timestamp(Date.UTC(year, month - 1, day, hour, minutes));
}

/** The Hub's reason, with each command ready to copy and times as local ones. */
export function reasonText(reason: string): HTMLElement {
  return prose(reason, "muted reason", {
    words: (text) =>
      text
        .split(utcTime)
        .map((part, index) => (index % 2 ? localTime(part) : part)),
    code: (code) =>
      code.includes(" ")
        ? h("code", "command", ...highlighted(code, "shell"))
        : h("code", "", code),
  });
}

const mergeLabels: Record<NonNullable<MergeStatus>, string> = {
  ready: "Ready to merge",
  blocked: "Waiting",
  checking: "Checking",
};
export const readyReason = (r?: ViewerRowUpdate, t?: number) =>
  !r || (t !== undefined && mergeStatus(r, t) !== "ready") || !noteIn(r.reason)
    ? []
    : [h("p", "muted ready-reason", noteIn(r.reason))];
export const ciOf = (r?: string) => (noteIn(r) ? "Required checks" : "Checks");

function workflowLabel(row: ViewerRowUpdate): string | undefined {
  return row.trackerState ?? (row.workflowState && words(row.workflowState));
}

/** `listed` rows come from a Hub without feeds. It judges no merge, so their
 * own state says where the work is. */
export function statusBadges(
  row: ViewerRowUpdate,
  now: number,
  listed = false,
): HTMLElement {
  const merge = listed ? undefined : mergeStatus(row, now);
  const { text, style, names } = ownState(row);
  // A pull request's merge state says more than its own, and an issue's own
  // state more than its tracker's.
  const own =
    listed || (!merge && !row.driveState && row.state !== row.workflowState);
  const workflow = workflowLabel(row);
  const tags = h(
    "div",
    "badges",
    own && h("span", `tag ${style ?? ""}`.trimEnd(), text),
    workflow && h("span", "tag", workflow),
    row.driveState && h("span", "tag execution", words(row.driveState)),
    merge &&
      h(
        "span",
        `tag ${merge}`,
        merge === "blocked" && row.blockerKinds?.includes("hold")
          ? "On hold"
          : mergeLabels[merge],
      ),
  );
  const said = own
    ? names
    : merge === "blocked" && row.blockerKinds?.includes("hold")
      ? "hold"
      : undefined;
  const blockers = row.blockerKinds?.filter((kind) => kind !== said) ?? [];
  tags.append(...blockers.map((kind) => h("span", "tag blocked", words(kind))));
  return tags;
}

type PullFacts = Pick<
  ViewerRowUpdate,
  | "author"
  | "requestedReviewers"
  | "isDraft"
  | "mergeableState"
  | "ciStatus"
  | "reason"
  | "commentCount"
  | "unresolvedThreadCount"
  | "additions"
  | "deletions"
  | "changedFiles"
>;

/** `size` is left out where the size of the change already stands beside it. */
export function pullFacts(row: PullFacts, size = true): HTMLElement {
  const list = h("ul", "inline-facts");
  function fact(text: string, style = "") {
    list.append(h("li", style, text));
  }
  const counted = (value: number, one: string, many: string) =>
    `${value} ${value === 1 ? one : many}`;
  if (row.isDraft) fact("Draft");
  if (row.author) fact(`By ${row.author}`);
  if (row.requestedReviewers?.length)
    fact(`Review requested from ${row.requestedReviewers.join(", ")}`);
  if (row.mergeableState) fact(`Mergeability ${row.mergeableState}`);
  const ci = row.ciStatus === "passed" ? ciOf(row.reason) : "Checks";
  if (row.ciStatus)
    fact(`${ci} ${row.ciStatus}`, row.ciStatus === "failed" ? "bad" : "");
  if (row.commentCount !== undefined)
    fact(counted(row.commentCount, "comment", "comments"));
  if (row.unresolvedThreadCount !== undefined)
    fact(`${row.unresolvedThreadCount} unresolved`);
  if (size && row.additions !== undefined)
    fact(`+${row.additions}`, "good mono");
  if (size && row.deletions !== undefined)
    fact(`−${row.deletions}`, "bad mono");
  if (row.changedFiles !== undefined)
    fact(counted(row.changedFiles, "file", "files"));
  list.hidden = list.childElementCount === 0;
  return list;
}

/** All that `approvalSummary` says of an approval that leaves nothing to ask. */
export const approvedByForge = "Forge approved";

/** Approval has its own expiry. What the merge still waits for is the row's
 * readiness, which is shown beside it. */
function approvalFresh(
  approval: ViewerApproval,
  state: LiveState,
  committed: boolean,
): boolean {
  return (
    committed &&
    state.phase === "live" &&
    approval.observedAtMs <= state.now &&
    approval.expiresAtMs != null &&
    approval.expiresAtMs > state.now
  );
}

const jigReasons: Record<ViewerApproval["jigReason"], string> = {
  "review-witness": "Jig needs a human review of this commit",
  author: "Jig needs author approval",
  both: "Jig needs a human review and author approval",
  none: "Jig approval pending",
  unknown: "Jig approval pending",
};

export function approvalSummary(
  row: ViewerRowUpdate,
  state: LiveState,
  committed: boolean,
): HTMLElement | undefined {
  const approval = currentApproval(row);
  if (!approval) return undefined;
  if (!approvalFresh(approval, state, committed)) {
    return h(
      "p",
      "approval muted",
      "Approval evidence stale · observed ",
      timestamp(approval.observedAtMs),
    );
  }
  const facts: string[] = [];
  if (approval.forgeDecision === "approved") facts.push(approvedByForge);
  // The badge "Review needed" already says what the forge requires.
  else if (
    approval.forgeDecision !== "review-required" ||
    !row.blockerKinds?.includes("review-needed")
  )
    facts.push(
      `Forge review ${approval.forgeDecision.replace(/^review-/, "").replaceAll("-", " ")}`,
    );
  if (approval.jigRequirement === "pending")
    facts.push(jigReasons[approval.jigReason]);
  if (
    approval.approvalWait === "only-blocker" &&
    approval.blockersComplete &&
    approval.coverage === "complete"
  )
    facts.push("Only approval remains");
  else if (approval.approvalWait === "concurrent")
    facts.push("Other checks pending");
  if (approval.coverage !== "complete") facts.push("Partial approval evidence");
  return facts.length ? h("p", "approval", facts.join(" · ")) : undefined;
}

function approvalEvent(
  event: ApprovalEvidence["events"][number],
  head: string,
): HTMLLIElement {
  const sha =
    "reviewedHeadSha" in event
      ? event.reviewedHeadSha
      : "requestedHeadSha" in event
        ? event.requestedHeadSha
        : null;
  return h(
    "li",
    "",
    h("strong", "", words(event.action)),
    "reviewerId" in event ? ` · ${event.reviewerId}` : "",
    "actorId" in event ? ` · ${event.actorId}` : "",
    " · ",
    timestamp(event.occurredAtMs),
    sha && h("code", "", ` ${sha.slice(0, 12)}`),
    sha && sha !== head ? " · Earlier commit" : "",
  );
}

export function approvalTimeline(
  row: ViewerRowUpdate,
  evidence: ApprovalEvidence,
): HTMLElement {
  const approval = currentApproval(row);
  const base = approval?.target ?? row.mergeTarget;
  const panel = h("section", "detail-section", h("h3", "", "Approval history"));
  if (
    !base ||
    base.baseRef !== evidence.baseRef ||
    (approval && approval.forgeDecision !== evidence.forgeDecision)
  ) {
    panel.append(h("p", "muted", "Approval history unavailable."));
    return panel;
  }
  if (
    evidence.coverage !== "complete" ||
    evidence.historySnapshot?.complete === false
  ) {
    panel.append(h("p", "notice", "Approval history is incomplete."));
  }
  panel.append(
    evidence.events.length
      ? h(
          "ol",
          "activity",
          ...evidence.events.map((event) => approvalEvent(event, base.headSha)),
        )
      : h("p", "muted", "No recorded approval events."),
  );
  return panel;
}

export function linkedRecords(
  row: ViewerRowUpdate,
  icons?: RepoIcons,
): HTMLElement {
  const portion = h("section", "detail-section linked-records");
  if (row.linkedIssues?.length) {
    const list = h("ul", "link-list");
    for (const issue of row.linkedIssues) {
      list.append(
        h(
          "li",
          "",
          sourceLink(issue.issueKey, issue.url),
          issue.title && h("span", "", issue.title),
          h("span", "tag", words(issue.linkSource)),
          issue.workflowState && h("span", "muted", words(issue.workflowState)),
          issue.labels?.length
            ? h("p", "labels", issue.labels.join(" · "))
            : undefined,
        ),
      );
    }
    portion.append(h("h3", "", "Linked issues"), list);
  }
  if (row.linkedPulls?.length) {
    const list = h("ul", "link-list");
    for (const pull of row.linkedPulls) {
      list.append(
        h(
          "li",
          "",
          repoIcon(pull.repoId, icons),
          sourceLink(`${pull.repoId} #${pull.prNumber}`, pull.url),
          pull.title && h("span", "", pull.title),
          h("span", "tag", words(pull.linkSource)),
          h("span", "muted", words(pull.state)),
          pullFacts(pull),
          pull.labels?.length
            ? h("p", "labels", pull.labels.join(" · "))
            : undefined,
        ),
      );
    }
    portion.append(h("h3", "", "Linked pull requests"), list);
  }
  portion.hidden = portion.childElementCount === 0;
  return portion;
}

export function recordTitle(
  row: ViewerRowUpdate,
  href: string,
): HTMLAnchorElement {
  const anchor = link(row.title ?? recordId(row), href, "record-title");
  anchor.dataset.focus = row.workId;
  return anchor;
}
