/**
 * The harness's Jira tracker: wraps the pure tracker core with `withFacets`,
 * the shared adapter layer that adds the facets kept outside the core.
 */

import { withFacets } from "../facets/tracker.ts";
import type { Client } from "./core/client.ts";
import { jiraTrackerCore } from "./core/tracker.ts";
import type { Tracker } from "../../../../../../plugin/shared/tracker/port.ts";

export function jiraTracker(client: Client): Tracker {
  const { tracker, facets, own } = jiraTrackerCore(client);
  return withFacets(tracker, facets, own);
}
