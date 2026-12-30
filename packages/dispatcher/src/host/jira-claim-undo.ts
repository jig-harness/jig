// Scope: taking back what a Jira claim wrote when no agent starts on the issue:
// each field to its old value and the marker away, each only as far as the
// issue shows that it is still this claim's own. What stays needs a person.
// The Hub admits a write of one name once for each attempt, and the claim has
// used the names. So the claim's record, on disk before each write, stands for
// the ledger here: what it holds as sent is looked for and never sent again.
import type {
  JiraClaimIntent,
  JiraSentWrite,
} from "../publisher/jira-claim-history.ts";
import {
  type JiraClaimLook,
  type JiraClaimPlace,
  lookAtClaim,
  markerText,
  sameAccount,
  showsMarkers,
} from "../publisher/jira-claim-look.ts";
import { JIRA_DEADLINE_MS, type JiraRefusal } from "../publisher/jira-rest.ts";
import { jiraClient } from "../publisher/jira.ts";
import { SettingsProblem } from "../publisher/owner-files.ts";
import { RateLimited, Unanswered } from "../publisher/problem.ts";
import { tokenUse } from "../publisher/settings.ts";
import {
  type JiraClaimOptions,
  type JiraClaimPart,
  jiraRouteOf,
  keepUntold,
  tellOnce,
} from "./jira-claim.ts";
import { NotShown, patience, SHOWN_WITHIN_MS } from "./jira-claim-wait.ts";
import { pause } from "./lease.ts";
import { type ClaimUndoLease, launchBlocksClaimUndo } from "./linear-claim.ts";
import { ProgramFailed } from "./process.ts";

/** What of a claim still stands, and why, in plain words for the page. */
export interface JiraClaimLeft {
  readonly part: JiraClaimPart;
  readonly reason: string;
  /** Somebody else's value stands there now, so nothing of the claim does. */
  readonly isOthers?: true;
}

interface JiraUndoOptions extends Omit<JiraClaimOptions, "ledger" | "signal"> {
  readonly ledger: Pick<JiraClaimOptions["ledger"], "history">;
  /** Ends the reads and the waits. A write that was sent is not cut off. */
  readonly signal: AbortSignal;
  /** Whether the attempt still holds the issue, and will for `needsMs` more.
   * Asked right before each write, without a wait that would leave time for a
   * person's change. */
  readonly live: (needsMs?: number) => boolean;
  /** The same, asked before each look at the issue. This one may wait for the
   * Hub to renew the lease. */
  readonly holds?: () => boolean | Promise<boolean>;
  /** Why the agent that was started has ended, if one was. */
  readonly afterLaunch?: ClaimUndoLease["afterLaunch"];
}

/** Why one part stays as it is. The others may still be taken back. */
class Stays extends ProgramFailed {}
/** Why a part is no longer the claim's. */
class Others extends Stays {}
/** Why nothing more of the claim is taken back. */
class AllStays extends Stays {}

/** What ends an undo with a reason. Anything else is a defect. */
const isReason = (error: unknown): error is Error =>
  error instanceof ProgramFailed || error instanceof SettingsProblem;

const NAMES: Record<JiraClaimPart, string> = {
  status: "status",
  assignee: "assignee",
  marker: "claim marker",
};
/** The status first, because a workflow may let only the assignee move an
 * issue; the marker last, because it says whose the others are. */
const PARTS = ["status", "assignee", "marker"] as const;

const leftOver = (part: JiraClaimPart, error: Error): JiraClaimLeft => ({
  part,
  reason: `Jig could not take back its ${NAMES[part]}. ${error.message}`,
  ...(error instanceof Others ? { isOthers: true } : {}),
});

type JiraClient = ReturnType<typeof jiraClient>;

/** The one transition back to the old status that needs nothing filled in. */
async function transitionBack(
  client: JiraClient,
  itemId: string,
  { statusId }: JiraClaimIntent,
  signal: AbortSignal,
): Promise<string> {
  const offered = await client.transitions(itemId, signal);
  const [only, second] = offered.filter(
    ({ toStatusId }) => toStatusId === statusId,
  );
  if (second)
    throw new Stays("Jira offers several transitions back to the old status");
  if (
    !only?.fields.every(({ required, hasDefault }) => !required || hasDefault)
  )
    throw new Stays(
      "Jira offers no transition back to the old status that Jig can make",
    );
  return only.id;
}

/** Throws unless a look shows that a field is still this claim's. */
function checkOurs(
  field: JiraSentWrite["field"],
  { verdict, now }: Pick<JiraClaimLook, "verdict" | "now">,
): void {
  const { kind, reason, restsOn, mayTakeBack } = verdict;
  if (mayTakeBack[field]) return;
  if (kind === "not-shown") throw new NotShown(reason);
  const Why = now[field] === "others" ? Others : Stays;
  throw new Why(
    restsOn
      ? reason
      : `The issue does not show that the ${field} is still Jig's`,
  );
}

/** The change that takes a field back. */
const undoOf = (
  { assigneeId, accountId, statusId, targetStatusId }: JiraClaimIntent,
  field: JiraSentWrite["field"],
): JiraSentWrite =>
  field === "assignee"
    ? { field, from: accountId, to: assigneeId }
    : { field, from: targetStatusId, to: statusId };

const FOUND = {
  "foreign-marker": "another server's claim marker, comment",
  "unexplained-change":
    "a change by the Hub's account that no claim made, history entry",
};

/** Tell the Hub what stops the project, for as long as that can help. Returns
 * what a person has to hear if it did not take that in: nobody else knows it
 * once the attempt has ended. After a silence a later process may tell it. */
export async function tellUntold(
  options: Parameters<typeof tellOnce>[0] &
    Pick<JiraUndoOptions, "now" | "wait">,
): Promise<{ readonly words: string; readonly isSilent: boolean } | undefined> {
  const { record, now, signal, wait = pause } = options;
  const { patiently } = patience({ now, wait, signal, endsAtMs: Infinity });
  let isSilent = true;
  await patiently(async () => {
    isSilent = await tellOnce(options);
    if (isSilent) throw new Unanswered("The Hub did not answer");
  }, now() + SHOWN_WITHIN_MS).catch((error: unknown) => {
    if (!isReason(error)) throw error;
  });
  if (!record.untold) return undefined;
  const found = record.untold.map(({ reason, id }) => `${FOUND[reason]} ${id}`);
  const words = `On this issue Jig found ${found.join(", and ")}. The Hub did not take that in, so this Jira project is not stopped. Take it out of the Hub's sources.jira, look for the other server, and put it back once that is gone.`;
  return { words, isSilent };
}

/** Take back what stands of a claim that has no agent. Returns what it had to
 * leave; an empty list says that nothing of the claim stands any more. What an
 * undo replaced comes first, because nothing on the issue shows it. */
export async function undoJiraClaim(
  options: JiraUndoOptions,
): Promise<readonly JiraClaimLeft[]> {
  const { settings, offer, grant, hub, ledger, now, signal, live } = options;
  const { record, save, wait = pause } = options;
  const { holds = live, afterLaunch } = options;
  const { workId, attempt, leaseId } = grant;
  const { intent } = record;
  const sent = () => record.sent ?? [];
  const stands = (part: JiraClaimPart) =>
    record.undo?.[part] !== "done" &&
    (part === "marker"
      ? record.marker !== undefined
      : sent().some(({ field }) => field === part));
  /** What an undo replaced, also one of an earlier process: it was saved with
   * the undo's end, and is told until the attempt is given back. */
  const replaced = () =>
    PARTS.flatMap((part) => {
      const by = part === "marker" ? undefined : record.replaced?.[part];
      return part === "marker" || by === undefined
        ? []
        : [
            {
              part,
              reason: `Somebody changed the ${part} to ${by === null ? "nobody" : `"${by}"`} just before Jig took back its own ${part}, which replaced that change.`,
            },
          ];
    });
  const parts = PARTS.filter(stands);
  if (!intent) return [];
  const all = (error: Error) => [
    ...replaced(),
    ...parts.map((part) => leftOver(part, error)),
  ];
  if (parts.length === 0) return replaced();
  const agentMayRun = () =>
    launchBlocksClaimUndo(ledger.history(workId, attempt), afterLaunch);
  if (agentMayRun())
    return all(new Stays("An agent may have started on the issue"));
  // Whoever holds the issue now writes to it too, and a look by this attempt
  // would take their changes for unexplained ones.
  if (!live()) return all(new Stays("The attempt's lease is over"));

  // The lease may be renewed meanwhile, so each step asks for it.
  const { patiently } = patience({
    ...{ now, wait, signal, endsAtMs: Infinity },
  });
  const soon = <T>(step: () => Promise<T>) =>
    patiently(step, now() + SHOWN_WITHIN_MS);

  function note(part: JiraClaimPart, state: "sent" | "done" | undefined) {
    const { [part]: _, ...others } = record.undo ?? {};
    record.undo = state ? { ...others, [part]: state } : others;
    save();
  }

  function open() {
    const route = jiraRouteOf(settings, workId, offer.repo);
    const { siteId, site, projectId, itemId } = route;
    const token = tokenUse.ofJira(settings, siteId);
    const client = jiraClient(site, token);
    const place: JiraClaimPlace = {
      ...{ client, hub, claimed: { workId, attempt, leaseId } },
      ...{ projectId, itemId, now },
    };
    return { client, itemId, token, place };
  }

  async function takeBack(claim: JiraClaimIntent) {
    const { client, itemId, token, place } = open();
    // Another account's answers prove nothing about this one's writes.
    const checkAccount = sameAccount(client, token);
    await soon(() => checkAccount(signal));

    /** Throws unless the issue shows that `part` is still this claim's. The
     * history comes first and the comments come last: whoever took the issue
     * over in between has left a marker by the time an agent of theirs runs.
     * The issue itself is read right before the comments. */
    async function check(part: JiraClaimPart): Promise<"stands" | "freed"> {
      if (!(await holds())) throw new AllStays("The attempt's lease is over");
      await checkAccount(signal);
      const seen = await lookAtClaim(place, claim, sent(), signal);
      const { kind, reason } = seen.verdict;
      if (kind === "project-stops") {
        // Another server's change may look like ours, so the Hub hears of it.
        if (seen.evidence) keepUntold(options, seen.evidence);
        throw new AllStays(reason);
      }
      if (!seen.isWhole) throw new NotShown(reason);
      if (part !== "marker" && seen.now[part] === "old") return "freed";
      if (part !== "marker") checkOurs(part, seen);
      if (!showsMarkers(await client.comments(itemId, signal), seen))
        throw new NotShown("The issue's comments changed while Jig read them");
      return "stands";
    }

    /** Nothing waits between this and the write. */
    function checkLease() {
      if (signal.aborted) throw new Stays("Jig was told to stop meanwhile");
      if (!live(JIRA_DEADLINE_MS))
        throw new Stays("The lease is too short for one more write to Jira");
      if (agentMayRun())
        throw new AllStays("An agent may have started on the issue");
    }

    /** Sends an undo once. An answer that is lost leaves it `sent`. */
    async function send(
      part: JiraClaimPart,
      write: () => Promise<object | { readonly refused: JiraRefusal }>,
      noteWrite: (isSent: boolean) => void = () => undefined,
    ) {
      token.lasts();
      checkLease();
      noteWrite(true);
      note(part, "sent");
      const never = () => {
        noteWrite(false);
        note(part, undefined);
      };
      try {
        const answer = await write();
        if (!("refused" in answer)) return true;
        never();
        throw new Stays((answer.refused as JiraRefusal).reason);
      } catch (error) {
        if (error instanceof RateLimited) never();
        if (error instanceof RateLimited || !(error instanceof Unanswered))
          throw error;
        return false;
      }
    }

    /** Reads the history until it shows the undo, and what the undo replaced. */
    async function settleField(change: JiraSentWrite) {
      if (record.undo?.[change.field] === "done") return;
      const { field, from, to } = change;
      const seen = new Set(claim.seenEntryIds);
      const value = await soon(async () => {
        const { entries } = await client.history(itemId, signal);
        const values = entries
          .filter(
            ({ id, author }) =>
              !seen.has(id) && author?.accountId === claim.accountId,
          )
          .flatMap(({ items }) => items)
          .filter((item) => item.fieldId === field && item.to === to)
          .map((item) => ({
            is: item.from,
            // Jira names a status, and an account by its public name.
            name: field === "status" ? item.fromText : undefined,
          }));
        if (values.length === 0)
          throw new NotShown(
            `Jira did not show in time whether Jig's undo of the ${field} arrived. Jig does not send it again`,
          );
        return values[0];
      });
      if (value && value.is !== from)
        record.replaced = {
          ...record.replaced,
          [field]: value.name ?? value.is,
        };
      note(field, "done");
    }

    async function undoField(field: JiraSentWrite["field"]) {
      const change = undoOf(claim, field);
      if (record.undo?.[field] !== "sent")
        await soon(async () => {
          let id: string | undefined;
          let noWay: Stays | undefined;
          if (field === "status")
            try {
              id = await transitionBack(client, itemId, claim, signal);
            } catch (error) {
              if (!(error instanceof Stays)) throw error;
              noWay = error;
            }
          if ((await check(field)) === "freed") return note(field, "done");
          if (noWay) throw noWay;
          // Another call for the same record may have come first.
          if (record.undo?.[field]) return;
          await send(
            field,
            () =>
              id === undefined
                ? client.assign(itemId, change.to)
                : client.transition(itemId, id),
            (isSent) => {
              record.sent = isSent
                ? [...sent(), change]
                : sent().filter((one) => one !== change);
            },
          );
        });
      await settleField(change);
    }

    /** This claim's own marker, unless somebody has written into it. Undefined
     * when the issue surely has none. */
    async function ownMarker() {
      const { entries, complete } = await client.comments(itemId, signal);
      const text = markerText(claim.hubId, claim.leaseId);
      const known = record.marker?.commentId;
      const own = entries.find(({ id, author, text: words }) =>
        known === undefined
          ? author?.accountId === claim.accountId && words === text
          : id === known,
      );
      if (
        own &&
        (own.author?.accountId !== claim.accountId || own.text !== text)
      )
        throw new Stays("Somebody changed Jig's comment");
      if (own) return own.id;
      if (!complete)
        throw new NotShown("The issue's comments could not be read to the end");
      if (known === undefined && record.undo?.marker !== "sent")
        throw new NotShown("The issue does not show Jig's claim marker yet");
      return undefined;
    }

    const left: JiraClaimLeft[] = [];

    async function undoMarker() {
      // A field's undo that may still land must not meet another's claim.
      const open = sent().find(({ field }) => record.undo?.[field] === "sent");
      if (open)
        throw new Stays(
          `It stays until Jira shows whether Jig's undo of the ${open.field} arrived`,
        );
      // Without it the next claim could not tell what is left from a person's
      // work, and nobody would hear of it.
      if (left.some(({ isOthers }) => !isOthers))
        throw new Stays(
          "Without this comment nobody could tell that the rest is Jig's. Delete it once you have put the rest back",
        );
      const isGone =
        record.undo?.marker !== "sent" &&
        (await soon(async () => {
          await check("marker");
          const id = await ownMarker();
          if (id === undefined) return true;
          if (record.undo?.marker) return record.undo.marker === "done";
          record.marker = { commentId: id };
          return await send("marker", () => client.deleteComment(itemId, id));
        }));
      if (!isGone)
        await soon(async () => {
          if ((await ownMarker()) !== undefined)
            throw new NotShown(
              "Jira did not show in time whether Jig's claim marker is gone. Jig does not send it again",
            );
        });
      note("marker", "done");
    }

    let end: AllStays | undefined;
    for (const part of parts)
      try {
        if (end) throw end;
        await (part === "marker" ? undoMarker() : undoField(part));
      } catch (error) {
        if (!isReason(error)) throw error;
        if (error instanceof AllStays) end = error;
        left.push(leftOver(part, error));
      }
    return [...replaced(), ...left];
  }

  try {
    return await takeBack(intent);
  } catch (error) {
    if (!isReason(error)) throw error;
    return all(error);
  }
}
