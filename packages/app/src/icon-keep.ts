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

/**
 * `next` with the icons of `previous` that the Hub did not name in it, while
 * they are younger than a day. A batch without news carries the same map as
 * the view it followed: its icons keep their times. Every other map is an
 * answer of the Hub, named at `nowMs`.
 */
export function withKnownIcons(
  next: CommittedView,
  previous: CommittedView | undefined,
  nowMs: number,
): CommittedView {
  const before = previous?.repoIcons;
  const answered = next.repoIcons;
  if (answered !== undefined && answered === before)
    return { ...next, repoIconsAt: previous?.repoIconsAt ?? new Map() };
  const icons = new Map(answered);
  const times = new Map([...icons.keys()].map((id) => [id, nowMs]));
  for (const [id, uri] of before ?? []) {
    const at = previous?.repoIconsAt?.get(id);
    if (icons.has(id) || at === undefined || !iconStillKnown(at, nowMs))
      continue;
    icons.set(id, uri);
    times.set(id, at);
  }
  if (icons.size === 0 && answered === undefined) return next;
  const same =
    before !== undefined &&
    before.size === icons.size &&
    [...icons].every(([id, uri]) => before.get(id) === uri);
  // The same icons as shown keep their map, so nothing is drawn again.
  return { ...next, repoIcons: same ? before : icons, repoIconsAt: times };
}
