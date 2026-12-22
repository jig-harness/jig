/**
 * What `hour` controls, shown through the function that builds the collector's
 * scheduled job. It runs inside the confined runner, beside the code of one
 * past revision (settings-probe.ts).
 *
 * The job is built from the hour the machine file's reader passes on, so the
 * hour of its daily schedule is what the setting decides.
 */

/** Thrown for a job whose schedule says nothing of the setting. */
class NoSchedule extends Error {}

interface Job {
  schedule?: { hour?: unknown };
}

type JobFor = (hour: number) => Job;

/** Build the job for the hour in `settings`, and say when it runs. */
export function observe(jobFor: JobFor, settings: unknown): string {
  const { hour } = Object(settings) as { hour?: unknown };
  if (typeof hour !== "number")
    throw new NoSchedule("the settings hold no hour");
  const at = jobFor(hour).schedule?.hour;
  if (typeof at !== "number") throw new NoSchedule("the job has no hour");
  return `daily job at hour ${at}`;
}
