// Scope: which repository icons a view shows. An icon the Hub sends replaces
// the one shown at once; an answer that names fewer icons (a Hub that has not
// read them again since it started, a plain list of work) leaves the known
// ones standing for a day after the Hub last named them, so a reload never
// trades a real icon for the neutral mark. Icons still come only from the Hub.
import type { CommittedView } from "./viewer-state.ts";

/** How long an icon the Hub no longer names is still shown. */
export const ICON_KEEP_MS = 86_400_000;
/** A device clock may be behind by this much and a time still be believed. */
const CLOCK_SLACK_MS = 5 * 60_000;

/** Whether an icon the Hub last named at `atMs` may still be shown. */
export function iconStillKnown(atMs: number, nowMs: number): boolean {
  const age = nowMs - atMs;
  return age >= -CLOCK_SLACK_MS && age < ICON_KEEP_MS;
}

/** `next` showing `icons`, with the times of those the Hub does not name. */
function showing(
  next: CommittedView,
  icons: ReadonlyMap<string, string>,
  carried: ReadonlyMap<string, number>,
): CommittedView {
  const { repoIconsAt: _named, ...rest } = next;
  return {
    ...rest,
    repoIcons: icons,
    ...(carried.size > 0 ? { repoIconsAt: carried } : {}),
  };
}

/**
 * `next` with the icons of `previous` that the Hub did not name in it, while
 * they are younger than a day. `repoIconsAt` dates only the icons carried so:
 * one without a time is the Hub's own. A batch without news carries the same
 * map as the view it followed: the Hub still names its own, and the carried
 * ones age. Any other map is the Hub's whole answer, and an icon of its own
 * that it leaves out was last named now.
 */
export function withKnownIcons(
  next: CommittedView,
  previous: CommittedView | undefined,
  nowMs: number,
): CommittedView {
  const before = previous?.repoIcons;
  const answered = next.repoIcons;
  const carried = previous?.repoIconsAt ?? new Map<string, number>();
  if (answered !== undefined && answered === before) {
    const gone = [...carried].filter(([, at]) => !iconStillKnown(at, nowMs));
    if (gone.length === 0) return showing(next, before, carried);
    const icons = new Map(before);
    const times = new Map(carried);
    for (const [id] of gone) {
      icons.delete(id);
      times.delete(id);
    }
    return showing(next, icons, times);
  }
  const icons = new Map(answered);
  const times = new Map<string, number>();
  for (const [id, uri] of before ?? []) {
    const at = carried.get(id) ?? nowMs;
    if (icons.has(id) || !iconStillKnown(at, nowMs)) continue;
    icons.set(id, uri);
    times.set(id, at);
  }
  if (icons.size === 0 && answered === undefined) return next;
  const same =
    before !== undefined &&
    before.size === icons.size &&
    [...icons].every(([id, uri]) => before.get(id) === uri);
  // The same icons as shown keep their map, so nothing is drawn again.
  return showing(next, same ? before : icons, times);
}
