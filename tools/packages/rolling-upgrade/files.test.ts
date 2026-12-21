import { expect, test } from "bun:test";
import {
  foreignPackage,
  type RunningSet,
  revokedBy,
  signBody,
  stepsOf,
  type Transition,
  TRANSITION_SCHEMA,
  verifyFreshness,
  verifyManifest,
  verifyRevocation,
  verifyTransition,
} from "../../../packages/protocol/src/rolling-upgrade/index.ts";
import {
  isHelloV2Reply,
  isHelloV2Request,
  isSwitchReply,
} from "../../../packages/protocol/src/rolling-upgrade/host-messages.ts";
import {
  DAY,
  manifestOf,
  NOW,
  packageSet,
  releaseKey,
  revocationOf,
  stepsBetween,
  transitionOf,
} from "./files-fixture.ts";

const release = releaseKey();
const roots = [release.root];
const [old, next] = [packageSet("A"), packageSet("B")];
const [source, target] = [manifestOf(old, 1, 8), manifestOf(next, 2, 8)];
const transition = transitionOf(source, target, stepsBetween(old, next, [8]));

const codeOf = (result: { ok: boolean; code?: string }) =>
  result.ok ? "ok" : result.code;
const checked = (change: Partial<Transition>, floor = 0) =>
  codeOf(
    verifyTransition(
      release.transition({ ...transition, ...change }),
      roots,
      NOW,
      floor,
    ),
  );

test("a signed file is believed only as it was signed, by a pinned key", () => {
  const signed = release.manifest(source);
  expect(verifyManifest(signed, roots)).toMatchObject({
    ok: true,
    value: { digest: transition.sourceManifestDigest },
  });
  const changed = { ...signed, manifest: { ...source, sequence: 9 } };
  expect(codeOf(verifyManifest(changed, roots))).toBe("invalid-signature");
  expect(codeOf(verifyManifest(signed, [releaseKey().root]))).toBe(
    "untrusted-key",
  );
  expect(codeOf(verifyManifest({ ...signed, extra: 1 }, roots))).toBe(
    "invalid-artifact",
  );
  const twice = [...source.components, ...source.components.slice(0, 1)];
  expect(
    codeOf(
      verifyManifest(release.manifest({ ...source, components: twice }), roots),
    ),
  ).toBe("invalid-artifact");
});

test("a signature made for one kind of file is none on another", () => {
  const signature = signBody(TRANSITION_SCHEMA, source, release.key);
  expect(
    codeOf(verifyManifest({ ...release.manifest(source), signature }, roots)),
  ).toBe("invalid-signature");
  const revocation = release.revocation(revocationOf(3, {}));
  expect(codeOf(verifyRevocation(revocation, roots))).toBe("ok");
});

test("a transition needs its dates, a new sequence and complete evidence", () => {
  const { evidence, edges, steps } = transition;
  expect(checked({})).toBe("ok");
  expect(checked({ expiresAtMs: NOW })).toBe("expired-transition");
  expect(checked({ issuedAtMs: NOW + DAY })).toBe("invalid-artifact");
  expect(checked({}, transition.sequence)).toBe("sequence-replay");
  for (const change of [
    { evidence: { ...evidence, operatorRace: false } },
    { evidence: { ...evidence, stepsExercised: ["baseline"] } },
    { edges: edges.map((edge) => ({ ...edge, readableBothWays: false })) },
    { edges: edges.map((edge) => ({ ...edge, toStep: "elsewhere" })) },
    {
      edges: edges.map((edge) => ({ ...edge, direction: "reverse" as const })),
    },
    { steps: [...steps, ...steps.slice(0, 1)] },
  ])
    expect(checked(change)).toBe("incomplete-evidence");
});

test("a transition may name only packages of its two releases", () => {
  expect(foreignPackage(transition, source, target)).toBeUndefined();
  const [first, ...rest] = transition.steps;
  const other = packageSet("C");
  const smuggled = {
    ...transition,
    steps: [
      ...rest,
      {
        ...first,
        otherHosts: [
          {
            dispatcher: old.dispatcher,
            harness: other.harness,
            plugin: old.plugin,
            integration: "absent-optional",
          },
        ],
      },
    ],
  } as Transition;
  expect(foreignPackage(smuggled, source, target)).toContain(other.harness);
});

const running = (change: Partial<RunningSet> = {}): RunningSet => ({
  hub: next.hub,
  dispatcher: old.dispatcher,
  harness: old.harness,
  plugins: { "claude-code": old.plugin },
  exchangeVersion: 2,
  schemaVersion: 8,
  ...change,
});
const namesOf = (set: RunningSet) =>
  stepsOf(transition, set).map(({ step }) => step);

test("only a listed combination is allowed, never one inferred from pairs", () => {
  expect(namesOf(running())).toContain("writer");
  // Each of these packages is in the transition, but not beside the others.
  expect(namesOf(running({ harness: next.harness }))).toEqual([]);
  expect(
    namesOf(running({ hub: old.hub, dispatcher: next.dispatcher })),
  ).toEqual([]);
  expect(namesOf(running({ exchangeVersion: 3 }))).toEqual([]);
  expect(namesOf(running({ schemaVersion: 7 }))).toEqual([]);
  expect(
    namesOf(
      running({ plugins: { "claude-code": old.plugin, codex: next.plugin } }),
    ),
  ).toEqual([]);
});

test("a tool with a plugin of its own is held to that plugin", () => {
  const codex = packageSet("codex").plugin;
  const steps = transition.steps.map((step) => ({
    ...step,
    toolPlugins: { codex },
    otherHosts: [],
  }));
  const set = running({ plugins: { "claude-code": old.plugin, codex } });
  expect(stepsOf({ steps }, set)).not.toEqual([]);
  expect(
    stepsOf({ steps }, { ...set, plugins: { codex: old.plugin } }),
  ).toEqual([]);
});

test("a list of revocations that lost one, or an older one, is refused", () => {
  const first = revocationOf(3, { componentDigests: [next.harness] });
  const second = revocationOf(5, { manifestDigests: ["sha256:x"] });
  const statement = release.freshness([first, second]);
  const at = { nowMs: NOW, maxAgeMs: DAY, floor: 5 };
  const check = (known: (typeof first)[], limits = at, file = statement) =>
    codeOf(verifyFreshness(file, known, roots, limits));
  expect(check([first, second])).toBe("ok");
  expect(check([second])).toBe("incomplete-evidence");
  expect(check([first])).toBe("incomplete-evidence");
  expect(check([first, second], { ...at, floor: 6 })).toBe("sequence-replay");
  expect(check([first, second], { ...at, nowMs: NOW + 2 * DAY })).toBe(
    "revocation-stale",
  );
  // An older statement cannot hide a revocation that this Hub already has.
  expect(
    check([first, second], { ...at, floor: 0 }, release.freshness([first])),
  ).toBe("incomplete-evidence");
  expect(
    revokedBy([first, second], { components: [old.harness, next.harness] }),
  ).toEqual({ what: next.harness, revocationId: first.revocationId });
});

test("a hello of version 2 is version 1 with the installed packages", () => {
  const hello = {
    kind: "host.hello",
    v: 2,
    id: "a".repeat(32),
    payload: {
      hostMode: "dispatcher",
      packageDigest: old.dispatcher,
      protocolVersions: [1, 2],
      capabilities: [],
      ownerEligible: false,
      installed: {
        platform: "linux-x64",
        dispatcher: old.dispatcher,
        harness: old.harness,
        plugins: { codex: old.plugin },
      },
    },
  };
  expect(isHelloV2Request(hello)).toBe(true);
  expect(isHelloV2Request({ ...hello, v: 1 })).toBe(false);
  const { installed, ...first } = hello.payload;
  expect(isHelloV2Request({ ...hello, payload: first })).toBe(false);
  expect(
    isHelloV2Request({
      ...hello,
      payload: { ...first, installed, surprise: true },
    }),
  ).toBe(false);
  expect(isHelloV2Reply(hello)).toBe(false);
});

test("a switch reply names every package to install", () => {
  const reply = {
    kind: "rollout.switch",
    v: 1,
    id: "b",
    replyTo: "a",
    payload: {
      reservationId: "r",
      fromStep: "poller",
      toStep: "dispatcher",
      expiresAtMs: NOW,
      permissionId: "p",
      generation: 1,
      targetManifestDigest: transition.targetManifestDigest,
      packages: {
        dispatcher: next.dispatcher,
        harness: old.harness,
        plugin: old.plugin,
        integration: "absent-optional",
      },
      serverTimeMs: NOW,
    },
  };
  expect(isSwitchReply(reply)).toBe(true);
  const { harness: _harness, ...short } = reply.payload.packages;
  expect(
    isSwitchReply({ ...reply, payload: { ...reply.payload, packages: short } }),
  ).toBe(false);
});
