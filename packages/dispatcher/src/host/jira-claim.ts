// Scope: taking one Jira issue: the checks before the first write, the claim's
// three writes through the host's effect ledger, the wait for what Jira shows
// of them, and the proof. It takes nothing back; `wrote` says that something
// may stand. Nothing calls it yet.
import { matchedHoldLabel } from "@jig/protocol/hold-labels";
import type { JiraEvidence } from "@jig/protocol/jira-claim";
import { sourceKindOf } from "@jig/protocol/source-kind";
import { DECIDED } from "../effects/journal.ts";
import {
  type Effect,
  type EffectLedger,
  type HandedOver,
  rateRefusal,
} from "../effects/ledger.ts";
import type {
  JiraClaimIntent,
  JiraSentWrite,
} from "../publisher/jira-claim-history.ts";
import type { JiraClaimHub } from "../publisher/jira-claim-hub.ts";
import {
  type JiraClaimLook,
  type JiraClaimPlace,
  lookAtClaim,
  markedAtMs,
  markerText,
  writtenAtMs,
} from "../publisher/jira-claim-look.ts";
import {
  JIRA_DEADLINE_MS,
  JiraRefused,
  type JiraRefusal,
} from "../publisher/jira-rest.ts";
import {
  jiraClient,
  type JiraIssue,
  type JiraTransition,
} from "../publisher/jira.ts";
import { SettingsProblem } from "../publisher/owner-files.ts";
import { RateLimited, Unanswered } from "../publisher/problem.ts";
import { digestOf } from "../publisher/proposal.ts";
import { type PublisherSettings, tokenUse } from "../publisher/settings.ts";
import type { Grant } from "./hub.ts";
import { pause } from "./lease.ts";
import { ProgramFailed } from "./process.ts";
import type { Offer } from "./slot.ts";

/** The pauses between two reads for a change that Jira does not show yet.
 * Atlassian promises no time for the history and documents a lag of seconds to
 * minutes for its search alone, so the first reads come soon and the last one
 * after two minutes in all. Later than that a person has to look: "not shown"
 * never means "not done". */
const SHOWN_AFTER_MS = [
  1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000,
] as const;
/** All these pauses together. The ledger works in turn, so whatever Jira answers,
 * the host's other effects wait no longer than this and one more request. */
const SHOWN_WITHIN_MS = SHOWN_AFTER_MS.reduce((sum, ms) => sum + ms, 0);
const LONGEST_PAUSE_MS = 60_000;
/** Between two questions to the Hub about the same write. */
const HUB_RETRY_MS = 2_000;
/** The Hub's refusals that pass by themselves. Nothing was handed over. */
const PASSING = new Set([
  "hub-unreachable",
  "unverified-reply",
  "hub-busy",
  "rate-limited",
  "recovery-paused",
  "quarantine-active",
  "deadline-passed",
  "never-reserved",
  "never-consumed",
  "never-handed-over",
]);

/** What a claim leaves in the slot, each part saved before what follows it. */
export interface JiraClaimRecord {
  /** Saved before the first write. */
  intent?: JiraClaimIntent;
  /** The changes that Jira applied or gave no answer to; none it refused. */
  sent?: readonly JiraSentWrite[];
  /** The marker, likewise; its ID once Jira has shown it. */
  marker?: { readonly commentId?: string };
  /** What the Hub has not heard yet. */
  untold?: JiraEvidence;
}

type NotClaimed =
  /** No claim on this issue; the project's others go on. */
  | "ended"
  /** Another server, or an unknown user of the Hub's account. */
  | "project-stopped"
  /** Jira does not show what happened: no agent, and nothing is taken back. */
  | "needs-person"
  /** A limit or a silence outlasted the lease. */
  | "deferred";

export type JiraClaimEnd =
  | {
      readonly kind: "claimed";
      /** The whole proof once more. The launch asks for it directly before it
       * is handed over, because setting up takes a while. */
      readonly lastLook: () => Promise<JiraClaimEnd>;
    }
  | {
      readonly kind: NotClaimed;
      /** In plain words, for the page. */
      readonly reason: string;
      /** Whether something of the claim may stand in Jira. */
      readonly wrote: boolean;
    };

interface JiraClaimOptions {
  readonly settings: PublisherSettings;
  readonly offer: Pick<Offer, "repo">;
  readonly grant: Grant;
  /** The Hub's instance ID, which its markers name. */
  readonly hubId: string;
  readonly hub: JiraClaimHub;
  readonly ledger: Pick<EffectLedger, "perform" | "history">;
  readonly now: () => number;
  readonly signal: AbortSignal;
  readonly record: JiraClaimRecord;
  /** Puts `record` on disk before it returns. */
  readonly save: () => void;
  /** Ends early when the signal does. */
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

class ClaimEnded extends ProgramFailed {
  readonly kind: NotClaimed;
  readonly evidence: JiraEvidence | undefined;
  constructor(kind: NotClaimed, reason: string, evidence?: JiraEvidence) {
    super(reason);
    this.kind = kind;
    this.evidence = evidence;
  }
}
const ended = (reason: string) => new ClaimEnded("ended", reason);

/** Jira does not show enough yet. Reading again may. */
class NotShown extends Unanswered {}

/** How long to wait after a step that applied nothing: after a limit as long as
 * Jira asks, however often; after a silence or a late history as named above,
 * and then no more. Never longer than `leftMs`, and not at all when nothing
 * is left or Jira asks for more. */
function pauseAfter(
  error: Unanswered,
  count: number,
  leftMs: number,
): number | undefined {
  const next = SHOWN_AFTER_MS[count];
  const isLimit = error instanceof RateLimited;
  const askedMs = isLimit ? (error.retryAfterMs ?? 0) : 0;
  if (askedMs >= leftMs) return undefined;
  const ms = isLimit ? Math.max(next ?? LONGEST_PAUSE_MS, askedMs) : next;
  return ms && Math.min(ms, leftMs);
}

function routeOf(settings: PublisherSettings, workId: string, repo: string) {
  const [kind, siteId = "", projectId = "", itemId = "", ...rest] =
    workId.split(":");
  if (kind !== "issue" || rest.length > 0 || sourceKindOf(siteId) !== "jira")
    throw ended("This is not the work of a Jira issue");
  const site = settings.jira?.[siteId];
  if (!site) throw ended("This host has no settings for this Jira site");
  const project = site.projects[projectId];
  if (!project)
    throw ended(`This host does not serve Jira project ${projectId}`);
  if (!project.repositories.includes(repo))
    throw ended(
      `Jira project ${projectId} maps to ${project.repositories.join(", ")}, not ${repo}`,
    );
  return { siteId, site, projectId, project, itemId };
}

const holdOn = ({ labels }: JiraIssue): string | undefined => {
  const hold = matchedHoldLabel(labels, ["jig:hold"]);
  return hold && `The Jira issue has the label ${hold}`;
};

/** Why this issue may not be claimed as it stands. */
function refusalOf(issue: JiraIssue, accountId: string): string | undefined {
  if (issue.statusCategory === "done")
    return `The Jira issue is closed: it is in ${issue.statusName}`;
  if (issue.assigneeId === accountId)
    return "The Jira issue is already assigned to the Hub's own account";
  if (issue.assigneeId !== null)
    return "The Jira issue is assigned to someone else";
  if (issue.statusCategory === "indeterminate")
    return `The Jira issue is already in ${issue.statusName}`;
  return holdOn(issue);
}

/** The one transition that leads to the configured status, given by its name
 * or its ID. Anything else is refused with what Jira offers. */
function transitionTo(
  offered: readonly JiraTransition[],
  status: string,
): JiraTransition {
  const fitting = offered.filter(
    ({ toStatusId, toStatusName }) =>
      toStatusId === status || toStatusName === status,
  );
  const names = (some: readonly JiraTransition[]) =>
    some
      .map(({ name, toStatusName }) => `"${name}" to "${toStatusName}"`)
      .join(", ") || "none";
  const [only, second] = fitting;
  if (!only)
    throw ended(
      `Jira offers no transition to "${status}". It offers: ${names(offered)}`,
    );
  if (second)
    throw ended(
      `Jira offers several transitions to "${status}": ${names(fitting)}`,
    );
  if (only.toStatusCategory === "done")
    throw ended(
      `The configured status "${status}" closes an issue, so it cannot mean "in progress"`,
    );
  const missing = only.fields.filter(
    ({ required, hasDefault }) => required && !hasDefault,
  );
  if (missing.length > 0)
    throw ended(
      `Jira's transition "${only.name}" requires fields that Jig does not fill in: ${missing.map(({ name }) => name).join(", ")}`,
    );
  return only;
}

/** Whether an earlier attempt of this host still has a write whose end nobody
 * knows. Its entry could show up as a change that nothing explains. */
const hasOpenTry = (
  ledger: Pick<EffectLedger, "history">,
  { workId, attempt }: Grant,
) =>
  Array.from({ length: attempt - 1 }, (_, at) => at + 1).some((earlier) =>
    ledger
      .history(workId, earlier)
      .some(
        ({ request, step, code, reported }) =>
          request.effectKind === "tracker.write" &&
          (!reported || (step === "uncertain" && code !== DECIDED)),
      ),
  );

/** One of the three writes. */
interface ClaimWrite {
  /** As the page names it. */
  readonly what: string;
  readonly target: { readonly text: string } & (
    | { readonly action: "assign"; readonly assignee: string }
    | { readonly action: "state-transition"; readonly targetState: string }
    | { readonly action: "comment" }
  );
  /** Before the last look before the write. */
  readonly prepare?: () => Promise<void>;
  /** Notes the write as sent, or as never applied. */
  readonly note: (isSent: boolean) => void;
  readonly send: () => Promise<object | { readonly refused: JiraRefusal }>;
  /** When Jira shows it as arrived, by Jira's clock. A stop does not cut this
   * read off: once settled, the write needs no recovery. `end` does. */
  readonly shownAtMs: (end: AbortSignal) => Promise<number | undefined>;
}

/** Take the issue, or say why no agent may start on it. An error that it throws
 * is a defect; `record` then still says what was sent. */
export async function claimJiraIssue(
  options: JiraClaimOptions,
): Promise<JiraClaimEnd> {
  const { settings, offer, grant, hubId, hub, ledger, now, signal } = options;
  const { record, save, wait = pause } = options;
  const { workId, attempt, leaseId } = grant;
  const claimed = { workId, attempt, leaseId };
  const sent = () => record.sent ?? [];
  const wrote = () => sent().length > 0 || record.marker !== undefined;

  /** Whether the claim may go on after a pause within its lease. */
  async function waited(ms: number): Promise<boolean> {
    if (signal.aborted || now() + ms >= grant.endsAtMs) return false;
    await wait(ms, signal);
    return !signal.aborted && now() < grant.endsAtMs;
  }

  /** Repeats a step that applied nothing, for as long as `pauseAfter` says and
   * the lease lasts, and not after `untilMs`. */
  async function patiently<T>(
    step: () => Promise<T>,
    untilMs = Infinity,
  ): Promise<T> {
    for (let count = 0; ; count += 1) {
      const tried = await step().then(
        (value) => ({ value }),
        (error: unknown) => {
          if (error instanceof Unanswered) return { error };
          throw error;
        },
      );
      if ("value" in tried) return tried.value;
      const { error } = tried;
      const ms = pauseAfter(error, count, untilMs - now());
      if (ms === undefined || !(await waited(ms)))
        throw error instanceof RateLimited
          ? deferred(error.message)
          : silence(error);
    }
  }
  const deferred = (why: string) =>
    new ClaimEnded("deferred", `The lease is too short to go on: ${why}`);
  const silence = ({ message }: Error) =>
    new ClaimEnded(wrote() ? "needs-person" : "deferred", message);

  /** No write begins that the lease might not outlast. */
  function checkLease() {
    if (signal.aborted) throw deferred("the attempt was stopped");
    if (now() + JIRA_DEADLINE_MS >= grant.endsAtMs)
      throw deferred("a write to Jira may take longer");
  }

  async function takeIssue(): Promise<JiraClaimEnd> {
    // A process before this one began the claim. Only recovery may go on.
    if (record.intent)
      throw new ClaimEnded(
        "needs-person",
        "An earlier start of this claim is not settled yet",
      );
    if (hasOpenTry(ledger, grant))
      throw ended("An earlier try to take this issue is not settled yet");
    const route = routeOf(settings, workId, offer.repo);
    const { siteId, site, projectId, project, itemId } = route;
    const { accountId } = site;
    const token = tokenUse.ofJira(settings, siteId);
    const client = jiraClient(site, token);
    const place: JiraClaimPlace = {
      ...{ client, hub, claimed, projectId, itemId, now },
    };
    const offeredTransition = async () =>
      transitionTo(
        await client.transitions(itemId, signal),
        project.inProgressStatus,
      );

    const [intent, target] = await patiently(async () => {
      token.lasts();
      await client.checkAccount(signal);
      const issue = await client.readIssue(projectId, itemId, signal);
      const refusal = refusalOf(issue, accountId);
      if (refusal) throw ended(refusal);
      const transition = await offeredTransition();
      // Jira would show no change, so nothing could prove the claim.
      if (issue.statusId === transition.toStatusId)
        throw ended(
          `The Jira issue is already in "${issue.statusName}", the status that Jig would move it to`,
        );
      const history = await client.history(itemId, signal);
      if (!history.complete)
        throw new NotShown("The issue's history could not be read to its end");
      return [
        {
          ...{ accountId, hubId, leaseId },
          assigneeId: issue.assigneeId,
          statusId: issue.statusId,
          targetStatusId: transition.toStatusId,
          seenEntryIds: history.entries.map(({ id }) => id),
        } satisfies JiraClaimIntent,
        transition,
      ] as const;
    });
    checkLease();
    record.intent = intent;
    save();

    const look = async () => {
      const seen = await lookAtClaim(place, intent, sent(), signal);
      const { kind, reason } = seen.verdict;
      if (kind === "project-stops")
        throw new ClaimEnded("project-stopped", reason, seen.evidence);
      if (kind === "issue-ends") throw ended(reason);
      const hold = holdOn(seen.issue);
      if (hold) throw ended(hold);
      return seen;
    };

    let looksChanged = false;
    /** Whether the next write may follow what `look` saw. */
    function checkStands({ isWhole, stands, verdict }: JiraClaimLook) {
      if (!isWhole) throw new NotShown(verdict.reason);
      if (stands.assignee && stands.status) return;
      // The history shows a moment later whose change it is, unless the change
      // came before the first read of the history, which has it as old.
      if (!wrote() && looksChanged)
        throw ended("The Jira issue changed while Jig was reading it");
      looksChanged = true;
      throw new NotShown(
        "The Jira issue shows other values than Jig's, and its history does not say why yet",
      );
    }

    /** Sends a write once, and reads until Jira shows it. Every way out that
     * does not know the end throws, which keeps the ledger's entry open; and
     * never as a limit, which would say that nothing was applied. */
    async function handOver(
      write: ClaimWrite,
      unknown: (why: string) => void,
    ): Promise<HandedOver> {
      write.note(true);
      try {
        const answer = await write.send();
        if ("refused" in answer) {
          write.note(false);
          const { status, reason } = answer.refused as JiraRefusal;
          return {
            refused: {
              kind: "tracker-http-rejected",
              ...(status === undefined ? {} : { httpStatus: status }),
              refusedAtMs: now(),
              reason,
            },
          };
        }
      } catch (error) {
        if (error instanceof RateLimited) write.note(false);
        if (error instanceof RateLimited || !(error instanceof Unanswered))
          throw error;
      }
      const end = AbortSignal.timeout(SHOWN_WITHIN_MS + JIRA_DEADLINE_MS);
      const trackerRevision = await patiently(async () => {
        const atMs = await write.shownAtMs(end);
        if (atMs === undefined)
          throw new NotShown("The issue does not show it yet");
        return atMs;
      }, now() + SHOWN_WITHIN_MS).catch((error: unknown) => {
        unknown(error instanceof Error ? error.message : String(error));
        throw new Unanswered(`Jira does not show ${write.what}`);
      });
      return {
        applied: {
          ...{ kind: "tracker-write-applied", trackerRevision },
          observedAtMs: now(),
        },
      };
    }

    async function make(write: ClaimWrite): Promise<void> {
      const { text, ...target } = write.target;
      const effect = {
        effectKind: "tracker.write",
        target: {
          ...{ sourceInstanceId: siteId, itemId, ...target },
          bodyDigest: digestOf(text),
          bindingAuthorityGeneration: grant.authorityGeneration,
        },
      } as Effect;
      const { grantRevision, evidenceRevision } = grant;
      const lease = { ...claimed, grantRevision, evidenceRevision };
      let limit: RateLimited | undefined;
      let why = "";
      const outcome = await ledger.perform(
        lease,
        effect,
        () =>
          handOver(write, (reason) => {
            why = `: ${reason}`;
          }).catch((error: unknown) => {
            if (error instanceof RateLimited) limit = error;
            throw error;
          }),
        async () => {
          token.lasts();
          await write.prepare?.();
          checkStands(await look());
          checkLease();
        },
      );
      const code = "code" in outcome ? outcome.code : "";
      if (outcome.state === "applied" && outcome.reported) return;
      if (
        outcome.state === "applied" ||
        (outcome.state === "not-started" && PASSING.has(code))
      ) {
        if (!(await waited(HUB_RETRY_MS)))
          throw deferred(`the Hub did not answer about ${write.what}`);
        return make(write);
      }
      if (outcome.state === "not-started")
        throw ended(`The Hub did not admit ${write.what} (${code})`);
      if (outcome.state !== "refused")
        throw new ClaimEnded(
          "needs-person",
          `Jira did not show in time whether ${write.what} arrived${why}. Jig does not send it again and starts no agent.`,
        );
      if (limit && rateRefusal(outcome.proof)) throw limit;
      const { proof } = outcome;
      throw ended(
        `Jira refused ${write.what}. ${"reason" in proof ? proof.reason : ""}`,
      );
    }

    /** A change of a field, which the issue's history shows. */
    const change = (
      change: JiraSentWrite,
    ): Pick<ClaimWrite, "note" | "shownAtMs"> => ({
      note(isSent) {
        record.sent = isSent
          ? [...sent(), change]
          : sent().filter((one) => one !== change);
        save();
      },
      shownAtMs: async (end) =>
        writtenAtMs(await client.history(itemId, end), intent, change),
    });

    const marker = markerText(hubId, leaseId);
    let made: ReturnType<typeof markedAtMs>;
    let transitionId = target.id;
    const writes: readonly ClaimWrite[] = [
      {
        what: "Jig's assignment",
        target: { action: "assign", assignee: accountId, text: accountId },
        send: () => client.assign(itemId, accountId),
        ...change({
          ...{ field: "assignee", from: intent.assigneeId, to: accountId },
        }),
      },
      {
        what: `Jig's move to "${target.toStatusName}"`,
        target: {
          action: "state-transition",
          // The Hub knows a status by its name.
          targetState: target.toStatusName,
          text: target.toStatusName,
        },
        async prepare() {
          const again = await offeredTransition();
          if (again.toStatusId !== intent.targetStatusId)
            throw ended("The project's workflow changed during the claim");
          transitionId = again.id;
        },
        send: () => client.transition(itemId, transitionId),
        ...change({
          ...{ field: "status", from: intent.statusId },
          to: intent.targetStatusId,
        }),
      },
      {
        what: "Jig's claim marker",
        target: { action: "comment", text: marker },
        note(isSent) {
          if (isSent) record.marker = {};
          else delete record.marker;
          save();
        },
        async send() {
          const answer = await client.addComment(itemId, marker);
          if ("commentId" in answer)
            made = { commentId: answer.commentId, atMs: answer.createdAtMs };
          return answer;
        },
        async shownAtMs(end) {
          const own =
            made ?? markedAtMs(await client.comments(itemId, end), intent);
          if (!own) return undefined;
          record.marker = { commentId: own.commentId };
          save();
          return own.atMs;
        },
      },
    ];
    for (const write of writes) await patiently(() => make(write));

    const prove = async (): Promise<JiraClaimEnd> => {
      await patiently(async () => {
        const { verdict } = await look();
        if (verdict.kind !== "claimed") throw new NotShown(verdict.reason);
      });
      return { kind: "claimed", lastLook: () => settled(prove) };
    };
    return await prove();
  }

  /** Tells the Hub what stops the project. What it does not hear stays in the
   * record. */
  async function tell(evidence: JiraEvidence): Promise<void> {
    record.untold = evidence;
    save();
    for (const ms of [...SHOWN_AFTER_MS, undefined]) {
      if (await hub.tell(claimed, evidence, signal)) {
        delete record.untold;
        return save();
      }
      if (ms === undefined || !(await waited(ms))) return;
    }
  }

  async function settled(
    claim: () => Promise<JiraClaimEnd>,
  ): Promise<JiraClaimEnd> {
    try {
      return await claim();
    } catch (error) {
      if (error instanceof ClaimEnded) {
        const { kind, message: reason, evidence } = error;
        if (evidence) await tell(evidence);
        return { kind, reason, wrote: wrote() };
      }
      // Jira's no to a read, a token that is gone, or an issue that moved.
      const isNo = error instanceof JiraRefused;
      if (!isNo && !(error instanceof SettingsProblem)) {
        if (!(error instanceof ProgramFailed)) throw error;
        return { kind: "ended", reason: error.message, wrote: wrote() };
      }
      const kind = wrote() ? "needs-person" : "ended";
      return { kind, reason: error.message, wrote: wrote() };
    }
  }
  return await settled(takeIssue);
}
