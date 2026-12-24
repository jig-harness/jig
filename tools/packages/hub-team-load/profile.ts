// Scope: how large a Team load run is, what it must keep to, and the verdict on
// what it measured. Nothing here talks to a Hub.

export interface Profile {
  readonly name: "team" | "small";
  readonly hosts: number;
  readonly repositories: number;
  /** Open issues in each repository. */
  readonly issuesEach: number;
  readonly pages: number;
  readonly deliveriesPerSecond: number;
  readonly burstSeconds: number;
  /** How often each host reads its feed and renews. */
  readonly hostEverySeconds: number;
  /** Whether evidence that has had its time must go during the burst. */
  readonly prunes: boolean;
  /** How long the Hub's copy may take to catch up with the source. */
  readonly copiedWithinSeconds: number;
}

/** The load one Hub is sized for (design/control-plane.md). */
export const TEAM: Profile = {
  name: "team",
  hosts: 50,
  repositories: 30,
  issuesEach: 17,
  pages: 10,
  deliveriesPerSecond: 20,
  burstSeconds: 60,
  hostEverySeconds: 10,
  prunes: true,
  // The reads of a whole burst share one hourly budget.
  copiedWithinSeconds: 240,
};

/** The same run in a size that a test can take. It proves the counts, not the
 * times. */
export const SMALL: Profile = {
  name: "small",
  hosts: 4,
  repositories: 3,
  issuesEach: 5,
  pages: 2,
  deliveriesPerSecond: 20,
  burstSeconds: 4,
  hostEverySeconds: 1,
  prunes: false,
  copiedWithinSeconds: 30,
};

/** Wall times in milliseconds, one for each request. */
export interface Times {
  readonly acknowledgements: readonly number[];
  readonly snapshots: readonly number[];
  readonly hostReads: readonly number[];
}

/** What a run counted, each beside what it has to be. */
export interface Count {
  readonly what: string;
  readonly expected: number;
  readonly found: number;
}

/** The value that `share` of the samples do not exceed, by nearest rank. */
export function percentile(samples: readonly number[], share: number): number {
  if (samples.length === 0) return Number.NaN;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.ceil(share * sorted.length) - 1] ?? Number.NaN;
}

/** design/hub-data.md § Required at cutover. A 99th percentile needs a hundred
 * samples, and a 95th twenty, before it is any other than the largest. */
const TARGETS = [
  { times: "acknowledgements", share: 0.99, limitMs: 1_000, samples: 100 },
  { times: "snapshots", share: 0.95, limitMs: 300, samples: 20 },
  { times: "hostReads", share: 0.95, limitMs: 500, samples: 20 },
] as const;

export interface TargetResult {
  readonly times: keyof Times;
  readonly percentile: number;
  readonly limitMs: number;
  readonly foundMs: number | null;
  readonly samples: number;
}

/** Every target with what was found. */
export const targetResults = (times: Times): TargetResult[] =>
  TARGETS.map(({ times: name, share, limitMs }) => {
    const found = percentile(times[name], share);
    return {
      times: name,
      percentile: share * 100,
      limitMs,
      foundMs: Number.isNaN(found) ? null : Math.round(found * 10) / 10,
      samples: times[name].length,
    };
  });

/** Why a run did not meet a time. Too few samples meet none. */
export const timeProblems = (times: Times): string[] =>
  TARGETS.flatMap(({ times: name, share, limitMs, samples }) => {
    const taken = times[name].length;
    if (taken < samples)
      return [`${name}: ${taken} samples, and the target needs ${samples}`];
    const found = percentile(times[name], share);
    return found <= limitMs
      ? []
      : [`${name}: p${share * 100} is ${found.toFixed(1)} ms, over ${limitMs}`];
  });

export const countProblems = (counts: readonly Count[]): string[] =>
  counts
    .filter(({ expected, found }) => expected !== found)
    .map(({ what, expected, found }) => `${what}: ${found}, not ${expected}`);
