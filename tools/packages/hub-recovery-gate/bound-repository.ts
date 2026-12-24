// Scope: one repository whose owner's registry a hub's own code writes: the
// binding service over the GitHub adapter, configured by the file the hub and
// the harness both read. The registry is the fake GitHub's, which the
// installed harness then reads for itself.

import { GitHubRefStore } from "../../../packages/hub/src/adapters/source-bindings/github-ref-store.ts";
import { parseRegistryConfiguration } from "../../../packages/hub/src/adapters/source-bindings/registry-configuration.ts";
import { createSystemClock } from "../../../packages/hub/src/adapters/system-clock.ts";
import { unmanagedRecordText } from "../../../packages/hub/src/core/source-bindings/__tests__/fixtures.ts";
import {
  isRefusal,
  type Refusal,
} from "../../../packages/hub/src/core/source-bindings/refusals.ts";
import {
  createSourceBindings,
  type SourceBindings,
} from "../../../packages/hub/src/core/source-bindings/service.ts";
import type { RepositorySubject } from "../../../packages/hub/src/core/source-bindings/subjects.ts";
import { githubFetchTransport } from "../../../plugin/shared/outbound/github-fetch.ts";
import { Defect } from "../../../plugin/shared/outcome.ts";
import {
  APP,
  Estate,
  OWNER,
  PERSON,
  REGISTRY,
} from "../harness/github-estate.ts";
import type { FakeRepository } from "../source-bindings/fake-repository.ts";

export const HUB = "hub-a";
export const SUBJECT: RepositorySubject = {
  kind: "repository",
  forgeId: "github.com",
  ownerId: String(OWNER.id),
  repoId: String(APP.id),
};

const REGISTRY_ID = 4004;

/** Where the owner keeps the registry: by the convention unless told otherwise. */
export interface Kept {
  readonly ownerType?: "Organization" | "User";
  readonly repository?: string;
  readonly branch?: string;
}

/** The operator's statement of one registry of the owner. */
export const statement = ({
  repository = REGISTRY,
  branch = "main",
}: Kept = {}) => ({
  registries: [
    {
      forgeId: SUBJECT.forgeId,
      owner: OWNER.login,
      ownerId: SUBJECT.ownerId,
      repository,
      repositoryId: String(REGISTRY_ID),
      branch,
    },
  ],
});

const granted = <T extends object>(answer: T | Refusal): T => {
  if (isRefusal(answer)) throw new Defect(answer.reason);
  return answer;
};

/** The repository of the estate, its registry, and the hub that binds it. */
export class BoundRepository {
  readonly estate: Estate;
  readonly registry: FakeRepository;
  /** What the operator writes for the hub and for the harness. */
  readonly statement: ReturnType<typeof statement>;
  readonly #bindings: SourceBindings;
  readonly #ref: string;

  /** A protected registry that explicitly leaves the repository unmanaged. */
  constructor(kept: Kept = {}) {
    const { ownerType = "Organization", repository, branch = "main" } = kept;
    this.estate = new Estate({ ownerType });
    this.registry = this.estate.registry(
      [
        {
          "README.md": "Records.\n",
          [`repos/${SUBJECT.repoId}.json`]: unmanagedRecordText(),
        },
      ],
      repository === undefined ? {} : { name: repository },
    );
    this.#ref = `refs/heads/${branch}`;
    if (branch !== "main") {
      const include = [this.#ref];
      this.registry.addRuleset({
        conditions: { ref_name: { include, exclude: [] } },
      });
      this.registry.refs.set(this.#ref, this.head("refs/heads/main"));
    }
    this.statement = statement(kept);
    this.#bindings = this.#service();
  }

  #service(): SourceBindings {
    const read = parseRegistryConfiguration(this.statement);
    const registry = read.ok ? read.value[0] : undefined;
    if (registry === undefined)
      throw new Defect("the hub does not take its operator's statement");
    const clock = createSystemClock();
    return createSourceBindings({
      store: new GitHubRefStore({
        api: githubFetchTransport({
          fetch: this.estate.fake.fetch,
          token: () => PERSON,
          credential: "github:owner",
          record: (call) => this.estate.calls.push(call),
          now: clock.wallMs,
          wait: () => Promise.resolve(),
        }),
        registry,
        nowMs: clock.wallMs,
      }),
      location: registry.location,
      nowMs: clock.wallMs,
    });
  }

  /** The commit the registry's branch is at. */
  head(ref = this.#ref): string {
    const oid = this.registry.refs.get(ref);
    if (oid === undefined) throw new Defect(`the registry has no ${ref}`);
    return oid;
  }

  /** Records the hub as the repository's one writer. */
  async activate() {
    const bound = granted(
      await this.#bindings.activate(SUBJECT, {
        instanceId: HUB,
        unresolvedSends: 0,
      }),
    );
    this.estate.fake.requests.length = 0;
    return bound;
  }

  /** Moves the binding to the same hub's next authority generation. */
  async advance(from: number) {
    const bound = granted(
      await this.#bindings.transfer(SUBJECT, {
        fromInstanceId: HUB,
        toInstanceId: HUB,
        expectedGeneration: from,
        drained: true,
        unresolvedSends: 0,
      }),
    );
    this.estate.fake.requests.length = 0;
    return bound;
  }
}
