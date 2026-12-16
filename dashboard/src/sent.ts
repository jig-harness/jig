/**
 * What this browser sent for a card: the comment, its links and the login it
 * was sent as, kept in this browser alone under the card's repository and
 * target, so the card says "Sent here" with the link and the login until the
 * next tick reads the answer and the card goes. Forgotten after `KEPT_MS`, as the answers are.
 */
import { useSyncExternalStore } from "react";
import { keptKeys, readKeptRecord, writeKept } from "./kept.ts";

const PREFIX = "sent:";
const KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/** One comment this browser posted for a card. */
export interface SentHere {
  /** The comment's text, as Copy would take it. */
  text: string;
  /** Each comment's link, one per decision it answered. */
  urls: string[];
  at: number;
  /** The login of the token it was sent with; absent from a send kept before the page named it. */
  login?: string;
  /** Durable Inbox question IDs bound to this browser submission, when known. */
  questionIds?: string[];
  /** Durable Inbox option versions bound to this browser submission, when known. */
  optionVersions?: string[];
}

const held = new Map<string, SentHere>();
const listeners = new Set<() => void>();
let revision = 0;

function changed(): void {
  revision++;
  for (const listener of listeners) listener();
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) &&
    value.every((entry) => typeof entry === "string" && entry !== "")
    ? (value as string[])
    : undefined;
}

/** What is kept under `key`, when it is a send this page kept. */
function storedSent(key: string): SentHere | null {
  const { text, urls, at, login, questionIds, optionVersions } =
    readKeptRecord(key) ?? {};
  const qIds = stringList(questionIds);
  const optVers = stringList(optionVersions);
  return typeof text === "string" &&
    Array.isArray(urls) &&
    urls.length > 0 &&
    urls.every(
      (u) => typeof u === "string" && u.startsWith("https://github.com/"),
    ) &&
    typeof at === "number"
    ? {
        text,
        urls: urls as string[],
        at,
        ...(typeof login === "string" && login !== "" ? { login } : {}),
        ...(qIds === undefined ? {} : { questionIds: qIds }),
        ...(optVers === undefined ? {} : { optionVersions: optVers }),
      }
    : null;
}

/** Whether a send is still kept at `nowMs`. */
function fresh(sent: SentHere | null, nowMs: number): sent is SentHere {
  return sent !== null && nowMs - sent.at <= KEPT_MS;
}

function idOf(repo: string, target: string): string {
  return `${PREFIX}${repo} ${target}`;
}

function read(id: string, nowMs: number): SentHere | null {
  const sent = held.has(id) ? (held.get(id) ?? null) : storedSent(id);
  return fresh(sent, nowMs) ? sent : null;
}

/** Extracts durable `questionIds` and `optionVersions` for posted decision keys. */
export function postedInboxBindings(
  rows: ReadonlyArray<{
    key: string;
    inbox?: { questionId: string; optionVersion: string } | undefined;
  }>,
  postedKeys: ReadonlySet<string>,
): { questionIds: string[]; optionVersions: string[] } {
  const matched = rows.filter((row) => postedKeys.has(row.key));
  return {
    questionIds: matched.flatMap((row) =>
      row.inbox?.questionId ? [row.inbox.questionId] : [],
    ),
    optionVersions: matched.flatMap((row) =>
      row.inbox?.optionVersion ? [row.inbox.optionVersion] : [],
    ),
  };
}

/** Keeps what was sent for a card; held for the page when storage refuses it. */
export function keepSent(repo: string, target: string, sent: SentHere): void {
  const id = idOf(repo, target);
  // Do not revive an older receipt when a full store rejects this write.
  if (!writeKept(id, JSON.stringify(sent))) writeKept(id, null);
  held.set(id, sent);
  changed();
}

/** Forgets what was sent longer ago than `KEPT_MS`, and anything under the prefix that is not a send. */
export function forgetOldSends(nowMs: number): void {
  for (const [id, sent] of held) if (!fresh(sent, nowMs)) held.delete(id);
  for (const key of keptKeys(PREFIX))
    if (!fresh(storedSent(key), nowMs)) writeKept(key, null);
}

/** What this browser sent for a card, followed as it changes. */
export function useSentHere(repo: string, target: string): SentHere | null {
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => revision,
    () => revision,
  );
  return read(idOf(repo, target), Date.now());
}
