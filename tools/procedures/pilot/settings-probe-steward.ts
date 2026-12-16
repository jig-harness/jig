/**
 * What `steward.enabled` controls, shown through the function that a tick
 * calls to act on the steward's records. It runs inside the confined runner,
 * beside the code of one past revision (settings-probe.ts).
 *
 * The repository asked about is this host's own and has the stage, so the
 * setting alone decides whether the records are looked at. There are none.
 */

interface Report {
  steward?: { status: string };
}

type ApplyStewardRecords = (
  state: object,
  observation: object,
) => Promise<void>;

/** Run the stage once under `settings`, with the host's records in `directory`. */
export async function observe(
  applyStewardRecords: ApplyStewardRecords,
  settings: unknown,
  directory: string,
): Promise<string> {
  const report: Report = {};
  const state = {
    machine: { steward: settings },
    root: directory,
    records: [],
  };
  const repo = { slug: "example/app", path: directory };
  const stages = new Set(["steward"]);
  await applyStewardRecords(state, {
    opened: { owner: true, stages, repo, report },
  });
  return `steward stage: ${report.steward?.status ?? "does nothing"}`;
}
