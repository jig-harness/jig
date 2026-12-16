/**
 * A parked need's picks, notes and own words as one card holds them: what
 * each row's answer is, which decision the keys act on, the card's own keys
 * (sent as `CARD_KEY`), and its commits: Copy (`CARD_COMMIT`, the Copy button
 * and the palette alike) and Send (`send.tsx`). Each takes a second step while
 * a guarded pick is among the answers, and is held back while a row's answer
 * cannot be sent.
 */
import {
  type FocusEvent,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import { cardAnswerIds, currentAnswers, useAnswers } from "./answers.ts";
import { confirmationSignature, needsConfirmation } from "./confirmation.ts";
import { credentialFor, useKeptTokens } from "./forge-token.ts";
import { announce, copyText } from "./copy.tsx";
import { CARD_COMMIT, CARD_KEY, type CardKey, PALETTE_DONE } from "./keys.ts";
import type { NeedView } from "./needs-view.ts";
import {
  type CardCommit,
  cardCommit,
  currentIndex,
  type Held,
  type KeptAnswer,
  lastPicked,
  nextOpen,
  type RowAnswer,
  type RowOption,
  rowAnswer,
  withoutPick,
  withPick,
  withText,
} from "./picking.ts";
import { groupCommit } from "./question-group-commit.ts";

export type Field = "note" | "free";

/** How a card's answers are committed: copied to paste, or sent from the page. */
export type Commit = "copy" | "send";

export interface Picking {
  answers: RowAnswer[];
  commit: CardCommit;
  /** The decision the keys act on, by its place in the rows. */
  current: number;
  /** The commit whose first step has shown the guarded picks, so its next press commits; `null` when none has. */
  confirming: Commit | null;
  /** Whether this browser stores the answers, rather than holding them only while the page is open. */
  saved: boolean;
  /** The field the person is writing in, opened by `r` or its button. */
  editing: { key: string; field: Field } | null;
  pick: (index: number, option: RowOption) => void;
  clear: (index: number) => void;
  undo: () => void;
  openField: (index: number, field: Field) => void;
  closeField: () => void;
  setText: (index: number, field: Field, text: string) => void;
  /** Asked before each copy: the comment to copy now, else `null` after saying why or what comes first. */
  gate: () => string | null;
  /** Asked before each send, as `gate` is before a copy: what to send now, which holds a pick. */
  sendGate: () => CardCommit | null;
  /** Ends a commit's first step: a pick changed elsewhere, or the card lost focus. */
  disarm: () => void;
}

/** Which token the card's Send would post with now; a card with no Send has none. */
function sendCredential(need: NeedView): string {
  if (need.group !== undefined)
    return need.group.members
      .map((member) => credentialFor(member.repo))
      .join("\n");
  return "to" in need.send ? credentialFor(need.send.to.repo) : "";
}

/** Where a decision is, as a pick announces it. */
function placeOf(need: NeedView, index: number): string {
  const total = need.rows.length;
  return total > 1 ? `decision ${index + 1} of ${total}` : need.target;
}

/** A commit's first step: for which answers it showed the guarded picks, and which commit it was. */
interface Armed {
  sign: string;
  commit: Commit;
}

const NONE_LEFT: ReadonlySet<string> = new Set();

/** A card's blur handler: Copy's or Send's first step lasts while focus stays on the card, or in the palette that copies it. */
export function disarmOnLeave(
  picking: Pick<Picking, "disarm">,
): (event: FocusEvent<HTMLElement>) => void {
  return (event) => {
    const to = event.relatedTarget;
    if (
      to instanceof Element &&
      (event.currentTarget.contains(to) ||
        to.closest(".palette, .clip") !== null)
    )
      return;
    picking.disarm();
  };
}

/**
 * The card's picking. On a question group's card, `left` names the targets
 * the person left out (by their own card's key), which its commits skip.
 */
export function usePicking(
  need: NeedView,
  card: RefObject<HTMLElement | null>,
  left: ReadonlySet<string> = NONE_LEFT,
): Picking {
  useKeptTokens();
  const ids = cardAnswerIds(need);
  const [kept, change, saved] = useAnswers(ids);
  const answers = need.rows.map((row, i) => rowAnswer(row, kept[i] ?? null));
  const commitOf = (from: ReadonlyArray<KeptAnswer | null>): CardCommit =>
    need.group === undefined
      ? cardCommit(
          need.rows,
          need.rows.map((row, i) => rowAnswer(row, from[i] ?? null)),
        )
      : groupCommit(need.group, need.rows, from, left);
  const commit = commitOf(kept);
  const [held, setHeld] = useState<Held | null>(null);
  // Keys can come faster than the card draws, so they read the held decision and the kept answers as they are now.
  const heldNow = useRef<Held | null>(null);
  const answersNow = () => {
    const now = currentAnswers(ids);
    return need.rows.map((row, i) => rowAnswer(row, now[i] ?? null));
  };
  const currentNow = () =>
    currentIndex(need.rows, answersNow(), heldNow.current);
  const [editing, setEditing] = useState<Picking["editing"]>(null);
  const [armed, setArmedState] = useState<Armed | null>(null);
  const armedNow = useRef<Armed | null>(null);
  const setArmed = (to: Armed | null) => {
    armedNow.current = to;
    setArmedState(to);
  };
  const current = currentIndex(need.rows, answers, held);
  const credential = sendCredential(need);
  const signature = confirmationSignature(need, answers, credential, left);
  const confirming =
    armed !== null &&
    armed.sign === signature &&
    (armed.commit === "send" || commit.guarded.length > 0)
      ? armed.commit
      : null;

  const hold = (index: number) => {
    const row = need.rows[index];
    if (row === undefined) return;
    heldNow.current = { key: row.key, digest: row.framing.digest };
    setHeld(heldNow.current);
  };

  const update = (index: number, next: ReturnType<typeof withoutPick>) => {
    const id = ids[index];
    if (id !== undefined) change(id, next);
  };

  const keptNow = (index: number) => {
    const id = ids[index];
    return id === undefined ? null : (currentAnswers([id])[0] ?? null);
  };

  const pick = (index: number, option: RowOption) => {
    const row = need.rows[index];
    if (row === undefined) return;
    update(index, withPick(row, keptNow(index), option, Date.now()));
    // A pick that changes ends Copy's first step, even when it comes back to the same option.
    setArmed(null);
    hold(nextOpen(answersNow(), index));
    announce(
      `Picked ${option.name} for ${placeOf(need, index)}${option.guarded ? "; copying it takes a second step" : ""}`,
    );
  };

  const clear = (index: number) => {
    const row = need.rows[index];
    const was = answersNow()[index]?.pick;
    if (row === undefined || was == null) return;
    update(index, withoutPick(row, keptNow(index), Date.now()));
    setArmed(null);
    hold(index);
    announce(`Cleared the pick of ${was.name} for ${placeOf(need, index)}`);
  };

  const undo = () => {
    const last = lastPicked(answersNow());
    if (last === null) announce("No pick to undo on this card");
    else clear(last);
  };

  const openField = (index: number, field: Field) => {
    const row = need.rows[index];
    if (row === undefined) return;
    hold(index);
    const toggle = card.current?.querySelector<HTMLButtonElement>(
      '[data-card-toggle][aria-expanded="false"]',
    );
    toggle?.click();
    setEditing({ key: row.key, field });
  };

  const setText = (index: number, field: Field, text: string) => {
    const row = need.rows[index];
    if (row !== undefined) {
      update(index, withText(row, keptNow(index), field, text, Date.now()));
      setArmed(null);
    }
  };

  /** What to commit now, or `null` when a row holds it back, nothing is picked to send, or its first step is still to show. */
  const commitNow = (how: Commit): CardCommit | null => {
    const fresh = answersNow();
    const now = commitOf(currentAnswers(ids));
    const [fault] = now.faults;
    const not = how === "copy" ? "Not copied" : "Not sent";
    if (fault !== undefined) {
      announce(
        `${not}: ${placeOf(need, fault.place - 1)} cannot be sent: ${fault.fault}`,
      );
      return null;
    }
    // Send posts only what a person picked: never an approval nobody picked, nor the starting line.
    if (how === "send" && now.picked === 0) {
      announce(
        `${not}: Send needs an option picked on ${need.target}; pick one, or copy the card to paste it`,
      );
      return null;
    }
    const sign = confirmationSignature(need, fresh, sendCredential(need), left);
    const held = armedNow.current;
    if (
      needsConfirmation(how, now.guarded.length) &&
      (held === null || held.sign !== sign || held.commit !== how)
    ) {
      setArmed({ sign, commit: how });
      const again =
        how === "copy" ? "Copy again to copy" : "Send again to send";
      announce(
        `Check first: ${now.guarded.map((g) => `${g.option.name} for ${placeOf(need, g.place - 1)}`).join(", ")}. ${again}.`,
      );
      return null;
    }
    setArmed(null);
    return now;
  };

  /** Picks the option the key numbers, or says why it cannot. */
  const pickNumbered = (index: number, number: number) => {
    const row = need.rows[index];
    const option = row?.options.find((o) => o.number === number);
    if (row !== undefined && !row.structured)
      announce(
        `${placeOf(need, index)} takes answers in your own words only; press r to write one`,
      );
    else if (option === undefined)
      announce(
        row === undefined || row.options.length === 0
          ? "This decision has no options to pick; press r to answer in your own words"
          : `${placeOf(need, index)} has no option ${number}`,
      );
    else pick(index, option);
  };

  const onKey = (key: CardKey) => {
    const current = currentNow();
    if (key.kind === "decision") {
      const to = Math.min(need.rows.length - 1, Math.max(0, current + key.by));
      hold(to);
      announce(`${placeOf(need, to)}: ${need.rows[to]?.question ?? ""}`);
    } else if (key.kind === "undo") undo();
    else if (key.kind === "words")
      openField(current, answersNow()[current]?.pick == null ? "free" : "note");
    else pickNumbered(current, key.number);
  };

  // The card's listeners read the newest render's handlers.
  const disarm = () => {
    if (armedNow.current !== null) setArmed(null);
  };
  const latest = useRef({ onKey, commitNow, disarm });
  latest.current = { onKey, commitNow, disarm };
  const picks = need.rows.length > 0;
  useEffect(() => {
    const element = card.current;
    if (element === null || !picks) return;
    const onCardKey = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      event.preventDefault();
      latest.current.onKey(event.detail as CardKey);
    };
    const onCommit = (event: Event) => {
      event.preventDefault();
      const text = latest.current.commitNow("copy")?.text ?? null;
      if (text !== null) void copyText(text, element);
    };
    // The palette ran nothing on this card, or another card's entry: this card's first step ends.
    const onPaletteDone = (event: Event) => {
      if (event instanceof CustomEvent && event.detail !== element.dataset.card)
        latest.current.disarm();
    };
    element.addEventListener(CARD_KEY, onCardKey);
    element.addEventListener(CARD_COMMIT, onCommit);
    document.addEventListener(PALETTE_DONE, onPaletteDone);
    return () => {
      element.removeEventListener(CARD_KEY, onCardKey);
      element.removeEventListener(CARD_COMMIT, onCommit);
      document.removeEventListener(PALETTE_DONE, onPaletteDone);
    };
  }, [card, picks]);

  // A confirmation does not survive its card's token, questionId, optionVersion, or receiver changing,
  // even if a flapping snapshot later returns the earlier signature.
  const signatureSeen = useRef(signature);
  useEffect(() => {
    if (signatureSeen.current === signature) return;
    signatureSeen.current = signature;
    latest.current.disarm();
  }, [signature]);

  // A field `r` or its button opened takes focus once it is drawn.
  useEffect(() => {
    if (editing === null) return;
    card.current
      ?.querySelector<HTMLElement>(
        `[data-field="${CSS.escape(`${editing.key} ${editing.field}`)}"]`,
      )
      ?.focus();
  }, [card, editing]);

  return {
    answers,
    commit,
    current,
    confirming,
    saved,
    editing,
    pick,
    clear,
    undo,
    openField,
    closeField: () => setEditing(null),
    setText,
    gate: () => commitNow("copy")?.text ?? null,
    sendGate: () => commitNow("send"),
    disarm,
  };
}
