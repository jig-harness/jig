// Scope: what the card of an agent's question in a topic says of its state, in
// the words of design/topics-and-decisions.md. A test holds them to it. What
// happens to a question changes these words and nothing else on its card.
import type { DecisionCard, ShownAnswer } from "@jig/protocol/decision-calls";
import type { Act } from "./decision-presses.ts";
import { revealProse } from "./reveal.ts";
import type { Draft } from "./topic-questions.ts";

const DAY_MS = 86_400_000;
const NOT_RECORDED = "Your answer was not recorded.";

const day = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const yearUtc = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  timeZone: "UTC",
});
const localDay = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
});
const localYear = new Intl.DateTimeFormat("en-US", { year: "numeric" });
const localTime = new Intl.DateTimeFormat("en-US", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** The Hub tells only the day of somebody else's answer, which is one of UTC.
 * Its year is named unless it is known to be this one. */
export function dateWords(atMs: number, now?: number): string {
  const year = yearUtc.format(atMs);
  const isThisYear = now !== undefined && year === yearUtc.format(now);
  return day.format(atMs) + (isThisYear ? "" : `, ${year}`);
}
export function dayWords(atMs: number, now: number): string {
  const days = Math.floor(now / DAY_MS) - Math.floor(atMs / DAY_MS);
  if (days <= 0) return "today";
  return days === 1 ? "yesterday" : `on ${dateWords(atMs, now)}`;
}

/** Whether the Hub gave only the day, as it does for what others did. */
export const isDayOnly = (atMs: number): boolean => atMs % DAY_MS === 0;

/** A moment by this device's clock. Its day is named unless it is today, and
 * its year unless it is this one. */
export function momentWords(atMs: number, now: number): string {
  const time = localTime.format(atMs);
  const [year, thisYear] = [atMs, now].map((at) => localYear.format(at));
  const on = localDay.format(atMs) + (year === thisYear ? "" : `, ${year}`);
  return on === localDay.format(now) ? `today at ${time}` : `${on} at ${time}`;
}

export const changedWords = (now: number, read: number): string =>
  `This question now cites version ${now}. You read version ${read}.`;

/** The most of a name in a sentence, whose room on the card is limited. */
const NAME_ROOM = 24;
function shortName(name: string): string {
  const signs = [...name];
  return signs.length > NAME_ROOM
    ? `${signs.slice(0, NAME_ROOM - 1).join("")}…`
    : name;
}

export const firstWords = (name: string, when: string, pressed = true) =>
  `${shortName(name)} answered this ${when}.${pressed ? ` ${NOT_RECORDED}` : ""}`;

export const ABSENT =
  "This is not here. Either it does not exist, or it is not shared with you.";

export const WAITING = "Waiting for Jig.";
export const UNREAD =
  "Jig could not read this just now. This page tries again by itself.";

const RECEIVED = "Received by the agent.";
export const NOT_RECEIVED = "The agent has not received it yet.";
export const CAN_BE_UNDONE =
  "The agent calls this a choice that can be undone.";

export const sentName = (name: string) => `Send “${name}”`;

/** Why a topic takes no answer and no "done" after a way back. */
export const NEWER =
  "A newer Jig wrote an entry in this topic that this one does not know. It may change what is open, so Jig takes no answer here until the newer one is back.";

const REFUSED: Readonly<Record<string, string>> = {
  offline: "No connection to Jig.",
  "csrf-failed": "Your sign-in ended.",
  unauthorized: "Your sign-in ended.",
  "not-found": ABSENT,
  "outside-scope": "Your access does not allow this here.",
  "effect-forbidden": "This question is protected.",
  "already-consumed": "Another answer came first.",
  "stale-revision": "This question has changed.",
  "attempt-closed": "This question is closed.",
  "work-stopped": NEWER,
  "exclusivity-held": "This question waits for another question or a task.",
  "rate-limited": "You sent very much in the last hour. Try again later.",
  "hub-busy": "Jig is busy. Send it again in a moment.",
  "recovery-paused": "Jig is paused.",
};

/** A press on a question, or one that archives a topic or takes it back. */
type Pressed = Act | "archive";
/** What each press sends, and how a sentence about it begins. */
const SENT: Readonly<Record<Pressed, readonly [what: string, begins: string]>> =
  {
    answer: ["answer", "Your answer was"],
    words: ["words", "Your words were"],
    explain: ["request", "Your request was"],
    later: ["press", "That was"],
    archive: ["press", "That was"],
  };

const earlierWords = (acts: readonly Pressed[]) =>
  `Your earlier ${acts.map((act) => SENT[act][0]).join(" and ")} may be recorded or not.`;

/** Why the Hub refused a press, with a space after it. */
function reasonWords(code: string, takesIt: boolean, retryMs = 0): string {
  if (!takesIt && ["work-stopped", "hub-busy", "rate-limited"].includes(code))
    return ""; // The card says why, and no other moment would be better.
  const seconds = Math.ceil(retryMs / 1_000);
  return seconds && code === "hub-busy"
    ? `Jig is busy. Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}. `
    : `${REFUSED[code] ?? `Jig refused this (${code}).`} `;
}

/** Why a press was refused, and that nothing came of it. It never says so
 * while the reply to an earlier press of the same kind is still missing. */
export function refusedWords(
  code: string,
  act: Pressed,
  unsure: readonly Pressed[] = [],
  retryMs?: number,
  takesIt = true,
): string {
  const why = reasonWords(code, takesIt, retryMs);
  if (unsure.includes(act))
    return code === "already-consumed"
      ? `An answer is already recorded. ${earlierWords(unsure)}`
      : `${why}${earlierWords(unsure)}${takesIt && code !== "work-stopped" ? AGAIN : ""}`;
  const sent = code === "offline" || code === "csrf-failed";
  const nothing = `${why}${SENT[act][1]} ${sent ? "not sent" : "not recorded"}.`;
  return unsure.length ? `${nothing} ${earlierWords(unsure)}` : nothing;
}

const AGAIN = " Sending it again is safe.";
/** `takesIt`: whether Jig would take the same press now. */
export const unknownWords = (act: Pressed, takesIt = true) =>
  `Jig’s reply did not arrive, so your ${SENT[act][0]} may be recorded or not.${takesIt ? AGAIN : ""}`;

const ENDED: Readonly<Record<string, string>> = {
  withdrawn: "The agent withdrew this question.",
  replaced: "Another question took the place of this one.",
  expired: "This question expired without an answer.",
};

const CLOSED: Readonly<
  Record<Exclude<DecisionCard["closedBy"], null | "settled" | "newer">, string>
> = {
  protected:
    "Jig takes no answer here: it cannot be undone, or needs rights that no answer gives.",
  repository:
    "You cannot answer this here. It is about a repository where your access does not allow it.",
  waits: "This question waits for another question or a task.",
  erased: "The words of this question are not shown any more.",
};

/** Where to do what a protected question asks for. Only a merge has a place of
 * its own. */
const placeWords = ({ words }: DecisionCard): string =>
  words?.act === "Merge"
    ? "Merge on the pull request itself."
    : "Tell the agent in your chat with it.";

/** Who gave an answer that the agent reported. It never says that the person
 * answered in Jig. `option` names it where another one is chosen on the card. */
export function reportedWords(
  { you, name, atMs }: Pick<ShownAnswer, "you" | "name" | "atMs">,
  now: number,
  option?: string,
): string {
  const said = option === undefined ? "Reported" : `“${option}” was reported`;
  return you
    ? `${said} by the agent ${momentWords(atMs, now)}, from your chat with it.`
    : `${said} by the agent ${dayWords(atMs, now)}, as the answer of ${name ?? "somebody"}.`;
}

/** The name of the answer that counts, in the wording that stands now. */
function answerName({ answer, words }: DecisionCard): string | undefined {
  const id = answer && words?.optionKeys[answer.option];
  const chosen = words?.wording.call.options.find((one) => one.id === id);
  return chosen && revealProse(chosen.name);
}

/** What the agent says that the person wrote or pressed, and that Jig has only
 * the agent's word for it. Undefined for whoever may not know. */
export function quoteWords({ answer }: DecisionCard):
  | {
      readonly title: string;
      readonly quote: string | null;
      readonly source: string;
    }
  | undefined {
  if (!answer?.reported || answer.reported.from === "hidden") return undefined;
  const { you, name, reported } = answer;
  const whose = you ? "Your" : `${name ?? "Somebody"}’s`;
  if (reported.from === "dialog")
    return {
      title: `${whose} press, as the agent reported it`,
      quote: null,
      source:
        "The agent says that this was pressed in its own dialog. Jig did not see that itself.",
    };
  return {
    title: `${whose} message, as the agent quoted it`,
    quote: reported.quote,
    source:
      reported.quote === null
        ? "The words of this message are not shown any more."
        : "The quote comes from the agent. Jig did not see the message itself.",
  };
}

function answeredWords(
  { answer }: DecisionCard,
  now: number,
): string | undefined {
  if (!answer) return undefined;
  if (answer.reported) return reportedWords(answer, now);
  const { you, name, atMs, received } = answer;
  const heard = received ? RECEIVED : NOT_RECEIVED;
  return you
    ? `Recorded ${momentWords(atMs, now)}. ${heard}`
    : `${firstWords(name ?? "Somebody", dayWords(atMs, now), false)} ${heard}`;
}

/** An answer that came without this page knowing it. The option chosen here
 * may be another one, so the words never say just "Recorded". */
function otherAnswerWords(draft: Draft, now: number): string | undefined {
  const { latest, found, pick } = draft;
  const late = draft.late && !draft.lost.some(({ act }) => act === "answer");
  if (!latest?.answer) return undefined;
  if (latest.answer.reported) {
    const reported = reportedWords(latest.answer, now, answerName(latest));
    if (!late) return reported;
    const again =
      latest.closedBy !== "newer" &&
      latest.answer.you &&
      pick !== latest.answer.option
        ? " Press again to change it."
        : "";
    return `${reported} ${NOT_RECORDED}${again}`;
  }
  const { you, name, atMs, received } = latest.answer;
  if (!you)
    return late
      ? firstWords(name ?? "Somebody", dayWords(atMs, now))
      : answeredWords(latest, now);
  const when = momentWords(atMs, now);
  if (late)
    return `You answered this ${when}. This press did not change your recorded answer.`;
  const place = found === latest.answerNo ? "" : " elsewhere";
  return `You answered this${place} ${when}. ${received ? RECEIVED : NOT_RECEIVED}`;
}

function waitsWords(card: DecisionCard, now: number): string {
  const { dueAtMs, stopped, words } = card;
  // The card lists what stands still, where the agent named it.
  const says = stopped && !words?.holdsUp.length;
  const due =
    dueAtMs === null
      ? ""
      : dueAtMs < now
        ? ` It was due ${momentWords(dueAtMs, now)}.`
        : ` It is due ${momentWords(dueAtMs, now)}.`;
  return `Waits for your answer.${says ? " Work stands still until then." : ""}${due}`;
}

/** What differs from the version and the answer that the person read. */
function newsWords(draft: Draft, now: number): string | undefined {
  const { read, latest, seen } = draft;
  if (!read || !latest) return undefined;
  if (latest.state !== "open" && latest.state !== "answered") return undefined;
  if (latest.digest !== read.digest || latest.revision !== read.revision)
    return changedWords(latest.revision, read.revision);
  const isLateReport = draft.late && latest.answer?.reported !== undefined;
  return latest.answerNo > seen || isLateReport
    ? otherAnswerWords(draft, now)
    : undefined;
}

function asideWords({ state, laterUntilMs }: DecisionCard, now: number) {
  if (state !== "open" || laterUntilMs === null || laterUntilMs <= now)
    return undefined;
  return `Put aside until ${momentWords(laterUntilMs, now)}. Only you see that.`;
}

/** What came of words or of a request, beside the news of an answer: refused,
 * since the card did not show that answer, or sent after it did. */
function toldWords(draft: Draft): string | undefined {
  const { said, last, latest, seen } = draft;
  if (!said || !last || last.act === "answer" || last.act === "later")
    return undefined;
  const { act, came } = said;
  if (typeof came === "object" && came.code === "already-consumed")
    return withEarlier(
      draft.lost.some((press) => press.act === act)
        ? ""
        : `${SENT[act][1]} not recorded. Send ${act === "words" ? "them" : "it"} again if you still want to.`,
      draft,
    );
  const knew = last.asked.answerSeen;
  return knew > seen && knew === latest?.answerNo
    ? saidWords(draft, said)
    : undefined;
}

/** What changed since the reader's last look, or what their press recorded. */
function recentWords(draft: Draft, now: number, aside: string | undefined) {
  const news = newsWords(draft, now);
  if (news !== undefined) {
    const { said } = draft;
    const came = said?.came;
    const busy =
      typeof came === "object" &&
      (came.code === "rate-limited" || came.code === "hub-busy");
    const told = busy && said ? saidWords(draft, said) : toldWords(draft);
    return [told ? news : withEarlier(news, draft), told, aside]
      .filter(Boolean)
      .join(" ");
  }
  return draft.said && saidWords(draft, draft.said);
}

function withEarlier(text: string, { lost }: Draft): string {
  const acts = [...new Set(lost.map(({ act }) => act))];
  return acts.length
    ? [text, earlierWords(acts)].filter(Boolean).join(" ")
    : text;
}

/** What came of the last press, beside what is not known of the ones before. */
function saidWords(
  draft: Draft,
  { act, came }: NonNullable<Draft["said"]>,
): string {
  const unsure = [...new Set(draft.lost.map((press) => press.act))];
  const takesIt = act !== "answer" || draft.latest?.closedBy !== "newer";
  if (came === "unknown") {
    const others = unsure.filter((one) => one !== act);
    const words = unknownWords(act, takesIt);
    return others.length ? `${words} ${earlierWords(others)}` : words;
  }
  if (came !== "recorded") {
    if (came.code === "press-storage-unavailable")
      return withEarlier(
        `This browser can’t keep this press.${takesIt ? " Allow site storage and try again." : ""}`,
        draft,
      );
    return refusedWords(came.code, act, unsure, came.retryMs, takesIt);
  }
  const recorded =
    act === "explain"
      ? "Recorded: the agent is asked to explain this."
      : "Your words are recorded for the agent.";
  const { latest } = draft;
  if (latest?.closedBy === "protected")
    return withEarlier(
      `${recorded} ${REFUSED["effect-forbidden"]} ${placeWords(latest)}`,
      draft,
    );
  if (unsure.length) return withEarlier(recorded, draft);
  return `${recorded} ${latest?.answer ? "The answer stands." : "The question stays open."}`;
}

/** A card that takes no answer because of a newer release: what came of a press,
 * the answer that counts, and why nobody can answer or change it now. */
function newerWords(
  draft: Draft,
  latest: DecisionCard,
  now: number,
  aside: string | undefined,
): string {
  const { answer } = latest;
  const name = answerName(latest);
  const isNews = newsWords(draft, now) !== undefined;
  const counts = answer?.reported
    ? reportedWords(answer, now, name)
    : answeredWords(latest, now);
  return [
    recentWords(draft, now, aside) ?? withEarlier(aside ?? "", draft),
    !answer?.reported && name && `The answer is “${name}”.`,
    !isNews && counts,
    NEWER,
  ]
    .filter(Boolean)
    .join(" ");
}

/** The one status line of a card. */
export function statusWords(draft: Draft, now: number): string {
  const { read, latest, sending } = draft;
  if (draft.absent) return ABSENT;
  if (!read || !latest) return draft.unread ? UNREAD : WAITING;
  if (sending) return withEarlier("Sending…", draft);
  const { closedBy, state } = latest;
  if (closedBy === "settled")
    return withEarlier(ENDED[state] ?? "This question is closed.", draft);
  const aside = asideWords(latest, now);
  if (closedBy === "newer") return newerWords(draft, latest, now, aside);
  const recent = recentWords(draft, now, aside);
  if (recent !== undefined) return recent;
  if (closedBy === "protected")
    return withEarlier(`${CLOSED.protected} ${placeWords(latest)}`, draft);
  if (closedBy !== null) return withEarlier(CLOSED[closedBy], draft);
  return withEarlier(
    answeredWords(latest, now) ?? aside ?? waitsWords(latest, now),
    draft,
  );
}

/** The line at the button: what one press does, and after a press what came of
 * it, since the status line may be out of sight by then. */
export function noteWords(draft: Draft, now: number): string {
  const { read, latest, said, sending } = draft;
  if (!read || !latest || sending) return "";
  const stands = latest.answer && latest.answerNo <= draft.seen;
  if (latest.closedBy === "settled") return "";
  const news = newsWords(draft, now);
  const came = stands || said !== undefined || news || draft.lost.length > 0;
  const status = came ? statusWords(draft, now) : "";
  if (latest.closedBy !== null || news !== undefined) return status;
  if (stands) return `${status} To change it, choose another option.`;
  return (
    status ||
    `One press sends it, and you can change it afterwards. ${CAN_BE_UNDONE}`
  );
}

/** What waits, named by whether it still does. */
export function waitsTitle({
  answer,
  stopped,
}: {
  readonly answer: unknown;
  readonly stopped: boolean;
}): string {
  if (answer) return "What waited for this";
  return stopped ? "Stands still until then" : "Waits for this";
}

/** What Jig knows of an answer's effect, for whoever wants to change it. */
export function effectWords({ answer, cited }: DecisionCard): string {
  if (!answer) return "";
  const refers =
    cited === 0
      ? "No other question, issue or pull request depends on it."
      : `${cited} ${cited === 1 ? "question, issue or pull request depends" : "questions, issues and pull requests depend"} on it.`;
  const heard = answer.reported
    ? "The agent has this answer from the chat"
    : answer.received
      ? "The agent has received this answer"
      : "The agent has not received this answer yet";
  return `${heard}. ${refers} You can change it. That stops nothing by itself.`;
}
