import { freshState } from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import { writeState } from "./state-rows.ts";

export const HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
/** The hold label of the suite's consumer configuration. */
export const HOLD = "ci:hold";

const RELEASED_AT = "2026-09-10T10:00:00Z";
export const RELEASED_TIMELINE = JSON.stringify([
  [
    {
      node_id: "LE_released",
      event: "unlabeled",
      label: { name: HOLD },
      actor: { login: "drive-user" },
      created_at: RELEASED_AT,
    },
  ],
]);

/** A state whose hold was released by someone else, before any push. */
export function seedReleasedHold(stateDir: string): void {
  writeState(stateDir, "999", {
    ...freshState(999),
    ciHold: {
      phase: "released",
      eventId: "LE_released",
      createdAt: RELEASED_AT,
      checkRunWatermark: 0,
      source: "external",
      actor: "drive-user",
      head: HEAD,
    },
  });
}

/** One page of check runs for the three required checks of the suite. */
export const runsWith = (
  testsConclusion: string,
  schemaGateConclusion: string,
): string =>
  JSON.stringify([
    {
      check_runs: ["code-quality-and-build", "tests", "Schema gate"].map(
        (name, i) => ({
          id: i + 1,
          name,
          head_sha: HEAD,
          status: "completed",
          conclusion: ["success", testsConclusion, schemaGateConclusion][i],
          created_at: "2026-09-10T10:01:00Z",
          started_at: "2026-09-10T10:01:00Z",
        }),
      ),
    },
  ]);
