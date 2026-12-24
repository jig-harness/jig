/** Whether a part of a figure that plays in steps (components/Walk.astro) is
    in the picture at a step, and whether that step brings it. */
export function shownAt(
  part: { readonly from?: string; readonly until?: string },
  step: number,
): { shown: boolean; now: boolean } {
  const from = Number(part.from);
  const until = part.until === undefined ? Infinity : Number(part.until);
  const shown = from <= step && step <= until;
  return { shown, now: from === step };
}

/** Milliseconds a text stands before a figure goes on by itself: about 200
    words a minute, with time to find what changed. */
export const dwellFor = (text: string): number =>
  1800 + text.trim().split(/\s+/).length * 290;
