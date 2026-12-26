// Scope: a Linear team's issues in the tests of how the Hub lists them.
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import {
  LINEAR_PARTITION,
  makeIssue,
  type openLinearHub,
  TEAM,
} from "./hub-linear-fixture.ts";

/** How often the open issues are listed. */
export const PASS_MS = 300_000;

export type LinearHub = Awaited<ReturnType<typeof openLinearHub>>;
/** The id of a seeded issue. */
export const issueId = (index: number) => `iss-${10_000 + index}`;
/** What the Hub holds of an issue. */
export const item = ({ hub }: LinearHub, id: string) =>
  hub.hub.sourceItem(LINEAR_PARTITION, issueTarget(TEAM, id));
export const updatedAt = ({ clock }: LinearHub) =>
  Temporal.Instant.fromEpochMilliseconds(clock.wallMs()).toString({
    fractionalSecondDigits: 3,
  });

/** Give the team this many issues without the pickup label. */
export function seed({ linearServer }: LinearHub, size: number) {
  for (let index = 0; index < size; index += 1) {
    const id = issueId(index);
    linearServer.issues.set(id, makeIssue(id, { labels: [] }));
  }
}
