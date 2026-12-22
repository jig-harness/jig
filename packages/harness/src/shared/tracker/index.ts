/**
 * Open the consumer's issue tracker: read `issue_tracker` from the overlay and
 * hand it to the adapter it names (`linear`, `github`, `jira`). Callers import from here and use the
 * `Tracker` port; they never import an adapter.
 *
 * Every tracker opened here checks each new issue inside `createIssue`
 * (`facets/complete.ts`): one without a type, a priority or a size is
 * refused before anything is written, naming what it lacks. On GitHub, a facet the configuration
 * leaves to the default gets its store from detection before its first read
 * or write (`facets/detected.ts`).
 *
 * To add a tracker: implement `Tracker` in a sibling module and register a
 * factory in `ADAPTERS`. No caller changes.
 */

import { consumerRoot } from "../../../../../plugin/shared/consumer.ts";
import {
  facetsOf,
  ownTrackerConfig,
  requireTeamKey,
  type TrackerConfig,
} from "../../../../../plugin/shared/tracker/config.ts";
import { checkedTracker, readTaxonomy } from "./facets/complete.ts";
import type { Facets } from "../../../../../plugin/shared/tracker/facets/config.ts";
import { detectionCacheDir, fileDetectionCache } from "./facets/detect.ts";
import { defaultedGitHub } from "./github/defaults.ts";
import { gitHubModel } from "../../../../../plugin/shared/tracker/github/model.ts";
import {
  homeRepo,
  remoteUrl,
  slug,
} from "../../../../../plugin/shared/tracker/github/refs.ts";
import {
  credentialToken,
  defaultTransport as gitHubTransport,
} from "./github/transport.ts";
import { jiraClient } from "./jira/client.ts";
import { jiraModel } from "./jira/model.ts";
import {
  requestBase,
  requireSite,
} from "../../../../../plugin/shared/tracker/jira/settings.ts";
import { jiraTracker } from "./jira/tracker.ts";
import { defaultTransport as jiraTransport } from "./jira/transport.ts";
import { linearTracker } from "./linear.ts";
import { configuredTransport } from "./linear-routed-transport.ts";
import type { Tracker } from "../../../../../plugin/shared/tracker/port.ts";

export type {
  CanonicalState,
  Tracker,
} from "../../../../../plugin/shared/tracker/port.ts";
export { CANONICAL_STATES } from "../../../../../plugin/shared/tracker/port.ts";

/**
 * Builds an adapter for the repository at `root`, its facets resolved;
 * throws naming the field when a setting it needs is missing.
 */
type AdapterFactory = (
  config: TrackerConfig,
  root: string,
  facets: () => Facets,
  signal?: AbortSignal,
) => Tracker;

/** Keep the caller's operation bound as well as any narrower request bound. */
function boundedSignal(
  request: AbortSignal | undefined,
  operation: AbortSignal,
): AbortSignal {
  return request === undefined
    ? operation
    : AbortSignal.any([request, operation]);
}

/**
 * The GitHub adapter, with the GitHub default for every facet the
 * configuration does not name: the stores detection selects, its answer
 * cached on this machine for an hour.
 */
function gitHub(
  config: TrackerConfig,
  root: string,
  resolve: () => Facets,
  signal?: AbortSignal,
): Tracker {
  const home = homeRepo(config.github.repository, () => remoteUrl(root));
  const model = gitHubModel(config.states, config.github);
  const transport = gitHubTransport(process.env, slug(home));
  return defaultedGitHub({
    home,
    model,
    settings: config.github,
    transport:
      signal === undefined
        ? transport
        : (query, variables, request, idempotent, target) =>
            transport(
              query,
              variables,
              boundedSignal(request, signal),
              idempotent,
              target,
            ),
    facets: resolve(),
    entries: config.facets,
    resolveWith: (entries) => facetsOf({ ...config, facets: entries }, root),
    cache: fileDetectionCache(detectionCacheDir()),
    token: credentialToken(),
  });
}

const ADAPTERS: Record<string, AdapterFactory> = {
  linear: (config, root, facets, signal) => {
    const team = requireTeamKey(config);
    const transport = configuredTransport({
      team,
      app: config.linear?.app ?? null,
      root,
    });
    return linearTracker({
      team,
      states: config.states,
      transport:
        signal === undefined
          ? transport
          : (query, variables, request) =>
              transport(query, variables, boundedSignal(request, signal)),
      facets: facets(),
    });
  },
  github: gitHub,
  jira: (config, _root, facets, signal) => {
    const project = requireTeamKey(config);
    const site = requireSite(config.jira);
    const transport = jiraTransport(requestBase(config.jira));
    return jiraTracker(
      jiraClient({
        project,
        site,
        model: jiraModel(config.states, config.jira),
        settings: config.jira,
        transport:
          signal === undefined
            ? transport
            : (query, request) =>
                transport(query, boundedSignal(request, signal)),
        facets: facets(),
      }),
    );
  },
};

/** The adapters this version knows, by `issue_tracker.adapter` name. */
export function knownAdapters(): string[] {
  return Object.keys(ADAPTERS);
}

/**
 * The tracker the consumer configured. Throws with the field to fix when the
 * overlay is missing, names an unknown adapter, or lacks a setting the
 * adapter needs (a team for Linear and Jira, and a site for Jira; for GitHub, a repository when the
 * git remote of the repository at `root` does not name one), or names a
 * facet store its label taxonomy cannot back. `root`
 * defaults to the consumer root, the repository `ownTrackerConfig()` reads
 * its configuration from, so the configuration, the repository it derives
 * and the label taxonomy the type and size values come from always come
 * from the same place.
 */
export function openTracker(
  config: TrackerConfig = ownTrackerConfig(),
  root: string = consumerRoot(),
  signal?: AbortSignal,
): Tracker {
  const factory = Object.hasOwn(ADAPTERS, config.adapter)
    ? ADAPTERS[config.adapter]
    : undefined;
  if (factory === undefined)
    throw new Error(
      `issue_tracker.adapter '${config.adapter}' is not supported (known: ${knownAdapters().join(", ")})`,
    );
  let facets: Facets | undefined;
  const resolve = () => {
    facets ??= facetsOf(config, root);
    return facets;
  };
  const tracker = factory(config, root, resolve, signal);
  return checkedTracker(tracker, resolve(), () =>
    readTaxonomy(root, config.taxonomy),
  );
}
