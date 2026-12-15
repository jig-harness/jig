/** What the tests share: a built line parsed through the boundary, and a few readers of the result. */
import { expect } from "bun:test";
import { type Evidence, parseEvidence } from "./evidence.ts";
import { type Replay, replay } from "./findings.ts";
import { DEFAULT_PROTOCOL, type Protocol } from "./protocol.ts";
import { both, edit, type Line, only, PATH, SCENARIOS } from "./scenarios.ts";
import type { Track } from "./tracks.ts";

/** A built scenario's line. */
export function build(name: string): Line {
  const scenario = SCENARIOS[name];
  expect(scenario).toBeDefined();
  return (scenario as NonNullable<typeof scenario>).build();
}

/** Raw evidence (an object a test may have edited by hand) through the boundary check. */
export function parseRaw(raw: unknown): Evidence {
  const { evidence, errors } = parseEvidence(raw);
  expect(errors).toEqual([]);
  return evidence as Evidence;
}

export const parsed = (line: Line): Evidence => parseRaw(line.evidence());

export const run = (
  line: Line,
  protocol: Protocol = DEFAULT_PROTOCOL,
): Replay => replay(parsed(line), protocol);

export const runRaw = (
  raw: unknown,
  protocol: Protocol = DEFAULT_PROTOCOL,
): Replay => replay(parseRaw(raw), protocol);

export const ids = (r: Replay): string[] =>
  r.analysis.findings.map((f) => f.id);

export function track(r: Replay, scope: string, measure: string): Track {
  const found = (r.analysis.scopes[scope] ?? []).find(
    (t) => t.measure === measure,
  );
  expect(found).toBeDefined();
  return found as Track;
}

export const states = (t: Track): string[] => t.windows.map((w) => w.state);

type Tweak = Parameters<typeof both>[number];

/** A week where change 0 (alice) swaps `old` lines for `now` at PATH and change 3 (bob) swaps them back: one undo between owners. */
export function undoneWeek(
  line: Line,
  week: number,
  old: string[],
  now: string[],
  extra?: Tweak,
): void {
  line.fill(
    week,
    10,
    both(
      only(0, edit(PATH, old, now)),
      only(3, edit(PATH, now, old)),
      ...(extra ? [extra] : []),
    ),
  );
}

/**
 * A week where change 0 (alice) swaps lines at PATH and another change swaps them
 * back, with no opposition in it: by alice again (a self-correction), or by bob
 * with a stated revert.
 */
export function quietUndoWeek(
  line: Line,
  week: number,
  old: string[],
  now: string[],
  kind: "self" | "revert",
): void {
  const id = `api-w${week}-0`;
  line.fill(
    week,
    10,
    both(
      only(0, edit(PATH, old, now)),
      only(
        kind === "self" ? 2 : 3,
        both(edit(PATH, now, old), (c) => {
          if (kind === "revert") c.reverts = { change: id, reason: "wrong" };
        }),
      ),
    ),
  );
}

/** A week where change 0 only adds lines at PATH: the path is edited, nothing is undone. */
export function touchWeek(line: Line, week: number, lines: string[]): void {
  line.fill(week, 10, only(0, edit(PATH, [], lines)));
}
