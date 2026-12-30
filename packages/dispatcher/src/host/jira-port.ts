// Scope: Jira as the host's attempts see it: the issue that an agent is given,
// the claim before the agent starts and the one look right before it does, what
// is taken back when it does not start, and what recovery reads of a claim's
// writes. What an undo has to leave is told to the Hub, which then offers the
// issue to nobody until a person has looked.
import type { EffectLedger } from "../effects/ledger.ts";
import type { AppliedProof } from "../publisher/effects.ts";
import type { JiraSentWrite } from "../publisher/jira-claim-history.ts";
import type { JiraClaimHub } from "../publisher/jira-claim-hub.ts";
import {
  isMarkerText,
  markedAtMs,
  writtenAtMs,
} from "../publisher/jira-claim-look.ts";
import { jiraClient } from "../publisher/jira.ts";
import { type PublisherSettings, tokenUse } from "../publisher/settings.ts";
import type { HostPorts } from "./attempt.ts";
import {
  clip,
  type Issue,
  IssueIneligible,
  snapshotBody,
  snapshotComment,
} from "./issue.ts";
import {
  type JiraClaimEnd,
  type JiraClaimRecord,
  claimJiraIssue,
  jiraRouteOf,
} from "./jira-claim.ts";
import {
  type JiraClaimLeft,
  tellUntold,
  undoJiraClaim,
} from "./jira-claim-undo.ts";
import type { Grant } from "./hub.ts";
import {
  type ClaimUndoLease,
  launchBlocksClaimUndo,
  LinearClaimDeferred,
} from "./linear-claim.ts";
import { trackerReadFailure } from "./request-limit.ts";
import type { Offer, Slots } from "./slot.ts";
import { LookAgain, type TrackerPort } from "./tracker-port.ts";

/** How long a stopping host still takes a claim back. Its service manager ends
 * it after a minute. The next process goes on with what is left. */
const STOPPING_MS = 25_000;
/** The ends of an attempt that leave it its lease until it is given back. */
const STOPS = new Set<unknown>(["host-shutdown", "work-stopped"]);
const COMMENTS = 50;

function clientOf(settings: PublisherSettings, workId: string, repo: string) {
  const route = jiraRouteOf(settings, workId, repo);
  const { siteId, site } = route;
  return {
    ...route,
    client: jiraClient(site, tokenUse.ofJira(settings, siteId)),
  };
}

/** The issue as an agent's snapshot holds it, and the whole description. */
async function readJiraIssue(
  settings: PublisherSettings,
  workId: string,
  repo: string,
  {
    openOnly,
    signal,
  }: { readonly openOnly: boolean; readonly signal?: AbortSignal | undefined },
): Promise<Issue> {
  const { client, site, siteId, projectId, itemId } = clientOf(
    settings,
    workId,
    repo,
  );
  const issue = await client.readText(
    projectId,
    itemId,
    {
      most: COMMENTS,
      // Jig's own marker tells an agent nothing. A person may quote one.
      wants: ({ author, text }) =>
        author?.accountId !== site.accountId || !isMarkerText(text ?? ""),
    },
    signal,
  );
  if (openOnly && issue.statusCategory === "done")
    throw new IssueIneligible("The Jira issue is closed");
  const comments = issue.comments
    .flatMap(({ author, text, createdAtMs }) =>
      snapshotComment(author, text, createdAtMs, "unknown"),
    )
    .map(({ authorTrust: _, ...comment }) => comment);
  return {
    sourceInstanceId: siteId,
    itemId,
    issueKey: clip(issue.key, 64),
    state: clip(issue.statusName, 64),
    labels: issue.labels
      .map((label) => clip(label, 64))
      .toSorted((left, right) => (left < right ? -1 : 1))
      .slice(0, 64),
    title: clip(issue.summary, 256) || "(no title)",
    body: snapshotBody(issue.description),
    ...(comments.length ? { comments } : {}),
  };
}

/** Whether Jira shows a write of a claim as arrived, for a try whose end no
 * process has seen. The claim's record says what the write was and which
 * entries are older than it. */
export async function observeJiraClaim(
  settings: PublisherSettings,
  {
    workId,
    target,
  }: {
    readonly workId: string;
    readonly target: { readonly action: string; readonly itemId: string };
  },
  { intent }: JiraClaimRecord,
  now: () => number,
): Promise<{ readonly applied: AppliedProof } | undefined> {
  const [, siteId = "", , itemId = ""] = workId.split(":");
  const site = settings.jira?.[siteId];
  if (!site || !intent || target.itemId !== itemId) return undefined;
  const client = jiraClient(site, tokenUse.ofJira(settings, siteId));
  const writes: Partial<Record<string, JiraSentWrite>> = {
    assign: {
      ...{ field: "assignee", from: intent.assigneeId, to: intent.accountId },
    },
    "state-transition": {
      ...{ field: "status", from: intent.statusId, to: intent.targetStatusId },
    },
  };
  const write = writes[target.action];
  const atMs =
    target.action === "comment"
      ? markedAtMs(await client.comments(itemId), intent)?.atMs
      : write && writtenAtMs(await client.history(itemId), intent, write);
  if (atMs === undefined) return undefined;
  return {
    applied: {
      kind: "tracker-write-applied",
      trackerRevision: atMs,
      observedAtMs: now(),
    },
  };
}

/** Where the claim of an attempt is on disk. */
export function claimOnDisk(slots: Slots, leaseId: string) {
  for (const slot of slots.held()) {
    const held = slot.read();
    if (
      (held?.phase === "granted" || held?.phase === "launched") &&
      held.grant.leaseId === leaseId
    )
      return {
        record: held.claim ?? {},
        save: (claim: JiraClaimRecord) => slot.write({ ...held, claim }),
      };
  }
  return undefined;
}

/** Ends the work of an undo: at once when the lease is gone, and a while after
 * the host was told to stop. A stop of the work alone leaves the time. */
function endOfUndo(ended: AbortSignal) {
  const over = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const heard = () => {
    if (ended.reason === "work-stopped") return;
    // The loop's own end gives no word of ours.
    const isStop = STOPS.has(ended.reason) || typeof ended.reason !== "string";
    if (!isStop) over.abort(ended.reason);
    else timer = setTimeout(() => over.abort("host-shutdown"), STOPPING_MS);
  };
  ended.addEventListener("abort", heard, { once: true });
  if (ended.aborted) heard();
  return {
    signal: over.signal,
    [Symbol.dispose]() {
      clearTimeout(timer);
      ended.removeEventListener("abort", heard);
    },
  };
}

/** What an agent said that refused: the end that would tell it does not come.
 * It goes last, because the Hub cuts a long hold, and the rest is nowhere else. */
const agentWords = (refused: ClaimUndoLease["refused"]) =>
  refused ? ` The attempt ended with: ${clip(refused.reason, 256)}` : "";

/** The lease of a caller that says nothing about it. */
const HELD: ClaimUndoLease = { live: () => true };

interface JiraPortOptions {
  readonly settings: PublisherSettings;
  /** The Hub's instance ID, which its markers name. */
  readonly hubId: string;
  readonly hub: JiraClaimHub;
  readonly ledger: Pick<EffectLedger, "performShownLater" | "history">;
  readonly slots: Slots;
  /** Settles what Jira shows by now. */
  readonly recover: () => Promise<void>;
  /** Asks a person to look, and says whether the Hub took it. */
  readonly refuse: (
    held: { readonly offer: Offer; readonly grant: Grant },
    reason: string,
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly now: () => number;
  readonly log: HostPorts["log"];
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export function jiraPort(options: JiraPortOptions): TrackerPort {
  const { settings, hubId, hub, ledger, slots, now, log } = options;
  const { recover, refuse, wait } = options;
  const common = { settings, hub, ledger, now, ...(wait ? { wait } : {}) };
  /** The claims of this process that are proved, by their leases. */
  const proved = new Map<string, Extract<JiraClaimEnd, { kind: "claimed" }>>();
  /** Why a claim that wrote nothing still needs a person. */
  const unwritten = new Map<string, string>();

  function forget({ leaseId }: Pick<Grant, "leaseId">) {
    proved.delete(leaseId);
    unwritten.delete(leaseId);
  }

  /** Throws when no agent may start. Nothing is taken back here. */
  function goOn({ leaseId }: Grant, end: JiraClaimEnd) {
    if (end.kind === "claimed") {
      proved.set(leaseId, end);
      return;
    }
    proved.delete(leaseId);
    if (end.kind === "needs-person" && !end.wrote)
      unwritten.set(leaseId, end.reason);
    throw end.kind === "deferred"
      ? new LinearClaimDeferred(end.reason)
      : new IssueIneligible(end.reason);
  }

  /** Have the Hub hold an issue on which something of a claim stands. */
  async function askPerson(
    held: Parameters<typeof refuse>[0],
    reason: string,
    signal: AbortSignal,
    isOver: () => boolean,
    { canSettle, isSilent }: Record<"canSettle" | "isSilent", boolean>,
  ) {
    if (signal.aborted && STOPS.has(signal.reason)) return "unsettled";
    // After the lease the Hub would take the word and hold nothing.
    if (!isOver() && (await refuse(held, reason, signal))) return "refused";
    // Nobody was told. The next process tells the Hub again. No slot helps once
    // the lease is over, or if this claim wrote nothing: the next claim finds
    // the marker that stands, and asks. Evidence that met a silence is only here.
    return isSilent || (canSettle && !isOver()) ? "unsettled" : undefined;
  }

  return {
    async readIssue(workId, repo, { signal, timeoutMs }, { openOnly }) {
      const ending = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
      try {
        return await readJiraIssue(settings, workId, repo, {
          openOnly,
          signal: ending,
        });
      } catch (error) {
        throw trackerReadFailure(error);
      }
    },

    async claim(offer, grant, signal, record = {}, save = () => undefined) {
      const before = proved.get(grant.leaseId);
      goOn(
        grant,
        before
          ? await before.lastLook()
          : await claimJiraIssue({
              ...common,
              ...{ offer, grant, hubId, signal, record, save },
            }),
      );
    },

    async lastLook(grant) {
      const end = await proved.get(grant.leaseId)?.glance();
      if (end === undefined || end === "unclear")
        throw new LookAgain("Jira did not show whether the claim still stands");
      goOn(grant, end);
    },

    over: forget,

    async undoClaim(grant, record, ended, lease, offer) {
      const { workId, attempt, leaseId } = grant;
      const about = { workId, attempt };
      const alone = unwritten.get(leaseId);
      forget(grant);
      const disk = claimOnDisk(slots, leaseId);
      if (!(record.intent || alone) || !offer || !disk) return undefined;
      const { afterLaunch, live, holds, refused, isOver } = lease ?? HELD;
      if (
        afterLaunch === "shutdown" &&
        launchBlocksClaimUndo(ledger.history(workId, attempt), afterLaunch)
      )
        return "worker-exit-pending";
      using end = endOfUndo(ended);
      const { signal } = end;
      const undo = {
        ...common,
        ...{ offer, grant, hubId, record, signal, live, afterLaunch },
        ...(holds ? { holds } : {}),
        save: () => disk.save(record),
      };
      const left: readonly JiraClaimLeft[] = await undoJiraClaim(undo);
      const unheard = await tellUntold(undo);
      // The undo has waited for what a killed process or a slow Jira left open.
      await recover();
      const words = unheard ? [unheard.words] : [];
      words.push(...left.map((part) => part.reason));
      const reason = words.join(" ") || alone;
      log(reason ? "claim-left" : "claim-undone", {
        ...about,
        ...(reason ? { reason } : {}),
      });
      // An issue that somebody took over is theirs, and needs no other word.
      const isTheirs = !alone && left.every(({ isOthers }) => isOthers);
      if (!reason || (isTheirs && !unheard)) return undefined;
      const said = reason + agentWords(refused);
      return await askPerson(
        { offer, grant },
        said,
        signal,
        isOver ?? (() => !live()),
        {
          canSettle: !alone,
          isSilent: unheard?.isSilent === true,
        },
      );
    },
  };
}
