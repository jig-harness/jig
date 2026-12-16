/**
 * The messages a tick sends a person, one per cause. Each message opens
 * with its key line, `[jig dispatch: <key>]`, where the key names the facts
 * its suppression record is keyed by (the repository, the pull request or
 * item, and the ledger generation, exit, park, marker or record that make
 * the cause): a read of the target's comment then shows whether the
 * message arrived, and a cause whose facts change is a new message.
 *
 * A park's message is the drive's own framed decision for every parked
 * item still unanswered, and how to answer it: a comment on the pull
 * request with a line `answer <key>: …`, which the drive reads and the next
 * tick re-arms on. Every message carries the cause or the question, the
 * pull request's link and where its handoff is; the notify step adds the
 * workspaces the stage ran in, since the message goes to the repository's
 * one destination rather than to them.
 *
 * A message about a drive is structured too (`chat/channel.ts`): the
 * drive's address, the pull request's link, the commands its text names
 * that settle it and, for a park, each decision with its options, as the
 * dispatch dashboard shows them (`line-decision.ts`). Its text stays the
 * same whatever a channel renders.
 */
import { uniqueLogins } from "../../shared/forge-logins.ts";
import { createHash } from "node:crypto";
import type { NoticeDecision, NoticeFields } from "../../chat/channel.ts";
import {
  LIVENESS_READ_FAILED,
  TAKEOVER_DOCTOR_READ_FAILED,
} from "../../skills/drive-pr/scripts/lib/status/probe-stop.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { formatAddress } from "../../shared/address.ts";
import { shellQuote } from "../../shared/cli.ts";
import { decisionOf } from "./line-decision.ts";
import { isCircuitPark } from "./sources/circuit-parks.ts";
import type { DrivenPr, Notice, RepoReport, WaitingPark } from "./types.ts";

const TAG = "[jig dispatch: ";

/** The most characters one message holds; its key line always stays. */
const MAX_TEXT = 4000;

/** The line that names a message's key. */
function keyLine(key: string): string {
  return `${TAG}${key}]`;
}

/** Whether a workspace's comment carries the message whose key is `key`. */
export function carries(comment: string, key: string): boolean {
  return comment.includes(keyLine(key));
}

/** Whether a workspace's comment holds any message of the dispatcher's. */
export function holdsNotice(comment: string): boolean {
  return comment.includes(TAG);
}

/** The longest key a message carries whole; a longer one is cut and ends in a digest of all of it, so two keys stay two. */
const MAX_KEY = 200;

/** The key as the message names it: whole when short, else its start and a digest of the whole. */
function boundedKey(key: string): string {
  if (key.length <= MAX_KEY) return key;
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return `${key.slice(0, MAX_KEY - digest.length - 2)}… ${digest}`;
}

/** Text with the key line's opening broken, so quoted text never reads as a message of its own. */
function unTagged(text: string): string {
  return text.replaceAll(TAG, "[jig dispatch - ");
}

/** The most of a workspace's path a message shows; the notify step names the workspace whole. */
const MAX_WORKSPACE = 1000;

/**
 * A workspace as a key names it. A plain path stands as itself; one the key
 * line cannot carry (a control or line-separator character, the key line's
 * opening, or a start that reads as the quoted form) is written quoted with
 * those characters escaped. The quoted form starts with a quote and a plain
 * one never does, and escaping doubles every backslash, so no two paths
 * share a key.
 */
function workspaceKey(workspace: string): string {
  const plain =
    !workspace.startsWith('"') &&
    !workspace.includes(TAG) &&
    !/[\p{Cc}\u2028\u2029]/u.test(workspace);
  if (plain) return workspace;
  return JSON.stringify(workspace).replace(
    /[\p{Cc}\u2028\u2029[]/gu,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * A workspace as a message shows it: the path itself when it is short and
 * cannot be read as a key line, otherwise its start and end with the key
 * line's opening broken, marked as shortened. One bound for every message
 * that names a workspace, so no notice grows with the path.
 */
export function workspaceLabel(workspace: string): string {
  const cut =
    workspace.length > MAX_WORKSPACE
      ? `${workspace.slice(0, 100)}…${workspace.slice(workspace.length - (MAX_WORKSPACE - 101))}`
      : workspace;
  const safe = unTagged(cut);
  return safe === workspace ? workspace : `${safe} (shortened)`;
}

/** A message: its key, reserved priority lines, bounded detail, and its uncut tail. */
function notice(
  fullKey: string,
  lines: string[],
  tail: string[] = [],
  priority: string[] = [],
): Notice {
  const key = boundedKey(fullKey);
  const head = keyLine(key);
  const body = unTagged(lines.join("\n"));
  const start =
    priority.length === 0 ? "" : `\n${unTagged(priority.join("\n"))}`;
  const end = tail.length === 0 ? "" : `\n${unTagged(tail.join("\n"))}`;
  const room = MAX_TEXT - head.length - start.length - 1 - end.length;
  return {
    key,
    text: `${head}${start}\n${body.length > room ? `${body.slice(0, Math.max(0, room - 1))}…` : body}${end}`,
  };
}

function compact(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

/** Disputes stay ahead of large decisions, within a fixed part of the message budget. */
function disputeSummary(waiting: readonly WaitingPark[]): string[] {
  const disputed = waiting.filter((p) => (p.disputed ?? []).length > 0);
  if (disputed.length === 0) return [];
  const lines = ["Disputed answers: these people must settle the decisions."];
  let shown = 0;
  for (const park of disputed) {
    const answers = park.disputed ?? [];
    const people = answers
      .slice(0, 2)
      .map(
        (a) =>
          `@${compact(a.author, 40)}: ${a.choice === undefined ? `free answer: ${compact(a.body, 60)}` : `chose ${compact(a.choice.option, 60)}${a.choice.note === undefined ? "" : `; note: ${compact(a.choice.note, 40)}`}`}`,
      );
    const line = `${compact(park.key, 80)} — ${people.join("; ")}${answers.length > 2 ? `; ${answers.length - 2} more answers on the pull request` : ""}`;
    // Leave room for the count of omitted decisions and its link to the full record.
    if (lines.join("\n").length + line.length + 1 > 900) break;
    lines.push(line);
    shown += 1;
  }
  if (shown < disputed.length)
    lines.push(
      `${disputed.length - shown} more disputed decisions; read their answers on the pull request.`,
    );
  return lines;
}

/** The ledger generation a drive's evidence carries. */
function generation(pr: DrivenPr): string {
  return String(pr.evidence.generation ?? "unknown");
}

/** Reserve recipient names independently of decision text, with a link for overflow. */
function recipientLines(pr: DrivenPr): string[] {
  const people = uniqueLogins(
    (pr.waiting ?? []).flatMap((p) =>
      p.person === undefined ? [] : [p.person],
    ),
  );
  if (people.length === 0) return [];
  const shown: string[] = [];
  let length = 0;
  for (const person of people) {
    if (length + person.length + 3 > 1000) break;
    shown.push(`@${person}`);
    length += person.length + 3;
  }
  const omitted = people.length - shown.length;
  return [
    `Recipients: ${shown.join(", ")}${omitted ? `; ${omitted} more in the drive's ledger` : ""}`,
  ];
}

/** A drive's address on the line, `drive@owner/name#<n>`. */
function driveAddress(slug: string, pr: { number: number }): string {
  return formatAddress({
    station: "drive",
    repo: slug,
    key: String(pr.number),
  });
}

/** What a message about a drive carries beside its text: the drive's address, the pull request's link, and the commands `acts` its text names. */
function driveFields(
  slug: string,
  pr: { number: number; url: string },
  acts: string[] = [],
): NoticeFields {
  return {
    address: driveAddress(slug, pr),
    links: { pullRequest: pr.url },
    ...(acts.length === 0 ? {} : { acts }),
  };
}

/** A parked decision as a message carries it: the fields the dashboard shows of it. */
function noticeDecision(park: WaitingPark): NoticeDecision {
  const shown = decisionOf(park);
  return {
    key: shown.key,
    ...(shown.digest === undefined ? {} : { digest: shown.digest }),
    question: shown.question,
    recommendation: shown.recommendation,
    options: (shown.options ?? []).map((o) => ({
      name: o.name,
      changes: o.changes,
      costs: o.costs,
      recommended: o.recommended,
    })),
  };
}

/** A drive parked with decisions unanswered: the framed decisions, and how to answer them, and the conflict with its base its re-drive left. */
export function parkNotice(slug: string, pr: DrivenPr): Notice {
  const waiting = pr.waiting ?? [];
  return {
    ...parkText(slug, pr),
    ...driveFields(slug, pr),
    ...(waiting.length === 0 ? {} : { decisions: waiting.map(noticeDecision) }),
  };
}

/** What a park's notice says of its pull request's conflict with its base. */
function parkConflict(
  pr: DrivenPr,
  waiting: readonly WaitingPark[],
): { key: string; lines: string[] } {
  const { headSha, mergeable, prioritiesPark } = pr.evidence;
  if (prioritiesPark === true)
    return {
      key: `, priorities hold ${headSha ?? "unknown"}`,
      lines: [`It conflicts with its base and is ${pr.why}.`, ""],
    };
  if (mergeable !== "CONFLICTING") return { key: "", lines: [] };
  const circuit = waiting.find((p) => isCircuitPark(p.key));
  return {
    key: `, conflicting head ${headSha ?? "unknown"}`,
    lines: [
      circuit === undefined
        ? `It also conflicts with its base, which the dispatcher's re-drive did not resolve: ${pr.why}. Merge its base in, or settle the conflict on the pull request if it needs a decision (see the drive's handoff).`
        : `It also conflicts with its base. Nothing re-drives it while the ${circuit.key} park waits: the drive settles the conflict once a person answers that park, or a person merges its base in.`,
      "",
    ],
  };
}

/** A park's key and text. */
function parkText(slug: string, pr: DrivenPr): Notice {
  const waiting = pr.waiting ?? [];
  const keys = waiting.map((p) => `${p.kind} ${p.key}`).join(", ");
  const disputes = waiting
    .flatMap((p) =>
      (p.disputed ?? []).map(
        (a) =>
          `${p.key}:${a.author}:${a.at}:${a.url}:${a.bodyHash ?? createHash("sha256").update(a.body).digest("hex")}`,
      ),
    )
    .sort((a, b) => a.localeCompare(b));
  const disputeKey =
    disputes.length === 0
      ? ""
      : `, disputed ${createHash("sha256").update(disputes.join("\n")).digest("hex").slice(0, 16)}`;
  const stale = waiting
    .flatMap((p) =>
      (p.stale ?? []).map(
        (a) =>
          `${p.key}:${a.author}:${a.at}:${a.digest}:${a.bodyHash ?? a.body}`,
      ),
    )
    .sort((a, b) => a.localeCompare(b));
  const staleKey =
    stale.length === 0
      ? ""
      : `, stale ${createHash("sha256").update(stale.join("\n")).digest("hex").slice(0, 16)}`;
  const rearmRefusal =
    pr.evidence.rearm === true
      ? `, refused rearm request ${String(pr.evidence.rearmRequestId ?? "unknown")}`
      : "";
  const conflict = parkConflict(pr, waiting);
  return notice(
    `${slug} PR #${pr.number} parked, ledger generation ${generation(pr)}: ${keys}${disputeKey}${staleKey}${rearmRefusal}${conflict.key}`,
    [
      `PR #${pr.number} (${pr.title}) is parked: ${waiting.length === 1 ? "one decision waits" : `${waiting.length} decisions wait`} for a person.`,
      ...(pr.evidence.rearm === true ? [`${pr.why}.`] : []),
      "",
      ...conflict.lines,
      ...waiting.flatMap((p) => [
        ...(p.person === undefined ? [] : [`Waiting on @${p.person}:`]),
        ...((p.disputed ?? []).length === 0
          ? []
          : [
              "Disputed: these people's latest answers disagree; they must settle the decision.",
              ...(p.disputed ?? []).map(
                (a) =>
                  `@${a.author}: ${a.choice === undefined ? `free answer: ${a.body.slice(0, 500)}${a.body.length > 500 ? "…" : ""}` : `chose ${a.choice.option}`}${a.choice?.note === undefined ? "" : `; note: ${a.choice.note}`} — ${a.url}`,
              ),
            ]),
        ...p.lines,
        "",
      ]),
    ],
    [
      ...recipientLines(pr),
      "Answer each on the pull request, in a comment with a line `answer <key>: …` (or on its thread). Once every one is answered, the next tick re-arms the drive. A decision above that is cut off is framed in full in the drive's ledger comment on the pull request.",
      pr.url,
    ],
    [
      ...(stale.length === 0
        ? []
        : [
            "Stale answers name an earlier decision framing and do not settle the park. Copy a current answer line with its digest from the ledger below.",
          ]),
      ...disputeSummary(waiting),
    ],
  );
}

/** A person's rearm request expired before the dispatcher could deliver it. */
export function rearmFailureNotice(
  slug: string,
  pr: DrivenPr,
  reason: string,
): Notice {
  return notice(
    `${slug} PR #${pr.number} undelivered rearm request ${String(pr.evidence.rearmRequestId)}`,
    [
      `PR #${pr.number} (${pr.title}): the rearm request could not be delivered. ${reason}.`,
      "Inspect the stopped drive and its checkout before requesting another rearm.",
      pr.url,
    ],
  );
}

/** A steward proposal to re-run a converged pull request's failed checks that host or repository policy leaves to a person. */
export function rerunChecksNotice(
  slug: string,
  pr: DrivenPr,
  run: string,
): Notice {
  return notice(`${slug} PR #${pr.number} rerun-checks run ${run}`, [
    `PR #${pr.number} (${pr.title}): the steward proposed re-running the failed jobs of workflow run ${run} once, and host or repository policy leaves that to a person.`,
    "Re-run the failed jobs if the failure is not the change's, or leave the pull request to its author.",
    pr.url,
  ]);
}

/** A proposed release rerun that host or repository policy leaves to a person. */
export function releaseRerunChecksNotice(
  slug: string,
  target: string,
  item: string,
  run: string,
): Notice {
  return notice(`${slug} ${target} rerun-checks run ${run}`, [
    `${target}: the steward proposed re-running the failed jobs of workflow run ${run} once. Host or repository policy leaves the decision to a person.`,
    `See release tracker item ${item}.`,
  ]);
}

/** The dispatcher cannot finish a delegated merge without a person. `need` names the kind of attention and the head it arose on, so one delivered need never suppresses another. */
export function mergeNeedNotice(
  slug: string,
  pr: number,
  url: string,
  reason: string,
  need: string,
): Notice {
  return notice(`${slug} PR #${pr} delegated merge needs attention: ${need}`, [
    `PR #${pr} waits for a person. ${reason}`,
    url,
  ]);
}

/**
 * The host-level form: an unfinished verification pauses every
 * repository's delegated merges, not only the one it arose in, so its need
 * has one identity wherever the tick tells it. The key carries `host`, not
 * the originating repository, and a delivery at any repository suppresses
 * it at the others.
 */
export function hostMergeNeedNotice(
  slug: string,
  pr: number,
  url: string,
  reason: string,
  need: string,
): Notice {
  return notice(
    `host delegated merge needs attention: ${need} in ${slug} PR #${pr}`,
    [`PR #${pr} of ${slug} waits for a person. ${reason}`, url],
  );
}

/** A drive stopped on an exit only a person settles, or with no exit at all. */
export function stopNotice(slug: string, pr: DrivenPr): Notice {
  if (
    typeof pr.evidence.probeReason === "string" &&
    (pr.evidence.probeState === LIVENESS_READ_FAILED ||
      pr.evidence.probeState === TAKEOVER_DOCTOR_READ_FAILED)
  )
    return driveReadStopNotice(slug, pr, pr.evidence.probeReason);
  if (typeof pr.evidence.rearmFailure === "string")
    return rearmFailureNotice(slug, pr, pr.evidence.rearmFailure);
  if (typeof pr.evidence.usageRefusal === "string")
    return {
      ...usageRefusalNotice(slug, pr),
      ...driveFields(slug, pr, [`/jig:drive-pr ${pr.number}`]),
    };
  if (pr.class === "silent")
    return { ...silentText(slug, pr), ...driveFields(slug, pr) };
  if (typeof pr.evidence.failedTakeover === "string")
    return { ...failedTakeoverNotice(slug, pr), ...driveFields(slug, pr) };
  if (typeof pr.evidence.failedRearm === "string")
    return failedRearmNotice(slug, pr);
  if (typeof pr.evidence.reviewerFailureHead === "string")
    return {
      ...notice(
        `${slug} PR #${pr.number} reviewer failed on ${pr.evidence.reviewerFailureHead}`,
        [
          `PR #${pr.number} (${pr.title}): ${pr.why}.`,
          pr.evidence.reviewerGaveUp === true
            ? "The reviewer will not retry by itself: re-run its check on this commit (GitHub's Re-run sends it the rerequest action) or push a new commit. The dispatcher re-arms when that review appears or the head changes."
            : "Restore the reviewer and request a review of this commit. The dispatcher re-arms when that review appears or the head changes.",
          pr.url,
        ],
      ),
      ...driveFields(slug, pr),
    };
  return {
    ...stopText(slug, pr),
    ...driveFields(slug, pr, reviewerStop(pr) ? [] : stopRearmActs(slug, pr)),
  };
}

/** Whether a stop is a reviewer stop whose re-arm on the same head stops the same way. */
function reviewerStop(pr: DrivenPr): boolean {
  return (
    typeof pr.evidence.notSettledHead !== "string" &&
    (pr.evidence.exit === DRIVE_EXIT.REVIEW_SKIPPED ||
      pr.evidence.exit === DRIVE_EXIT.REVIEWER_FAILED)
  );
}

/** The re-arm commands a stop notice names in its text and its acts. */
function stopRearmActs(slug: string, pr: DrivenPr): string[] {
  return [
    `/jig:drive-pr ${pr.number}`,
    // The text offers `jig send … rearm` where dispatch labels are enabled, which a drive whose labels were read shows.
    ...(pr.labels === undefined
      ? []
      : [`jig send ${driveAddress(slug, pr)} rearm`]),
  ];
}

/**
 * A re-arm or takeover the dispatcher holds back because a workspace joined
 * to the pull request has terminals whose agents the runtime cannot report:
 * it cannot tell whether a session still works there, so a person settles
 * it. Keyed by the ledger generation, so it is sent once per stop.
 */
export function unreportedNotice(
  slug: string,
  pr: DrivenPr,
  wanted: string,
  workspace: string,
  reason: string,
): Notice {
  const shown = workspaceLabel(workspace);
  return {
    ...notice(
      `${slug} PR #${pr.number} workspace ${workspaceKey(workspace)} unreportable, ledger generation ${generation(pr)}`,
      [
        `PR #${pr.number} (${compact(pr.title, 120)}): the dispatcher would act on it (${compact(wanted, 200)}), but ${compact(reason, 300)}, so it cannot tell whether a session still works on it and starts nothing.`,
      ],
      [
        `Check what holds ${shown} and its terminals: close the ones that run no agent, or settle the one the runtime could not read, and the next tick acts on it; or run \`/jig:drive-pr ${pr.number}\` there yourself, or stop it.`,
        pr.url,
      ],
    ),
    ...driveFields(slug, pr, [`/jig:drive-pr ${pr.number}`]),
  };
}

/**
 * A merged pull request's follow-up the dispatcher holds back because a
 * workspace joined to it has terminals whose agents the runtime cannot
 * report: an idle shell or an editor reads the same as an agent it cannot
 * see, so a person settles it. Keyed by the workspace, so it is sent once
 * per workspace that holds it.
 */
export function followupUnreportedNotice(
  slug: string,
  pr: { number: number; url: string },
  command: string,
  workspace: string,
  reason: string,
  replay = false,
): Notice {
  const shown = workspaceLabel(workspace);
  // A replay is the dispatcher's own pending claim: a manual follow-up run
  // cannot take that claim over, so it only asks for the terminals to be settled.
  const remedy = replay
    ? `Close the terminals in ${shown} that run no agent (an idle shell, an editor), and the next tick replays the pending follow-up under its existing claim, once the claim, hold label, account and deadline allow it. Or answer the need with \`jig send\` to ignore them.`
    : `Close the terminals in ${shown} that run no agent (an idle shell, an editor), and the next tick starts the follow-up; or run \`${command} ${pr.number}\` there yourself; or answer the need with \`jig send\` to ignore them.`;
  return notice(
    `${slug} PR #${pr.number} follow-up waits on workspace ${workspaceKey(workspace)} unreportable`,
    [
      `The follow-up of merged PR #${pr.number} waits: ${compact(reason, 300)}, so the dispatcher cannot tell whether an agent still works there and starts nothing.`,
    ],
    [remedy, pr.url],
  );
}

/**
 * A stopped-pickup need carrying that a terminal the runtime cannot report
 * sits in a workspace joined to the item: its text says an agent may already
 * work there, and its key names the workspace so a change of workspace is
 * delivered again.
 */
export function withUnreported(
  n: Notice,
  workspace: string,
  reason: string,
): Notice {
  const key = boundedKey(`${n.key} unreportable in ${workspaceKey(workspace)}`);
  const head = keyLine(key);
  const rest = n.text.slice(keyLine(n.key).length + 1);
  const shown = workspaceLabel(workspace);
  const fits = (note: string): boolean =>
    head.length + note.length + rest.length + 2 <= MAX_TEXT;
  const full = unTagged(
    `Note: ${compact(reason, 300)}, so an agent may already work in ${shown}; check it before picking the item up again.`,
  );
  // A long reason gives way to the short note before any of the original is cut.
  const short = unTagged(
    `Note: a terminal in ${shown} could not be read; an agent may already work there.`,
  );
  const least = unTagged(`Note: an agent may already work in ${shown}.`);
  const extra = [full, short, least].find(fits) ?? least;
  const room = MAX_TEXT - head.length - extra.length - 2;
  if (rest.length <= room)
    return { ...n, key, text: `${head}\n${extra}\n${rest}` };
  // What cannot fit loses its middle: its opening names the cause and the
  // question, its end carries the instruction and the link. The note says
  // so, since the question may sit in the cut part.
  const note = `${extra} The original notice is shortened and its question may be cut; run \`jig ask --waiting\` to list what waits on a person and find the full question, or read the launch's closing report.`;
  const left = MAX_TEXT - head.length - note.length - 3;
  const keepStart = Math.ceil(left / 2);
  const keepEnd = Math.max(0, left - keepStart);
  const body = `${rest.slice(0, keepStart)}…${rest.slice(rest.length - keepEnd)}`;
  return { ...n, key, text: `${head}\n${note}\n${body}` };
}

/** A rearm refused before launch because this host's lock could not be read. */
export function rearmLockNotice(
  slug: string,
  pr: DrivenPr,
  heartbeat: string,
  reason: string,
): Notice {
  return {
    ...notice(
      `${slug} PR #${pr.number} rearm lock unreadable, generation ${generation(pr)}, heartbeat ${heartbeat}`,
      [
        `PR #${pr.number} (${pr.title}): ${reason}.`,
        "Investigate the drive-lock read on the host where rearm was refused. Retry rearm once that read succeeds.",
      ],
      [pr.url],
    ),
    ...driveFields(slug, pr),
  };
}

/** A silent drive's key and text: its heartbeat expired and its end cannot be confirmed. */
function silentText(slug: string, pr: DrivenPr): Notice {
  return notice(
    `${slug} PR #${pr.number} silent, ledger generation ${generation(pr)}, started ${String(pr.evidence.started ?? "unknown")}`,
    [
      `PR #${pr.number} (${pr.title}): its drive heartbeat expired and its termination cannot be confirmed. ${pr.why}.`,
      "Inspect the driver and any surviving pass before re-arming it. Read the drive handoff in its workspace.",
      pr.url,
    ],
  );
}

/** A read failure whose remedy starts on the host that can repeat the read. */
function driveReadStopNotice(
  slug: string,
  pr: DrivenPr,
  reason: string,
): Notice {
  const pass = pr.evidence.probeState === LIVENESS_READ_FAILED;
  const doctor = `drives.ts --doctor --pr ${pr.number}`;
  const rearm = `jig send ${driveAddress(slug, pr)} rearm`;
  return {
    ...notice(
      `${slug} PR #${pr.number} drive read failed, ledger generation ${generation(pr)}, heartbeat ${String(pr.evidence.heartbeat ?? "unknown")}`,
      [
        `PR #${pr.number} (${pr.title}): ${reason}`,
        pass
          ? `Run \`${doctor}\` on the original host and recheck the processes it names. When the scan is clear, re-arm there${pr.labels === undefined ? "" : ` with \`${rearm}\``}.`
          : `Run \`${doctor}\` on the original host. Retry the takeover once the doctor can read the holder and admits recovery.`,
        pr.url,
      ],
    ),
    ...driveFields(slug, pr, [doctor]),
  };
}

/** How a reviewer stop's notice says to get the review, or the handoff for any other stop. */
function stopNextText(slug: string, pr: DrivenPr, exit: unknown): string {
  if (exit === DRIVE_EXIT.REVIEW_SKIPPED)
    return `The reviewer skipped this head: re-run its check on this commit (GitHub's Re-run sends it the rerequest action) or push a new commit. The dispatcher does not re-arm a review-skipped stop by itself: once that review appears or the head changes, re-arm the drive from its workspace (read \`.context/pr-drive-${pr.number}.md\` there, then run \`/jig:drive-pr ${pr.number}\`), or stop it.`;
  if (exit === DRIVE_EXIT.REVIEWER_FAILED)
    return `The reviewer's check on this head failed or did not complete: re-run its check on this commit (GitHub's Re-run sends it the rerequest action) or push a new commit. The dispatcher does not re-arm this stop by itself: once that review appears or the head changes, re-arm the drive from its workspace (read \`.context/pr-drive-${pr.number}.md\` there, then run \`/jig:drive-pr ${pr.number}\`), or stop it.`;
  return `Read the drive's handoff, \`.context/pr-drive-${pr.number}.md\` in the workspace that drove it (named below while it is open), then run \`/jig:drive-pr ${pr.number}\` there to re-arm it, or stop it. Where dispatch labels are enabled, you can instead use \`jig send drive@${slug}#${pr.number} rearm\`.`;
}

/** A stopped drive's key and text. */
function stopText(slug: string, pr: DrivenPr): Notice {
  const head = pr.evidence.notSettledHead;
  const exit =
    typeof head === "string" ? DRIVE_EXIT.NOT_SETTLED : pr.evidence.exit;
  const stop =
    exit === null || exit === undefined ? "with no exit" : `${String(exit)}`;
  const next = stopNextText(slug, pr, exit);
  return notice(
    typeof head === "string"
      ? `${slug} PR #${pr.number} stopped ${stop}, head ${head || "(unread)"}`
      : `${slug} PR #${pr.number} stopped ${stop}, ledger generation ${generation(pr)}`,
    [
      typeof pr.evidence.probeReason === "string"
        ? `PR #${pr.number} (${pr.title}): ${pr.why}.`
        : `PR #${pr.number} (${pr.title}): its drive stopped ${stop}, which only a person settles. ${pr.why}.`,
      next,
      pr.url,
    ],
  );
}

/**
 * A drive launch `drive.ts` refused as a usage error on the ledger facts it
 * still shows (`settleUsageRefusals`), keyed by its launch record, so it is
 * sent once: a launch on new facts is a new record.
 */
function usageRefusalNotice(slug: string, pr: DrivenPr): Notice {
  const record = String(pr.evidence.usageRefusal);
  return notice(
    `${slug} PR #${pr.number} drive refused its command line, launch record ${record}`,
    [
      `PR #${pr.number} (${pr.title}): drive.ts refused the command line launch record ${record} gave it, on the drive ledger as it still is, so the dispatcher does not launch it again until the ledger moves. drive.ts said: ${String(pr.evidence.usageMessage)}`,
      `Settle what it names, then run \`/jig:drive-pr ${pr.number}\` in the workspace that drove it (named below while it is open) to re-arm it, or stop it.`,
      pr.url,
    ],
  );
}

/**
 * A silent drive whose takeovers kept failing on the ledger facts it still
 * shows (`repeated-ends.ts`), keyed by those facts, so it is sent once until
 * the ledger moves.
 */
function failedTakeoverNotice(slug: string, pr: DrivenPr): Notice {
  const e = pr.evidence;
  return notice(
    `${slug} PR #${pr.number} takeovers failed, ledger generation ${generation(pr)}, heartbeat ${String(e.heartbeat ?? "unknown")}`,
    [
      `PR #${pr.number} (${pr.title}): ${String(e.failedTakeovers)} takeovers of its silent driver in a row ended without moving its drive ledger, the last ${String(e.takeoverExit)} (launch record ${String(e.failedTakeover)}), so the dispatcher does not take it over again until the ledger moves. ${pr.why}.`,
      `Read the takeover's output and the drive's handoff, \`.context/pr-drive-${pr.number}.md\` in the workspace that drove it (named below while it is open), settle the driver, then run \`/jig:drive-pr ${pr.number}\` there to re-arm it, or stop it.`,
      pr.url,
    ],
  );
}

/**
 * A re-arm that failed without moving its ledger (`failed-rearms.ts`), keyed
 * by its exit, the ledger generation and both heads, so it is sent once
 * until one of them changes. A pull request behind its branch names both
 * commits and the recovery.
 */
function failedRearmNotice(slug: string, pr: DrivenPr): Notice {
  const e = pr.evidence;
  const prHead = String(e.prHead);
  const branch = String(e.branchHead);
  const cause =
    prHead === branch
      ? [
          `PR #${pr.number} (${pr.title}): its re-arm ended ${String(e.rearmExit)} without moving its drive ledger, so the dispatcher does not start it again until the pull request's head, its branch's head or the ledger's generation changes. ${pr.why}.`,
          `Read the re-arm's output and the drive's handoff, \`.context/pr-drive-${pr.number}.md\` in the workspace that drove it (named below while it is open), settle what stopped it, then run \`/jig:drive-pr ${pr.number}\` there to re-arm it.`,
        ]
      : [
          `PR #${pr.number} (${pr.title}) is behind its branch '${pr.head}': the pull request's head is ${prHead}, the branch's head is ${branch}. Each re-arm stops ${String(e.rearmExit)}, as the drive's attach refuses a pull request whose head is not its branch's. ${pr.why}.`,
          "Close and reopen the pull request: the forge then takes the branch's head, and the next tick re-arms the drive.",
        ];
  return {
    ...notice(
      `${slug} PR #${pr.number} re-arm failed ${String(e.rearmExit)}, ledger generation ${generation(pr)}, PR head ${prHead}, branch head ${branch}`,
      [...cause, pr.url],
    ),
    ...driveFields(
      slug,
      pr,
      prHead === branch ? [`/jig:drive-pr ${pr.number}`] : [],
    ),
  };
}

/**
 * A pull request that entered Ready to merge, merge now or approve first:
 * the repository, its number and its lane, no text a record holds. Keyed by
 * the pull request and the head the drive verified, so it is sent once per
 * head: a move between the lanes, or a re-entry at the same head, sends
 * nothing more.
 */
export function readyNotice(
  slug: string,
  card: {
    number: number;
    url: string;
    head: string;
    lane: "merge-now" | "approve-first";
    requested: string[];
  },
): Notice {
  const line =
    card.lane === "merge-now"
      ? `Ready to merge in ${slug}: PR #${card.number}. Its merge command, pinned to the verified head, is in \`jig ask drive@${slug}#${card.number}\`.`
      : `Ready to merge in ${slug} once approved: PR #${card.number}. An approval is still required${card.requested.length === 0 ? ", and nobody is asked" : ""}; the repository's other protection rules are not read.`;
  return {
    ...notice(
      `${slug} PR #${card.number} ready at ${card.head}`,
      [line],
      [card.url],
    ),
    ...driveFields(
      slug,
      card,
      card.lane === "merge-now" ? [`jig ask ${driveAddress(slug, card)}`] : [],
    ),
  };
}

/** A follow-up the tick started that failed, stopped on a question for a person (`question`), or whose record and outcome are gone. */
export function followupFailedNotice(
  slug: string,
  pr: { number: number; url: string },
  marker: number,
  why: string,
  question: string | null = null,
): Notice {
  return notice(`${slug} PR #${pr.number} follow-up failed, marker ${marker}`, [
    question === null
      ? `The follow-up of merged PR #${pr.number} failed: ${why}.`
      : `The follow-up of merged PR #${pr.number} stopped on a question for a person: ${question}`,
    "Delete its marker comment on the pull request: the marker holds the claim, so a run by hand stops behind it. Then run the follow-up by hand, or leave it for the next tick to start again. The tick never starts it again by itself.",
    pr.url,
  ]);
}

/** A follow-up claim that went stale after the tick released an earlier one on the pull request: a person settles it. */
export function staleClaimNotice(
  slug: string,
  pr: { number: number; url: string },
  claim: {
    marker: number;
    claimant: string;
    age: string;
    manual: boolean;
    earlier: { marker: number; claimant: string; releasedAt: string | null };
  },
): Notice {
  const { earlier } = claim;
  const when = earlier.releasedAt === null ? "" : ` at ${earlier.releasedAt}`;
  return notice(
    `${slug} PR #${pr.number} follow-up claim stale, marker ${claim.marker}`,
    [
      `The follow-up of merged PR #${pr.number} is held by a claim nobody is finishing: ${claim.claimant} claimed it ${claim.age} ago (marker comment ${claim.marker}), has not marked it done, and no session is joined to it.`,
      `The tick released an earlier stale claim on it once (marker comment ${earlier.marker}, ${earlier.claimant}'s)${when}, and does not release a second.`,
      claim.manual
        ? `Mark the marker done when that run succeeded (\`jig dispatch marker done ${pr.number} --comment ${claim.marker}\`), or delete it to have the follow-up start again.`
        : "Have the originating host record that run's result through jig dispatch result with its record and token, or delete the marker comment to have the follow-up start again.",
      pr.url,
    ],
  );
}

/** A pending launch record no tick will launch again (`stuck-launches.ts`): a person checks for a session it started, then clears it. */
export function stuckNotice(
  slug: string,
  stuck: {
    target: string;
    action: string;
    record: string;
    account: string;
    workspace: string | null;
    marker: number | null;
    url: string | null;
    why: string;
  },
): Notice {
  const where =
    stuck.workspace === null ? "" : ` in its workspace (${stuck.workspace})`;
  return notice(
    `${slug} ${stuck.target} launch record ${stuck.record} stuck pending`,
    [
      `${stuck.target}: the ${stuck.action} launch record ${stuck.record} is pending and no tick launches it again: ${stuck.why}. It holds its stage and a slot of account ${stuck.account} until a person clears it.`,
      `Look for a session it started${where}; once none runs for it, run \`jig dispatch clear ${stuck.record}\`.`,
      ...(stuck.marker === null
        ? []
        : [
            `Its follow-up marker (comment ${stuck.marker}) stays on the pull request, and once the record is cleared it reads as a failed follow-up: delete the marker to have the follow-up start again.`,
          ]),
      ...(stuck.url === null ? [] : [stuck.url]),
    ],
  );
}

/** A drive a launch nobody can show running still holds (`stranded-holds.ts`), keyed by what holds it, so it is sent once for that hold. */
export function strandedHoldNotice(
  slug: string,
  pr: DrivenPr,
  hold: {
    key: string;
    holder: string;
    /** What the hold costs, after "holds its drive". */
    cost: string;
    why: string;
    heldSince: string;
    settle: string;
    acts: string[];
  },
): Notice {
  return {
    ...notice(`${slug} PR #${pr.number} held by ${hold.key}`, [
      `PR #${pr.number} (${pr.title}): ${hold.holder} holds its drive, ${hold.cost}: ${hold.why}. It has held the drive since ${hold.heldSince}.`,
      hold.settle,
      pr.url,
    ]),
    ...driveFields(slug, pr, hold.acts),
  };
}

/** A pickup a launch nobody can show running still holds (`stranded-pickups.ts`), keyed by what holds it, so it is sent once for that hold. */
export function strandedPickupNotice(
  slug: string,
  target: string,
  hold: {
    record: string;
    /** What it holds, after "holds": the item, or the batch's members. */
    holds: string;
    account: string;
    why: string;
    heldSince: string;
    settle: string;
    acts: string[];
  },
): Notice {
  return {
    ...notice(`${slug} ${target} held by launch record ${hold.record}`, [
      `${target}: the pickup launch record ${hold.record} holds ${hold.holds} and a launch slot of account ${hold.account}, and whether its process runs is unknown: ${hold.why}. It has held it since ${hold.heldSince}.`,
      hold.settle,
    ]),
    address: formatAddress({ station: "pickup", repo: slug, key: target }),
    ...(hold.acts.length === 0 ? {} : { acts: hold.acts }),
  };
}

/** A cause a pickup raises (a stalled pickup, a double claim, a session waiting), in the plan's own words. */
export function pickupNotice(
  slug: string,
  key: string,
  reason: string,
): Notice {
  return notice(`${slug} ${key}`, [`${slug}: ${reason}.`]);
}

/** The words every busy-holder key carries after its repository and target, so a suppression record can be told for one. */
export const HOLDER_KEY_MARK = " branch held by busy checkout ";

/**
 * A launch refused because a checkout the runtime does not list holds its
 * branch and is in use: where that checkout is, what keeps it busy, and how
 * a person frees the branch. Keyed by the target, the branch and the
 * checkout's path, so it is sent once per holder whatever its reasons.
 */
export function holderNotice(
  slug: string,
  busy: {
    target: string;
    stage: string;
    path: string;
    branch: string;
    reasons: string[];
    collision?: boolean;
    url: string | null;
  },
): Notice {
  return notice(
    `${slug} ${busy.target}${HOLDER_KEY_MARK}${busy.branch} at ${busy.path}`,
    busy.collision
      ? [
          `${busy.target}: an existing entry occupies ${busy.path}, the workspace path for ${busy.branch}. Jig could not prune it: ${busy.reasons.join("; ")}.`,
          "Inspect the path and preserve any work there before moving or removing the entry.",
        ]
      : [
          `${busy.target}: the ${busy.stage} cannot open a workspace on ${busy.branch}, because the checkout at ${busy.path}, which the workspace runtime does not list, has that branch checked out and is in use: ${busy.reasons.join("; ")}.`,
          `Once nothing keeps it busy, the next tick detaches it at its commit and opens the workspace. To free the branch yourself, finish or save the work there (commit and push it, or discard it) and end what runs in it, then run \`git -C ${shellQuote(busy.path)} switch --detach\`, or remove it with \`git worktree remove ${shellQuote(busy.path)}\`.`,
        ],
    busy.url === null ? [] : [busy.url],
  );
}

/** Absence of a cause proves nothing when its target was not observed in scope. */
export function unobservedTarget(report: RepoReport, target: string): boolean {
  return (
    report.unplaced.some((u) => u.target === target) ||
    (report.withheld ?? []).includes(target) ||
    // A converged pull request whose place the board read could not tell: its `ready` notice is not settled.
    (report.board?.pending ?? []).some((n) => target === `PR #${n}`) ||
    (report.inScope !== undefined &&
      /^PR #\d+$/.test(target) &&
      !report.inScope.some((n) => target === `PR #${n}`))
  );
}

/** A failure the ledger counted past `failures.notify_after` (`failure-notices.ts`): what failed, how often, since when, the last reason. */
export function failingNotice(
  slug: string,
  key: string,
  lines: string[],
): Notice {
  return notice(`${slug} ${key}`, lines);
}
