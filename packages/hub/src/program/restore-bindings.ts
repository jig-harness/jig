// Scope: what a restore asks the registries before it changes anything: whether
// each configured source is still bound to this Hub. The backup cannot say, and
// a source may have moved to another Hub since it was written.
import { randomUUID } from "node:crypto";
import type { Fetch } from "../adapters/sources/http.ts";
import { createRegistryApi } from "../adapters/sources/registry-api.ts";
import type { HubClock } from "../core/clock.ts";
import type { LogInput } from "../core/log-record.ts";
import { sameTargetRepository } from "../core/source-bindings/mode-record.ts";
import type { SourceSubject } from "../core/source-bindings/subjects.ts";
import { Refusal } from "./failure.ts";
import { governance, KEYS, registriesOf, sourceScope } from "./sources.ts";
import { registryApis } from "./source-owners.ts";
import {
  configuredSubjects,
  inNamedRegistry,
  type SourcesConfig,
  targetRepositoryOf,
} from "./sources-config.ts";

export interface RestoreBindingsOptions {
  readonly config: SourcesConfig;
  readonly instanceId: string;
  readonly clock: HubClock;
  readonly fetch: Fetch;
  readonly log: (entry: LogInput) => void;
  /** Whether the restored store will hold the binding of this source itself. The
   * restore pauses its owner until the operator confirms it, so nothing is asked. */
  readonly keptHere: (subject: SourceSubject) => boolean;
}

/** The refusals that come from not reading the registry at all, rather than
 * from what it holds. A verification that broke off settles nothing. */
const UNREAD =
  /^authority-unverified: (?:deadline-passed|registry-(?:denied|unavailable|undiscovered|unreadable)|history-unreadable|verification-failed):/;

/** A source as the operator's own configuration names it. */
function nameOf({ github }: SourcesConfig, subject: SourceSubject): string {
  if (subject.kind === "tracker") return subject.trackerNamespace;
  const { owner, name } =
    github?.repositories.find(
      ({ repositoryId }) => repositoryId === subject.repoId,
    ) ?? {};
  return owner && name ? `${owner}/${name}` : subject.repoId;
}

/** Verify every configured source that a registry binds and log each one that is
 * refused. A source that its registry does not bind here stays out, and the others go on. The
 * restore stops if a registry could not be read. Returns the refused names. */
export async function verifyBindings({
  config,
  instanceId,
  clock,
  fetch,
  log,
  keptHere,
}: RestoreBindingsOptions): Promise<readonly string[]> {
  const governed = governance({ config, clock });
  const registry = registryApis(config, KEYS.registry, (owner) =>
    createRegistryApi({
      fetch,
      clock,
      budget: governed.budget,
      store: governed.store,
      requestId: randomUUID,
      governed,
      ...owner,
    }),
  );
  const scope = sourceScope({
    config,
    registries: registriesOf(
      config,
      (owner) => registry(owner).api,
      clock.wallMs,
    ),
    instanceId,
    stored: () => undefined,
    nowMs: clock.wallMs,
  });
  const refused: string[] = [];
  let unread = false;
  for (const subject of configuredSubjects(config)) {
    if (!inNamedRegistry(config, subject) && keptHere(subject)) continue;
    const answer = await scope.check(subject);
    const expectedTarget = targetRepositoryOf(config, subject);
    let cause: string | undefined;
    if (answer.kind === "served") {
      if (
        expectedTarget !== undefined &&
        !sameTargetRepository(
          answer.trackerBinding?.targetRepository,
          expectedTarget,
        )
      )
        cause = "target-repository-mismatch";
    } else {
      cause =
        answer.kind === "outside" ? "not-bound-to-this-hub" : answer.cause;
    }
    if (cause === undefined) continue;
    const source = nameOf(config, subject);
    log({
      level: "error",
      event: "hub.binding-refused",
      fields: { kind: subject.kind, source, cause },
    });
    refused.push(source);
    unread ||= UNREAD.test(cause);
  }
  if (unread) throw Refusal.registry();
  return refused;
}
