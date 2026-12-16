/**
 * Send: a card's answers posted from this browser, as the person, on the pull
 * request or GitHub issue its station reads them from. Each decision the card answers
 * goes as its own comment, the `drive-answer` record `jig send` writes
 * (`shared/decisions/answer-record.ts`): the answer line Copy takes for it,
 * any note line, and the hidden record naming the person's login and
 * `BROWSER_HOST` as its writer. It posts through GitHub's API with the token
 * the person pasted here for the target's owner (`forge-token.ts`,
 * `github.ts`); the dashboard's server never sees the tokens or the comments.
 *
 * Send posts only once an option is picked on the card: an approval nobody
 * picked is Copy's alone. Every Send confirms its target and text on the second step.
 * A card whose station cannot read an answer comment, whose target
 * is not on github.com, or a page served over plain HTTP outside
 * loopback (`transportFault`) has no Send and says why.
 *
 * The page keeps one token per GitHub account, each naming the repository
 * owners it answers for, and a card sends with the token for its target
 * repository's owner (`token-owners.ts`); a card whose owner no token answers
 * for has no Send and says so. The settings panel (`send-settings.tsx`) takes
 * the tokens, tests each by asking GitHub who it signs in as, and forgets
 * each on its own.
 */
import { Send } from "lucide-react";
import { useState } from "react";
import { cardAnswerComments } from "../../plugin/shared/decisions/answer-record.ts";
import { BROWSER_HOST } from "../../plugin/shared/records/writer-shape.ts";
import { announce } from "./copy.tsx";
import { credentialFor, tokenForRepo, useKeptTokens } from "./forge-token.ts";
import { postComment, sendRefusal } from "./github.ts";
import type { NeedView } from "./needs-view.ts";
import type { LocalSendStatus } from "./relay-inbox-model.ts";
import { type SendTarget, transportFault } from "./send-target.ts";
import { watchAnswer } from "./send-watch.ts";
import { keepSent, postedInboxBindings, useSentHere } from "./sent.ts";
import {
  finishSend,
  heldBack,
  isDecisionUncertain,
  type SendState,
  sendKeyOf,
  settleSend,
  startSend,
  useSendState,
} from "./send-record.ts";
import {
  credentialOf,
  type KeptToken,
  ownerOf,
  tokenFor,
} from "./token-owners.ts";
import type { Picking } from "./use-picking.ts";

/** Why this page cannot send from the address it was served at; `null` when it can. */
export function pageTransportFault(): string | null {
  return transportFault(window.location);
}

type Phase =
  | { kind: "idle" }
  | { kind: "sending"; keys: ReadonlySet<string> }
  | {
      kind: "failed";
      reason: string;
      failedKey: string | null;
      failedKind: "failed" | "refused" | "indeterminate";
    };

function sendKey(need: NeedView): string {
  return sendKeyOf(need.repo, need.target);
}

/** Per-decision local send status, keeping untouched and already-posted rows isolated from failures on another decision. */
export function decisionSendStatus(input: {
  phase: Phase;
  sending: SendState | null;
  uncertainReason: string | null;
  login: string | null;
  decisionKey: string;
}): LocalSendStatus | null {
  const { phase, sending, uncertainReason, login, decisionKey } = input;
  if (phase.kind === "sending") {
    return phase.keys.has(decisionKey) ? { kind: "sending", login } : null;
  }
  if (sending === "sending") {
    return { kind: "sending", login };
  }
  if (isDecisionUncertain(sending, login, decisionKey)) {
    return { kind: "indeterminate", detail: uncertainReason, login };
  }
  if (phase.kind === "failed" && phase.failedKey === decisionKey) {
    return { kind: phase.failedKind, detail: phase.reason, login };
  }
  return null;
}

/** A card's Send: how to start it, and what it is doing; `null` when the card has none. */
export interface Sending {
  to: SendTarget;
  /** The login of the token that answers for the target's owner; empty when none does now. */
  login: string;
  /** Whether a kept token answers for the target's owner now, so Send can start; what an earlier send did shows either way. */
  available: boolean;
  phase: Phase;
  /** Whether an option is picked, so a press sends. */
  ready: boolean;
  /** Whether the last send may have posted, so the person checks the pull request before sending that answer again. */
  uncertain: boolean;
  /** Why an earlier send may have posted, while it is unchecked. */
  uncertainReason: string | null;
  /** Per-decision send status so multi-decision cards never smear failures or in-flight state onto untouched decisions. */
  statusFor: (decisionKey: string) => LocalSendStatus | null;
  send: () => void;
  /** The person checked the pull request: lets the held-back answer send again. */
  checked: () => void;
}

/** The refusals `sendRefusal` says posted nothing; any other outcome may have created the comment. */
const POSTED_NOTHING = new Set([401, 403, 404, 410, 422]);

/** What the person is told of the rest of a card when one of its comments was refused. */
function partialNote(
  done: number,
  key: string,
  uncertain: boolean,
  rest: Array<{ key: string }>,
): string {
  const parts: string[] = [];
  if (done > 0) parts.push("the answers before it were posted");
  if (uncertain) parts.push(`${key} may or may not have been posted`);
  else parts.push(`${key} was refused and not posted`);
  if (rest.length > 0)
    parts.push(`not attempted: ${rest.map((c) => c.key).join(", ")}`);
  const said = parts.join("; ");
  return said === "" ? "" : ` ${said.charAt(0).toUpperCase()}${said.slice(1)}.`;
}

/**
 * Posts each comment in order, into `urls` so the links posted survive a
 * failure; why the first refused one was not, and whether that one may
 * nevertheless have been posted. It stops before the next comment once
 * `held` says the token it sends with was forgotten, replaced or no longer
 * answers for the target's owner.
 */
export async function postAll(
  token: string,
  to: SendTarget,
  comments: Array<{ key: string; body: string }>,
  urls: string[],
  held: () => boolean,
): Promise<{
  refused: string | null;
  uncertain: boolean;
  /** The decision whose comment may have posted; `null` when none. */
  uncertainKey: string | null;
  /** The exact decision refused by GitHub (non-uncertain HTTP refusal), when any. */
  refusedKey?: string;
}> {
  for (const comment of comments) {
    if (!held()) {
      const refusedKey = comments[urls.length]?.key;
      return {
        refused: `The token was forgotten, replaced or now answers for another owner, so the rest was not attempted: ${comments
          .slice(urls.length)
          .map((c) => c.key)
          .join(", ")}.`,
        uncertain: false,
        uncertainKey: null,
        ...(refusedKey === undefined ? {} : { refusedKey }),
      };
    }
    const posted = await postComment(token, to, comment.body);
    if (!posted.ok) {
      const uncertain =
        posted.status === null || !POSTED_NOTHING.has(posted.status);
      const rest = comments.slice(urls.length + 1);
      const note = partialNote(urls.length, comment.key, uncertain, rest);
      return {
        refused: `${sendRefusal(posted, to)}${note}`,
        uncertain,
        uncertainKey: uncertain ? comment.key : null,
        ...(uncertain ? {} : { refusedKey: comment.key }),
      };
    }
    urls.push(posted.value);
  }
  return { refused: null, uncertain: false, uncertainKey: null };
}

/** The card's Send with a kept token for its target's owner, a station-readable github.com target and a safe page transport. */
export function useSend(need: NeedView, picking: Picking): Sending | null {
  const { tokens } = useKeptTokens();
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const key = sendKey(need);
  const sending = useSendState(key);
  if (!("to" in need.send) || pageTransportFault() !== null) return null;
  const to = need.send.to;
  const chosen = tokenFor(tokens, ownerOf(to.repo));
  const send = () => {
    if (phase.kind === "sending" || sending === "sending") return;
    const commit = picking.sendGate();
    // The token may have been forgotten, replaced or remapped in another tab since the card drew.
    const token = tokenForRepo(to.repo);
    if (commit === null || token === null) return;
    if (heldBack(sending, token.login, commit.answers)) return;
    const comments = cardAnswerComments(
      commit.answers,
      to.number,
      { login: token.login, host: BROWSER_HOST },
      new Date().toISOString(),
    );
    const urls: string[] = [];
    const credential = credentialOf(token);
    const earlierUncertain = startSend(key);
    const sendingKeys = new Set(commit.answers.map((a) => a.key));
    setPhase({ kind: "sending", keys: sendingKeys });
    announce(`Sending the answers for ${need.target} as ${token.login}`);
    // What was posted: the whole answer, or only the comments that went, so a
    // reload never reads a partial send as the card's whole answer.
    const sentText = (done: number) =>
      done === comments.length
        ? commit.text
        : comments
            .slice(0, done)
            .map((c) => c.body)
            .join("\n\n");
    const settle = (
      refused: string | null,
      uncertainKey: string | null,
      refusedKey: string | null = null,
    ) => {
      if (urls.length > 0) {
        const { questionIds, optionVersions, decisions } = postedInboxBindings(
          need.rows,
          commit.answers,
          urls,
        );
        watchAnswer(need.repo, need.target, urls, undefined, questionIds);
        keepSent(need.repo, need.target, {
          text: sentText(urls.length),
          urls,
          at: Date.now(),
          login: token.login,
          ...(questionIds.length > 0 ? { questionIds } : {}),
          ...(optionVersions.length > 0 ? { optionVersions } : {}),
          ...(decisions.length > 0 ? { decisions } : {}),
        });
      }
      settleSend(
        key,
        earlierUncertain,
        token.login,
        commit.answers,
        urls.length,
        uncertainKey,
        refused,
      );
      if (refused === null) {
        setPhase({ kind: "idle" });
        announce(`Sent the answers for ${need.target} as ${token.login}`);
        return;
      }
      setPhase({
        kind: "failed",
        reason: refused,
        failedKey: uncertainKey ?? refusedKey,
        failedKind:
          uncertainKey !== null
            ? "indeterminate"
            : refusedKey !== null
              ? "refused"
              : "failed",
      });
      announce(`Not sent: ${refused}`);
    };
    void postAll(
      token.token,
      to,
      comments,
      urls,
      () => credentialFor(to.repo) === credential,
    ).then(
      ({ refused, uncertainKey, refusedKey }) =>
        settle(refused, uncertainKey, refusedKey ?? null),
      () =>
        settle(
          "The page lost the connection to GitHub mid-send. Open the linked target and check before sending again.",
          comments[urls.length]?.key ??
            comments[comments.length - 1]?.key ??
            null,
        ),
    );
  };
  // The latest send's own result shows first; the uncertainty that outlives
  // it shows beside it (`uncertainReason`), or alone once nothing failed.
  const uncertainReason =
    sending !== null && sending !== "sending" ? sending.uncertain : null;
  const currentPhase: Phase =
    sending === "sending"
      ? phase.kind === "sending"
        ? phase
        : { kind: "sending", keys: new Set<string>() }
      : phase.kind === "failed" || uncertainReason === null
        ? phase
        : {
            kind: "failed",
            reason: uncertainReason,
            failedKey: null,
            failedKind: "indeterminate",
          };
  const activeLogin = chosen?.login ?? null;
  return {
    to,
    login: chosen?.login ?? "",
    available: chosen !== null,
    phase: currentPhase,
    ready: picking.commit.picked > 0,
    uncertain: uncertainReason !== null,
    uncertainReason,
    statusFor: (decisionKey) =>
      decisionSendStatus({
        phase,
        sending,
        uncertainReason,
        login: activeLogin,
        decisionKey,
      }),
    send,
    checked: () => {
      finishSend(key, null);
      setPhase({ kind: "idle" });
    },
  };
}

/** The Send button beside Copy, named by what it posts; held back until an option is picked. */
export function SendButton({
  need,
  sending,
  confirm = false,
}: {
  need: NeedView;
  sending: Sending;
  /** The check panel's second step, rather than the first press. */
  confirm?: boolean;
}) {
  const busy = sending.phase.kind === "sending";
  const label = busy
    ? "Sending…"
    : confirm
      ? "Confirm send"
      : "Send the answers";
  const aria = confirm
    ? `Confirm and send the answers for ${need.target} as ${sending.login}`
    : `Send the answers for ${need.target} as ${sending.login}`;
  return (
    <button
      type="button"
      className="copy send"
      aria-label={aria}
      title={sending.ready ? aria : "Pick an option to send"}
      aria-disabled={busy || !sending.ready}
      onClick={sending.send}
    >
      <Send size={14} aria-hidden="true" />
      <span className="copyLabel">{label}</span>
    </button>
  );
}

/** The links this browser posted, as one sentence. */
function SentLinks({ urls }: { urls: string[] }) {
  return (
    <>
      {urls.map((url, i) => (
        <span key={url}>
          {i === 0 ? "" : ", "}
          <a href={url} target="_blank" rel="noreferrer noopener">
            {urls.length === 1 ? "open the comment" : `comment ${i + 1}`}
          </a>
        </span>
      ))}
    </>
  );
}

/** Under the copy row: what this browser sent, why the last send failed, what Send waits for, and who it sends as where the park names someone else. */
export function SendSaid({
  need,
  sending,
  text,
}: {
  need: NeedView;
  sending: Sending;
  /** The comment Copy takes now. */
  text: string;
}) {
  const sent = useSentHere(need.repo, need.target);
  const other =
    sending.available &&
    need.people.length > 0 &&
    !need.people.some((p) => p.toLowerCase() === sending.login.toLowerCase());
  if (
    sent === null &&
    sending.phase.kind !== "failed" &&
    sending.ready &&
    !other &&
    !sending.uncertain
  )
    return null;
  return (
    <div className="sendSaid sm">
      {sent === null ? null : (
        <p className="sentHere">
          {sent.text === text ? "Sent here" : "An earlier answer was sent here"}
          {sent.login === undefined ? null : (
            <>
              {" "}
              as <span className="m">{sent.login}</span>
            </>
          )}
          : <SentLinks urls={sent.urls} />. The next tick reads it.
        </p>
      )}
      {sending.phase.kind === "failed" ? (
        <p className="decFault" role="alert">
          Not sent: {sending.phase.reason}
        </p>
      ) : null}
      {sending.uncertainReason !== null &&
      sending.phase.kind === "failed" &&
      sending.phase.reason !== sending.uncertainReason ? (
        <p className="decFault" role="alert">
          Still unchecked: {sending.uncertainReason}
        </p>
      ) : null}
      {sending.uncertain ? (
        <div className="copyRow">
          <button type="button" className="fbtn" onClick={sending.checked}>
            I checked the linked target; allow Send again
          </button>
        </div>
      ) : null}
      {sending.ready ? null : (
        <p className="mut sendWaits">
          Send posts once you pick an option; Copy takes the card as it is.
        </p>
      )}
      {other ? (
        <p className="mut">
          Sends as <span className="m">{sending.login}</span>; this waits on{" "}
          <span className="m">{need.people.join(", ")}</span>. The drive counts
          an answer from anyone who can write to {need.repo}.
        </p>
      ) : null}
    </div>
  );
}

/** A card explains its missing Send and points to the token settings before a person picks. */
export function NoSend({ need }: { need: NeedView }) {
  const { tokens } = useKeptTokens();
  return (
    <NoSendReason need={need} tokens={tokens} fault={pageTransportFault()} />
  );
}

export function NoSendReason({
  need,
  tokens,
  fault,
}: {
  need: NeedView;
  tokens: readonly KeptToken[];
  fault: string | null;
}) {
  const absent = "absent" in need.send ? need.send.absent : fault;
  if (absent !== null) return <p className="sm mut noSend">{absent}</p>;
  if (need.rows.length === 0 || !("to" in need.send)) return null;
  if (tokens.length === 0)
    return (
      <p className="sm mut noSend">
        Paste a GitHub token to send from this browser: open “Send from here”
        above, then Test and keep.
      </p>
    );
  const owner = ownerOf(need.send.to.repo);
  return tokenFor(tokens, owner) !== null ? null : (
    <p className="sm mut noSend">
      No Send here: none of the tokens kept in this browser answers for{" "}
      <span className="m">{owner}</span>. Open the Send settings above and name{" "}
      {owner} on a token, or add a token for it; Copy works.
    </p>
  );
}
