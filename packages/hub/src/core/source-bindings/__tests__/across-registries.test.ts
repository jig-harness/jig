import { describe, expect, test } from "bun:test";
import { checkPublicationAcross } from "../across-registries.ts";
import type { PublicationInput } from "../publication.ts";
import type { SourceBindings } from "../service.ts";
import type { RepositorySubject, TrackerSubject } from "../subjects.ts";
import {
  FOREIGN_FORK,
  LOCATION,
  manualClock,
  OTHER_LOCATION,
  REPO,
  refused,
  START_MS,
  seededStore,
  seededTrackerStore,
  service,
  TRACKER,
} from "./fixtures.ts";

const ENROLLED = { instanceId: "hub-a", authorityGeneration: 1 };
const POLICY = { pinnedInstanceId: "hub-a", authorityGeneration: 1 };

/** A pull request from `source` into `REPO`, touching `trackers`. */
function pullRequest(
  source: RepositorySubject,
  overrides: Partial<PublicationInput> = {},
  trackers: TrackerSubject[] = [],
): PublicationInput {
  return {
    target: {
      destination: REPO,
      source,
      branch: "feature/work-1",
      trackerItems: trackers.map((subject) => ({ subject, itemId: "item-1" })),
    },
    entryPoint: "harness",
    localEnrollment: null,
    repositoryPolicy: null,
    unresolvedSends: 0,
    ...overrides,
  };
}

/** The `owner-1` registry and the `owner-2` registry, each in its own store. */
async function twoRegistries(): Promise<{
  own: SourceBindings;
  other: SourceBindings;
}> {
  const clock = manualClock();
  return {
    own: service(await seededTrackerStore(), clock),
    other: service(await seededStore(), clock, OTHER_LOCATION),
  };
}

const nowMs = () => START_MS;

describe("a publication whose sources live in different owners' registries is checked against each", () => {
  test("a fork its own registry says is managed refuses local publication", async () => {
    const { own, other } = await twoRegistries();
    await other.activate(FOREIGN_FORK, {
      instanceId: "hub-a",
      unresolvedSends: 0,
    });
    expect(
      await checkPublicationAcross({
        registries: [own, other],
        input: pullRequest(FOREIGN_FORK),
        nowMs,
      }),
    ).toMatchObject(refused("local-enrollment-missing"));
    expect(
      await checkPublicationAcross({
        registries: [own, other],
        input: pullRequest(FOREIGN_FORK, {
          localEnrollment: ENROLLED,
          repositoryPolicy: POLICY,
        }),
        nowMs,
      }),
    ).toMatchObject({
      allowed: true,
      mode: "managed",
      bindings: [
        { mode: "unmanaged", proof: "verified-absence" },
        { mode: "managed", pinnedInstanceId: "hub-a" },
      ],
    });
  });

  test("local publication is allowed when every covering registry proves its sources unmanaged", async () => {
    const { own, other } = await twoRegistries();
    expect(
      await checkPublicationAcross({
        registries: [other, own],
        input: pullRequest(FOREIGN_FORK),
        nowMs,
      }),
    ).toMatchObject({
      allowed: true,
      mode: "unmanaged",
      verifiedAtMs: START_MS,
      bindings: [
        { mode: "unmanaged", proof: "verified-absence" },
        { mode: "unmanaged", proof: "verified-absence" },
      ],
    });
    expect(
      await checkPublicationAcross({
        registries: [other, own],
        input: pullRequest(FOREIGN_FORK, {}, [TRACKER]),
        nowMs,
      }),
    ).toMatchObject({
      allowed: true,
      mode: "unmanaged",
      bindings: [
        { mode: "unmanaged", proof: "verified-absence" },
        { mode: "unmanaged", proof: "verified-absence" },
        { mode: "unmanaged", proof: "explicit-record" },
      ],
    });
  });

  test("a subject no registry covers is refused", async () => {
    const { own, other } = await twoRegistries();
    for (const input of [
      pullRequest(FOREIGN_FORK, {}, [
        { ...TRACKER, trackerInstanceId: "tracker-9" },
      ]),
      pullRequest({ ...FOREIGN_FORK, ownerId: "owner-3" }),
      pullRequest({ ...FOREIGN_FORK, forgeId: "forge-2" }),
    ])
      expect(
        await checkPublicationAcross({
          registries: [own, other],
          input,
          nowMs,
        }),
      ).toMatchObject(refused("registry-uncovered"));
    expect(
      await checkPublicationAcross({
        registries: [],
        input: pullRequest(REPO),
        nowMs,
      }),
    ).toMatchObject(refused("registry-uncovered"));
  });

  test("two registries that cover the same subject are refused", async () => {
    const { own } = await twoRegistries();
    const twin = service(await seededStore());
    expect(
      await checkPublicationAcross({
        registries: [own, twin],
        input: pullRequest(REPO),
        nowMs,
      }),
    ).toMatchObject(refused("registry-ambiguous"));
  });

  test("two registries configured for one tracker instance are refused, never two answers", async () => {
    const { own } = await twoRegistries();
    const rival = service(await seededStore(), manualClock(), {
      ...OTHER_LOCATION,
      provenance: "operator-config",
      trackerInstanceIds: [TRACKER.trackerInstanceId],
    });
    expect(
      await checkPublicationAcross({
        registries: [own, rival],
        input: pullRequest(REPO, {}, [TRACKER]),
        nowMs,
      }),
    ).toMatchObject(refused("registry-ambiguous"));
  });

  test("a convention location cannot hold a tracker namespace", async () => {
    const bindings = service(await seededStore(), manualClock(), {
      ...LOCATION,
      provenance: "forge-convention",
    });
    expect(await bindings.verify(TRACKER)).toMatchObject(
      refused("registry-location-invalid"),
    );
  });

  test("an invalid publication is refused before any registry is read", async () => {
    const { own, other } = await twoRegistries();
    const valid = pullRequest(FOREIGN_FORK);
    expect(
      await checkPublicationAcross({
        registries: [own, other],
        input: { ...valid, target: { ...valid.target, branch: "" } },
        nowMs,
      }),
    ).toMatchObject(refused("invalid-publication"));
  });

  test("each registry still refuses what it does not cover", async () => {
    const { own, other } = await twoRegistries();
    expect(own.covers(REPO)).toBe(true);
    expect(own.covers(TRACKER)).toBe(true);
    expect(own.covers(FOREIGN_FORK)).toBe(false);
    expect(other.covers(FOREIGN_FORK)).toBe(true);
    expect(other.covers(TRACKER)).toBe(false);
    expect(await other.verify(REPO)).toMatchObject(refused("outside-registry"));
  });
});
