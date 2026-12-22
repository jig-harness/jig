/**
 * Confirm that the section `apply` wrote reads back as the render its stamp
 * names, and say how it failed when it does not.
 */

import type { Row } from "./model.ts";
import { liveRenderHash, readStamp } from "./render.ts";

/**
 * The epic's `## Execution Plan` section was written, and the tracker saved it
 * in a form whose canonical render hash does not match the stamp just written.
 * Stopping here prevents an infinite rewrite loop.
 */
export class RenderVerificationError extends Error {
  readonly epic: string;
  readonly expectedRender: string;
  readonly actualRender: string | null;
  readonly stampPresent: boolean;
  constructor(opts: {
    epic: string;
    expectedRender: string;
    actualRender: string | null;
    stampPresent: boolean;
  }) {
    super(
      `the Execution Plan section written to ${opts.epic} (render=${opts.expectedRender}) was changed by the tracker on save and read back as ${
        opts.actualRender === null
          ? opts.stampPresent
            ? "untrustworthy (text after the stamp, or the Planned line, was altered)"
            : "untrustworthy (stamp or section header missing/altered)"
          : opts.actualRender === opts.expectedRender
            ? "untrustworthy (stamp metadata altered)"
            : `render=${opts.actualRender}`
      }; stopping instead of retrying`,
    );
    this.name = "RenderVerificationError";
    this.epic = opts.epic;
    this.expectedRender = opts.expectedRender;
    this.actualRender = opts.actualRender;
    this.stampPresent = opts.stampPresent;
  }
}

type Stamp = NonNullable<ReturnType<typeof readStamp>>;

/** The description state captured when a `renderPlan` row is written. */
export interface WrittenRender {
  row: Row;
  beforeDescription: string;
  expectedStamp: Stamp;
}

function stampMatchesMetadata(
  expected: Stamp,
  afterStamp: ReturnType<typeof readStamp>,
): boolean {
  return (
    afterStamp !== null &&
    afterStamp.version === expected.version &&
    afterStamp.planned === expected.planned &&
    afterStamp.structure === expected.structure &&
    afterStamp.render === expected.render
  );
}

/**
 * Whether the tracker dropped the write: the plan section still carries the
 * stamp it had before (other parts of the description may have been
 * normalised), or, with no stamp to compare, the whole text is unchanged.
 */
function droppedWrite(before: string, after: string): boolean {
  const b = readStamp(before);
  const a = readStamp(after);
  if (b === null || a === null) return before === after;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * When a `renderPlan` row was written, confirm that what the tracker saved
 * still hashes to the stamp just written. A tracker that silently dropped the
 * write (leaving the pre-write description untouched) is left to the residue
 * check; one that saved the section in a form canonicalization cannot
 * reconcile stops here with a distinct failure so retries cannot loop.
 */
export function renderVerificationFailure(
  epic: string,
  afterDescription: string,
  written: WrittenRender,
): RenderVerificationError | null {
  const expected = written.expectedStamp;
  const afterStamp = readStamp(afterDescription);
  const afterHash = liveRenderHash(afterDescription);
  const stampPresent = stampMatchesMetadata(expected, afterStamp);
  if (stampPresent && afterHash === expected.render) return null;
  if (
    !stampPresent &&
    droppedWrite(written.beforeDescription, afterDescription)
  )
    return null;
  return new RenderVerificationError({
    epic,
    expectedRender: expected.render,
    actualRender: afterHash,
    stampPresent,
  });
}
