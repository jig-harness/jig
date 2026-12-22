// Scope: test support for the GitHub source-binding adapter: one registry
// repository on the fake GitHub, and stores over it that send through the
// governed transport, each as the caller a test names.
import { afterEach, expect } from "bun:test";
import {
  type ManualClock,
  manualClock,
} from "../../../packages/hub/src/core/source-bindings/__tests__/fixtures.ts";
import type { RegistryLocation } from "../../../packages/hub/src/core/source-bindings/registry-location.ts";
import { GitHubRefStore } from "../../../packages/hub/src/adapters/source-bindings/github-ref-store.ts";
import type {
  ConfiguredRegistry,
  RulesetAttestation,
} from "../../../packages/hub/src/adapters/source-bindings/registry-configuration.ts";
import { githubFetchTransport } from "../../../plugin/shared/outbound/github-fetch.ts";
import type { CallRecord } from "../../../plugin/shared/outbound/ledger.ts";
import { type FakeCaller, FakeGitHub } from "./fake-github.ts";
import { type FakeFile, FakeRepository } from "./fake-repository.ts";

const OWNER = { login: "example-owner", id: 9001 };
const REPOSITORY_ID = 4004;

export const LOCATION: RegistryLocation = {
  forgeId: "github.com",
  owner: OWNER.login,
  ownerId: String(OWNER.id),
  repository: ".jig-hub-authority",
  branch: "main",
  trackerInstanceIds: ["tracker-1"],
  provenance: "operator-config",
};

/** The callers a test can send as: the owner, a writer and a reader of the registry, and one that cannot see it. */
export const CALLERS = {
  admin: { login: "example-owner", id: 9001, role: "admin" },
  writer: { login: "example-hub", id: 9002, role: "write" },
  // GitHub writes times in the offset of whoever asks.
  reader: { login: "example-reader", id: 9003, role: "read", offset: "+02:00" },
  stranger: { login: "example-stranger", id: 9004, role: "none" },
} satisfies Record<string, FakeCaller>;

export interface StoreOptions {
  as?: keyof typeof CALLERS;
  registry?: Partial<ConfiguredRegistry>;
  attestations?: RulesetAttestation[];
  timeoutMs?: number;
}

export interface GitHubRegistry {
  repository: FakeRepository;
  fake: FakeGitHub;
  clock: ManualClock;
  /** Every request the stores sent, as the cost ledger has it. */
  calls: CallRecord[];
  store: (options?: StoreOptions) => GitHubRefStore;
}

const opened: FakeGitHub[] = [];

/** Fails a test whose code sent a request GitHub would not know, even where a refusal hid it. */
export function refuseUnknownRequests(): void {
  afterEach(() => {
    const defects = opened.splice(0).flatMap((fake) => fake.defects);
    expect(defects).toEqual([]);
  });
}

/** A registry repository with no commits, its `main` protected unless asked
 * otherwise. `location` makes it another owner's. */
export function githubRegistry(
  options: {
    protected?: boolean;
    ownerType?: "Organization" | "User";
    location?: RegistryLocation;
  } = {},
): GitHubRegistry {
  const { ownerType: type = "Organization", location = LOCATION } = options;
  const repository = new FakeRepository({
    id: REPOSITORY_ID,
    name: location.repository,
    owner: { login: location.owner, id: Number(location.ownerId), type },
  });
  if (options.protected !== false) repository.addRuleset();
  // Other repositories of the same namespace that subjects name, so GitHub
  // can say that they never transferred.
  const subjects = ["1001", "2002"].map(
    (id) =>
      new FakeRepository({
        id: Number(id),
        name: `subject-${id}`,
        owner: { login: location.owner, id: Number(location.ownerId), type },
      }),
  );
  const fake = new FakeGitHub([repository, ...subjects], CALLERS);
  opened.push(fake);
  const clock = manualClock();
  const calls: CallRecord[] = [];
  return {
    repository,
    fake,
    clock,
    calls,
    store: ({ as = "admin", registry, attestations, timeoutMs } = {}) =>
      new GitHubRefStore({
        api: githubFetchTransport({
          fetch: fake.fetch,
          token: () => as,
          credential: `github:${as}`,
          record: (call) => calls.push(call),
          now: clock.nowMs,
          wait: () => Promise.resolve(),
        }),
        registry: {
          location,
          repositoryId: String(REPOSITORY_ID),
          rulesetAttestations: attestations ?? [],
          ...registry,
        },
        nowMs: clock.nowMs,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      }),
  };
}

/** What an operator records of each of the registry's rulesets as it is now. */
export const attested = ({
  repository,
}: Pick<GitHubRegistry, "repository">): RulesetAttestation[] =>
  repository.rulesets.map(({ id, updatedAtMs }) => ({
    id,
    updatedAt: Temporal.Instant.fromEpochMilliseconds(updatedAtMs).toString(),
  }));

const file = (text: string): FakeFile => ({ mode: "100644", text });

/** Commits each of `trees` (its whole files) on `parent`'s chain and points `main` at the last; every OID, oldest first. */
export function seed(
  repository: FakeRepository,
  trees: readonly Record<string, string | FakeFile>[],
  parent: string | null = null,
): string[] {
  const oids: string[] = [];
  for (const [index, files] of trees.entries()) {
    const tree = repository.addTree(
      new Map(
        Object.entries(files).map(([path, content]) => [
          path,
          typeof content === "string" ? file(content) : content,
        ]),
      ),
    );
    const before = oids.at(-1) ?? parent;
    oids.push(
      repository.addCommit({
        tree,
        parents: before === null ? [] : [before],
        message: `commit ${index}`,
        signature: null,
      }),
    );
  }
  repository.refs.set("refs/heads/main", oids.at(-1) as string);
  return oids;
}
