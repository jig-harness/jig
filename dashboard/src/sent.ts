/**
 * What this browser sent for a card: the comment, its links, per-decision
 * durable bindings, and the login it was sent as, kept in this browser alone
 * under the card's repository and target. Forgotten after `KEPT_MS`, as the
 * answers are.
 */
import { useSyncExternalStore } from "react";
import { isRecord } from "../../plugin/shared/guards.ts";
import { keptKeys, readKeptRecord, writeKept } from "./kept.ts";

const PREFIX = "sent:";
const KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/** One posted decision binding paired with its exact comment URL. */
export interface SentDecision {
  key: string;
  questionId?: string;
  optionVersion?: string;
  url: string;
}

/** One comment (or card batch) this browser posted for a card. */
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
  /** Per-decision paired bindings and exact comment URLs for multi-decision cards. */
  decisions?: SentDecision[];
}

const held = new Map<string, SentHere>();
const listeners = new Set<() => void>();
let revision = 0;

function changed(): void {
  revision++;
  for (const listener of listeners) listener();
}

/** Extracts the leading URL token from a reference that may carry a trailing timestamp (`"${url} ${at}"`). */
export function extractReferenceUrl(
  reference: string | null | undefined,
): string | null {
  if (reference == null) return null;
  const trimmed = reference.trim();
  if (trimmed === "") return null;
  const token = trimmed.split(/\s+/, 1)[0];
  return token && token !== "" ? token : null;
}

/** Extracts the trailing ISO timestamp (ms) from a `"${url} ${at}"` reference, or `NaN` when absent/invalid. */
export function extractReferenceTimeMs(
  reference: string | null | undefined,
): number {
  if (reference == null) return Number.NaN;
  const parts = reference.trim().split(/\s+/);
  if (parts.length < 2) return Number.NaN;
  const last = parts[parts.length - 1];
  return last === undefined ? Number.NaN : Date.parse(last);
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) &&
    value.every((entry) => typeof entry === "string" && entry !== "")
    ? (value as string[])
    : undefined;
}

function parseSentDecision(entry: unknown): SentDecision | null {
  if (!isRecord(entry)) return null;
  const { key, questionId, optionVersion, url } = entry;
  if (
    typeof key !== "string" ||
    key === "" ||
    typeof url !== "string" ||
    !url.startsWith("https://github.com/")
  ) {
    return null;
  }
  return {
    key,
    url,
    ...(typeof questionId === "string" && questionId !== ""
      ? { questionId }
      : {}),
    ...(typeof optionVersion === "string" && optionVersion !== ""
      ? { optionVersion }
      : {}),
  };
}

function decisionList(value: unknown): SentDecision[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const parsed = value.map(parseSentDecision);
  return parsed.every((item): item is SentDecision => item !== null)
    ? parsed
    : undefined;
}

/** What is kept under `key`, when it is a send this page kept. */
function storedSent(key: string): SentHere | null {
  const { text, urls, at, login, questionIds, optionVersions, decisions } =
    readKeptRecord(key) ?? {};
  const qIds = stringList(questionIds);
  const optVers = stringList(optionVersions);
  const decs = decisionList(decisions);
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
        ...(decs === undefined ? {} : { decisions: decs }),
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

/** Pairs each posted decision answer with its exact `questionId`, `optionVersion`, and comment URL. */
export function postedInboxBindings(
  rows: ReadonlyArray<{
    key: string;
    inbox?: { questionId: string; optionVersion: string } | undefined;
  }>,
  postedAnswers: ReadonlyArray<{ key: string }>,
  urls: readonly string[],
): {
  questionIds: string[];
  optionVersions: string[];
  decisions: SentDecision[];
} {
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const decisions: SentDecision[] = [];
  const questionIds: string[] = [];
  const optionVersions: string[] = [];
  for (let i = 0; i < urls.length; i += 1) {
    const answer = postedAnswers[i];
    const url = urls[i];
    if (answer === undefined || url === undefined) continue;
    const inbox = byKey.get(answer.key)?.inbox;
    decisions.push({
      key: answer.key,
      url,
      ...(inbox?.questionId ? { questionId: inbox.questionId } : {}),
      ...(inbox?.optionVersion ? { optionVersion: inbox.optionVersion } : {}),
    });
    if (inbox?.questionId) questionIds.push(inbox.questionId);
    if (inbox?.optionVersion) optionVersions.push(inbox.optionVersion);
  }
  return { questionIds, optionVersions, decisions };
}

/** Keeps what was sent for a card; held for the page when storage refuses it. */
export function keepSent(repo: string, target: string, sent: SentHere): void {
  const id = idOf(repo, target);
  const previous = read(id, Date.now());
  const byDecision = new Map(
    (previous?.decisions ?? []).map((decision) => [decision.key, decision]),
  );
  for (const decision of sent.decisions ?? [])
    byDecision.set(decision.key, decision);
  const urls = [...new Set([...(previous?.urls ?? []), ...sent.urls])];
  const decisions = [...byDecision.values()];
  const merged: SentHere = {
    ...sent,
    urls,
    ...(decisions.length > 0 ? { decisions } : {}),
    questionIds: [
      ...new Set([
        ...(previous?.questionIds ?? []),
        ...(sent.questionIds ?? []),
      ]),
    ],
    optionVersions: [
      ...new Set([
        ...(previous?.optionVersions ?? []),
        ...(sent.optionVersions ?? []),
      ]),
    ],
  };
  // Do not revive an older receipt when a full store rejects this write.
  if (!writeKept(id, JSON.stringify(merged))) writeKept(id, null);
  held.set(id, merged);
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
