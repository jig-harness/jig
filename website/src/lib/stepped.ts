/** The rules of a stepped figure (components/Stepped.astro), apart from the page. */

/** Whether a part of the figure is in the picture at a step, and whether that
    step brings it. */
export function shownAt(
  part: { readonly from?: string; readonly until?: string },
  step: number,
): { shown: boolean; now: boolean } {
  const from = Number(part.from);
  const until = part.until === undefined ? Infinity : Number(part.until);
  const shown = from <= step && step <= until;
  return { shown, now: from === step };
}

/** The step a key leads to, held within the walk; undefined for a key that is
    not the figure's. */
export function stepAfter(
  key: string,
  step: number,
  last: number,
): number | undefined {
  switch (key) {
    case "ArrowRight":
      return Math.min(last, step + 1);
    case "ArrowLeft":
      return Math.max(1, step - 1);
    case "Home":
      return 1;
    case "End":
      return last;
    default:
      return undefined;
  }
}
