import { describe, expect, test } from "bun:test";
import { serializeOrgDefault } from "../mode-record.ts";
import type { PublicationInput } from "../publication.ts";
import type { SourceBindings } from "../service.ts";
import {
  type RepositorySubject,
  registryPath,
  type TrackerSubject,
} from "../subjects.ts";
import {
  append,
  BRANCH,
  FOREIGN_FORK,
  FORK,
  REPO,
  recordText,
  refused,
  START_MS,
  seededStore,
  seededTrackerStore,
  service,
  TRACKER,
} from "./fixtures.ts";

const ORG_DEFAULT = serializeOrgDefault({
  schemaVersion: 1,
  mode: "unmanaged",
  neverEnrolled: true,
  updatedAtMs: START_MS,
  priorDigest: null,
});

const ENROLLED = { instanceId: "hub-a", authorityGeneration: 1 };
const POLICY = { pinnedInstanceId: "hub-a", authorityGeneration: 1 };

/** A publication from `source` into `destination`, touching `trackers`. */
function publication(
  overrides: Partial<PublicationInput> = {},
  route: {
    destination?: RepositorySubject;
    source?: RepositorySubject;
    trackers?: TrackerSubject[];
  } = {},
): PublicationInput {
  return {
    target: {
      destination: route.destination ?? REPO,
      source: route.source ?? REPO,
      branch: "feature/work-1",
      trackerItems: (route.trackers ?? []).map((subject) => ({
        subject,
        itemId: "item-1",
      })),
    },
    entryPoint: "harness",
    localEnrollment: null,
    repositoryPolicy: null,
    unresolvedSends: 0,
    ...overrides,
  };
}

/** A registry where `REPO` is managed by `hub-a` at generation 1. */
async function managedRepo(): Promise<SourceBindings> {
  const store = await seededStore();
  const bindings = service(store);
  await bindings.activate(REPO, { instanceId: "hub-a", unresolvedSends: 0 });
  return bindings;
}

describe("a fresh clone or a reverted policy cannot publish to a managed repository", () => {
  test("a fresh clone with no local enrollment is refused", async () => {
    const bindings = await managedRepo();
    expect(
      await bindings.checkPublication(
        publication({ repositoryPolicy: POLICY }),
      ),
    ).toMatchObject(refused("local-enrollment-missing"));
    expect(await bindings.checkPublication(publication())).toMatchObject(
      refused("local-enrollment-missing"),
    );
  });

  test("a policy reverted to pre-enrollment contents is refused even with a valid enrollment", async () => {
    const bindings = await managedRepo();
    for (const repositoryPolicy of [
      null,
      { pinnedInstanceId: "hub-other", authorityGeneration: 1 },
    ])
      expect(
        await bindings.checkPublication(
          publication({ localEnrollment: ENROLLED, repositoryPolicy }),
        ),
      ).toMatchObject(refused("repository-policy"));
  });

  test("an enrollment for another instance is refused", async () => {
    const bindings = await managedRepo();
    expect(
      await bindings.checkPublication(
        publication({
          localEnrollment: { instanceId: "hub-other", authorityGeneration: 1 },
          repositoryPolicy: POLICY,
        }),
      ),
    ).toMatchObject(refused("local-enrollment-mismatch"));
  });

  test("an enrollment and a policy that agree with the record allow managed publication", async () => {
    const bindings = await managedRepo();
    expect(
      await bindings.checkPublication(
        publication({
          localEnrollment: ENROLLED,
          repositoryPolicy: POLICY,
          entryPoint: "dispatcher",
          unresolvedSends: 2,
        }),
      ),
    ).toMatchObject({
      allowed: true,
      mode: "managed",
      entryPoint: "dispatcher",
      verifiedAtMs: START_MS,
      bindings: [{ mode: "managed", pinnedInstanceId: "hub-a" }],
    });
  });

  test("a generation behind the record is stale (409); one ahead of it is uncertain (403)", async () => {
    const bindings = await managedRepo();
    await bindings.transfer(REPO, {
      fromInstanceId: "hub-a",
      toInstanceId: "hub-a",
      expectedGeneration: 1,
      drained: true,
      unresolvedSends: 0,
    });
    const at = (generation: number) => ({
      localEnrollment: { instanceId: "hub-a", authorityGeneration: generation },
      repositoryPolicy: { pinnedInstanceId: "hub-a", authorityGeneration: 2 },
    });
    expect(await bindings.checkPublication(publication(at(1)))).toMatchObject(
      refused("local-enrollment-stale", 409),
    );
    expect(await bindings.checkPublication(publication(at(3)))).toMatchObject(
      refused("local-enrollment-ahead"),
    );
    expect(await bindings.checkPublication(publication(at(2)))).toMatchObject({
      allowed: true,
      mode: "managed",
    });
  });

  test("managed sources at different generations are refused: one claim cannot match both", async () => {
    const store = await seededStore();
    for (const subject of [REPO, FORK])
      await service(store).activate(subject, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      });
    await service(store).transfer(FORK, {
      fromInstanceId: "hub-a",
      toInstanceId: "hub-a",
      expectedGeneration: 1,
      drained: true,
      unresolvedSends: 0,
    });
    const at = (generation: number) =>
      publication(
        {
          localEnrollment: {
            instanceId: "hub-a",
            authorityGeneration: generation,
          },
          repositoryPolicy: {
            pinnedInstanceId: "hub-a",
            authorityGeneration: generation,
          },
        },
        { source: FORK },
      );
    expect(await service(store).checkPublication(at(1))).toMatchObject(
      refused("local-enrollment-stale", 409),
    );
    expect(await service(store).checkPublication(at(2))).toMatchObject(
      refused("local-enrollment-ahead"),
    );
  });

  test("managed subjects pinned to different instances are refused", async () => {
    const store = await seededStore();
    await service(store).activate(REPO, {
      instanceId: "hub-a",
      unresolvedSends: 0,
    });
    await service(store).activate(FORK, {
      instanceId: "hub-b",
      unresolvedSends: 0,
    });
    expect(
      await service(store).checkPublication(
        publication(
          { localEnrollment: ENROLLED, repositoryPolicy: POLICY },
          { source: FORK },
        ),
      ),
    ).toMatchObject(refused("managed-sources-disagree"));
  });
});

describe("a verified never-enrolled source permits standalone work without hub configuration", () => {
  test("verified absence allows unmanaged publication with no enrollment and no policy", async () => {
    const bindings = service(await seededStore());
    expect(await bindings.checkPublication(publication())).toMatchObject({
      allowed: true,
      mode: "unmanaged",
      bindings: [{ mode: "unmanaged", proof: "verified-absence" }],
    });
    const trackerStore = await seededTrackerStore();
    expect(
      await service(trackerStore).checkPublication(
        publication({}, { trackers: [TRACKER] }),
      ),
    ).toMatchObject({
      allowed: true,
      mode: "unmanaged",
      bindings: [
        { mode: "unmanaged", proof: "verified-absence" },
        { mode: "unmanaged", proof: "explicit-record" },
      ],
    });
  });

  test("a namespace never-enrolled declaration allows unmanaged publication and refuses managed activation", async () => {
    const store = await seededStore({ "org-default.json": ORG_DEFAULT });
    const bindings = service(store);
    expect(await bindings.checkPublication(publication())).toMatchObject({
      allowed: true,
      mode: "unmanaged",
      bindings: [{ proof: "namespace-never-enrolled", authorityGeneration: 0 }],
    });
    expect(
      await bindings.activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      }),
    ).toMatchObject(refused("namespace-never-enrolled"));
  });

  test("a managed record under a never-enrolled declaration contradicts it", async () => {
    const store = await seededStore({ "org-default.json": ORG_DEFAULT });
    await append(store, { "repos/1001.json": recordText() });
    expect(await service(store).verify(REPO)).toMatchObject(
      refused("namespace-declaration-contradicted"),
    );
  });

  test("any other org-default.json contents prove nothing", async () => {
    const store = await seededStore({
      "org-default.json": `${JSON.stringify({ schemaVersion: 1, mode: "managed" })}\n`,
    });
    expect(await service(store).checkPublication(publication())).toMatchObject(
      refused("namespace-declaration-invalid"),
    );
  });

  test("an explicit unmanaged record proves a tracker namespace unmanaged", async () => {
    const store = await seededStore({ "org-default.json": ORG_DEFAULT });
    // The repository namespace's declaration does not cover a tracker
    // namespace: without its own record, the tracker proves nothing.
    expect(await service(store).verify(TRACKER)).toMatchObject(
      refused("tracker-unproven"),
    );
    await append(store, {
      [await registryPath(TRACKER)]: recordText({
        mode: "unmanaged",
        pinnedInstanceId: null,
        authorityGeneration: 0,
      }),
    });
    expect(
      await service(store).checkPublication(
        publication({}, { trackers: [TRACKER] }),
      ),
    ).toMatchObject({
      allowed: true,
      mode: "unmanaged",
      bindings: [
        { proof: "namespace-never-enrolled" },
        { proof: "explicit-record" },
      ],
    });
  });

  test("an unresolved send refuses local unmanaged publication", async () => {
    const bindings = service(await seededStore());
    expect(
      await bindings.checkPublication(publication({ unresolvedSends: 1 })),
    ).toMatchObject(refused("unresolved-send"));
    expect(
      await bindings.checkPublication(publication({ unresolvedSends: 0 })),
    ).toMatchObject({ allowed: true, mode: "unmanaged" });
  });

  test("a local enrollment that disagrees with an unmanaged registry is refused", async () => {
    const bindings = service(await seededStore());
    expect(
      await bindings.checkPublication(
        publication({ localEnrollment: ENROLLED }),
      ),
    ).toMatchObject(refused("hub-configuration-disagrees"));
  });

  test("a repository policy that pins a hub for an unmanaged source is refused", async () => {
    const bindings = service(await seededStore());
    expect(
      await bindings.checkPublication(
        publication({ repositoryPolicy: POLICY }),
      ),
    ).toMatchObject(refused("hub-configuration-disagrees"));
  });
});

describe("the real source branch is verified across repositories", () => {
  test("a managed source repository refuses local unmanaged publication into an unmanaged destination", async () => {
    const store = await seededStore();
    await service(store).activate(FORK, {
      instanceId: "hub-a",
      unresolvedSends: 0,
    });
    expect(
      await service(store).checkPublication(
        publication({}, { destination: REPO, source: FORK }),
      ),
    ).toMatchObject(refused("local-enrollment-missing"));
  });

  test("a fork in another owner's namespace is refused by this registry, which has no file for it", async () => {
    const store = await seededStore();
    const head = await store.readRef(BRANCH);
    if (head === null) throw new Error("the seeded registry has no head");
    // Absence here would read as verified-absence if the scope were not checked.
    expect(
      await store.readFile(head, await registryPath(FOREIGN_FORK)),
    ).toBeNull();
    expect(
      await service(store).checkPublication(
        publication({}, { destination: REPO, source: FOREIGN_FORK }),
      ),
    ).toMatchObject(refused("outside-registry"));
  });

  test("the same pull request is a managed publication when enrollment and policy agree", async () => {
    const store = await seededStore();
    await service(store).activate(FORK, {
      instanceId: "hub-a",
      unresolvedSends: 0,
    });
    expect(
      await service(store).checkPublication(
        publication(
          { localEnrollment: ENROLLED, repositoryPolicy: POLICY },
          { destination: REPO, source: FORK },
        ),
      ),
    ).toMatchObject({
      allowed: true,
      mode: "managed",
      bindings: [
        { mode: "unmanaged", proof: "verified-absence" },
        { mode: "managed", pinnedInstanceId: "hub-a" },
      ],
    });
  });

  test("a managed tracker namespace refuses local unmanaged publication through one of its items", async () => {
    const store = await seededTrackerStore();
    await service(store).activate(TRACKER, {
      instanceId: "hub-a",
      unresolvedSends: 0,
    });
    expect(
      await service(store).checkPublication(
        publication({}, { trackers: [TRACKER, TRACKER] }),
      ),
    ).toMatchObject(refused("local-enrollment-missing"));
  });

  test("an invalid source branch, item ID or source kind is refused", async () => {
    const bindings = service(await seededStore());
    const valid = publication();
    expect(
      await bindings.checkPublication({
        ...valid,
        target: { ...valid.target, branch: "" },
      }),
    ).toMatchObject(refused("invalid-publication"));
    expect(
      await bindings.checkPublication({
        ...valid,
        target: {
          ...valid.target,
          trackerItems: [{ subject: TRACKER, itemId: "a/../b" }],
        },
      }),
    ).toMatchObject(refused("invalid-publication"));
    expect(
      await bindings.checkPublication({
        ...valid,
        target: { ...valid.target, source: TRACKER as never },
      }),
    ).toMatchObject(refused("invalid-publication"));
  });
});

describe("local publication returns only after an owner-authorized drained removal", () => {
  test("after a drained removal at a higher generation, local publication is allowed", async () => {
    const bindings = await managedRepo();
    expect(
      await bindings.remove(REPO, {
        instanceId: "hub-a",
        expectedGeneration: 1,
        drainedRemoval: { authorizedBy: "owner-1", drainedAtMs: START_MS },
        unresolvedSends: 0,
      }),
    ).toMatchObject({
      mode: "unmanaged",
      proof: "explicit-record",
      authorityGeneration: 2,
    });
    expect(await bindings.checkPublication(publication())).toMatchObject({
      allowed: true,
      mode: "unmanaged",
      bindings: [{ proof: "explicit-record", authorityGeneration: 2 }],
    });
  });
});
