// Scope: Private Use Area markers and outline-preserving binary halving shared
// by Markdown readers that recover source offsets from `Bun.markdown.render`.

import type { TrimRange } from "./markdown-refs.ts";

/** A Markdown file whose places cannot be marked because it holds every PUA character. */
class UnmarkableMarkdownError extends Error {}

/** Enough Private Use Area characters to write a marker in. */
const ALPHABET_SIZE = 256;

/** The most marked renders one file gets, whatever its markers change. */
const MARKED_RENDERS = 64;

const PUA_CHARS = /[\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/gu;

/** Encodes, reads and strips fixed-width Private Use Area markers. */
export interface MarkerCodec {
  write: (id: number) => string;
  readStart: (text: string) => number | undefined;
  readEnd: (text: string) => number | undefined;
  readIds: (text: string) => number[];
  strip: (text: string) => string;
}

/**
 * Up to `ALPHABET_SIZE` Private Use Area characters `content` does not hold,
 * from the Basic Multilingual Plane's area and then planes 15 and 16.
 */
export function markAlphabet(content: string): string[] {
  const held = new Set(content.match(PUA_CHARS));
  const marks: string[] = [];
  for (const [first, last] of [
    [0xe000, 0xf8ff],
    [0xf0000, 0xffffd],
    [0x100000, 0x10fffd],
  ] as const)
    for (let code = first; code <= last; code++) {
      const mark = String.fromCodePoint(code);
      if (!held.has(mark)) marks.push(mark);
      if (marks.length === ALPHABET_SIZE) return marks;
    }
  return marks;
}

/**
 * Fixed-width markers for `count` places, written in `digits` (Private Use
 * Area characters the file does not hold), with readers for a marker at a
 * string's start or end and a stripper that removes every marker digit.
 */
export function markerCodec(
  digits: string[],
  count: number,
  unmarkableMessage: string,
): MarkerCodec {
  if (digits.length === 0 || (digits.length === 1 && count > 1))
    throw new UnmarkableMarkdownError(unmarkableMessage);
  let width = 1;
  while (digits.length ** width < count) width++;
  const values = new Map(digits.map((digit, value) => [digit, value]));
  const write = (id: number): string => {
    let text = "";
    for (let left = id, place = 0; place < width; place++) {
      text = (digits[left % digits.length] ?? "") + text;
      left = Math.floor(left / digits.length);
    }
    return text;
  };
  const decode = (chars: string[]): number | undefined => {
    if (chars.length !== width) return undefined;
    let id = 0;
    for (const ch of chars) {
      const value = values.get(ch);
      if (value === undefined) return undefined;
      id = id * digits.length + value;
    }
    return id;
  };
  const readStart = (text: string): number | undefined => {
    const chars: string[] = [];
    for (const ch of text) {
      chars.push(ch);
      if (chars.length === width) break;
    }
    return decode(chars);
  };
  const readEnd = (text: string): number | undefined =>
    decode([...text.slice(-2 * width)].slice(-width));
  const readIds = (text: string): number[] => {
    const ids: number[] = [];
    const run: string[] = [];
    for (const ch of text) {
      if (!values.has(ch)) {
        run.length = 0;
        continue;
      }
      run.push(ch);
      if (run.length === width) {
        const id = decode(run);
        if (id !== undefined) ids.push(id);
        run.length = 0;
      }
    }
    return ids;
  };
  const strip = (text: string): string =>
    [...text].filter((ch) => !values.has(ch)).join("");
  return { write, readStart, readEnd, readIds, strip };
}

/**
 * The result of `attempt` for the most places it accepts: all of `ids` when
 * it accepts them, else the places found by halving, each half tried beside
 * every place already kept, earlier ids first. Every place kept was tried in
 * one attempt with all the others, so the result is that attempt's. After
 * `MARKED_RENDERS` attempts the places not yet tried are left out, so a file
 * whose markers keep changing it costs a bounded number of renders. Undefined
 * when no attempt is accepted.
 */
export function keepOutline<T>(
  ids: number[],
  attempt: (ids: number[]) => T | undefined,
): T | undefined {
  let last: T | undefined;
  let left = MARKED_RENDERS;
  const grow = (kept: number[], trying: number[]): number[] => {
    if (trying.length === 0 || left === 0) return kept;
    left--;
    const all = [...kept, ...trying];
    const result = attempt(all);
    if (result !== undefined) {
      last = result;
      return all;
    }
    if (trying.length === 1) return kept;
    const half = Math.ceil(trying.length / 2);
    return grow(grow(kept, trying.slice(0, half)), trying.slice(half));
  };
  grow([], ids);
  return last;
}

/** Text to insert at an offset of a document. */
export interface LabelInsertion {
  at: number;
  text: string;
}

/**
 * `content` between `rangeStart` and `rangeEnd` with `insertions` written at
 * their offsets and the `trims` ranges left out.
 */
export function applyInsertionsAndTrims(
  content: string,
  insertions: LabelInsertion[],
  trims: TrimRange[],
  rangeStart = 0,
  rangeEnd = content.length,
): string {
  const sortedIns = insertions
    .filter((ins) => ins.at >= rangeStart && ins.at <= rangeEnd)
    .sort((a, b) => a.at - b.at);
  const sortedTrims = trims
    .filter((t) => t.start >= rangeStart && t.end <= rangeEnd)
    .sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = rangeStart;
  let iIdx = 0;
  let tIdx = 0;
  while (iIdx < sortedIns.length || tIdx < sortedTrims.length) {
    const ins = sortedIns[iIdx];
    const trim = sortedTrims[tIdx];
    if (ins !== undefined && (trim === undefined || ins.at <= trim.start)) {
      if (ins.at > cursor) out += content.slice(cursor, ins.at);
      out += ins.text;
      cursor = Math.max(cursor, ins.at);
      iIdx += 1;
      continue;
    }
    if (trim !== undefined) {
      if (trim.start > cursor) out += content.slice(cursor, trim.start);
      cursor = Math.max(cursor, trim.end);
      tIdx += 1;
    }
  }
  return out + content.slice(cursor, rangeEnd);
}
