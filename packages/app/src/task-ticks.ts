// Scope: the steps of a task that a person ticked for themselves. They stay on
// this device, without any words, and are never sent: no agent reads them.
const KEY = "jig-task-ticks";
/** The oldest go first, so the list never grows without an end. */
const MOST = 50;

type Kept = readonly [digest: string, steps: readonly number[]];

type Entry = [askId: string, kept: Kept];

/** Whether it has the form in which this page writes one. */
const isEntry = (entry: unknown): entry is Entry =>
  Array.isArray(entry) && Array.isArray(entry[1]) && Array.isArray(entry[1][1]);

function readAll(): Entry[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(value) ? value.filter(isEntry) : [];
  } catch (error) {
    // Without storage the ticks last as long as the page.
    void error;
    return [];
  }
}

/** The ticks of exactly these words. */
export function ticksOf(askId: string, digest: string): Set<number> {
  const kept = readAll().find(([id]) => id === askId)?.[1];
  return new Set(kept?.[0] === digest ? kept[1] : []);
}

export function keepTicks(
  askId: string,
  digest: string,
  ticks: ReadonlySet<number>,
): void {
  const others = readAll().filter(([id]) => id !== askId);
  const own: Entry[] = ticks.size ? [[askId, [digest, [...ticks]]]] : [];
  try {
    localStorage.setItem(KEY, JSON.stringify([...others, ...own].slice(-MOST)));
  } catch (error) {
    void error;
  }
}

/** Signing out leaves nothing of this person on the device. */
export function forgetTicks(): void {
  try {
    localStorage.removeItem(KEY);
  } catch (error) {
    void error;
  }
}
