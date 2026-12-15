/** What the tests share: a built line parsed through the boundary, and a few readers of the result. */
import { expect } from "bun:test";
import { type Evidence, parseEvidence } from "./evidence.ts";
import { type Replay, replay } from "./findings.ts";
import { DEFAULT_PROTOCOL, type Protocol } from "./protocol.ts";
import { type Line, SCENARIOS } from "./scenarios.ts";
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
