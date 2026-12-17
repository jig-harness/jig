export interface Timing {
  scenario: string;
  ms: number;
}

/** Run one scenario, recording its wall time when the caller collects it. */
export function timed<T>(
  scenario: string,
  timings: Timing[] | undefined,
  run: () => T,
): T {
  const start = performance.now();
  const result = run();
  timings?.push({ scenario, ms: performance.now() - start });
  return result;
}
