import { expect, test } from "bun:test";
import { canonicalDigest } from "../../../packages/protocol/src/effect-journal.ts";
import {
  releaseProblem,
  type RunningSet,
  revokedBy,
  signBody,
  standsAt,
  testedAt,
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

test("a release lists what every installation runs", () => {
  const codeWithout = (name: string) =>
    codeOf(
      verifyManifest(
        release.manifest({
          ...source,
          components: source.components.filter((c) => c.component !== name),
        }),
        roots,
      ),
    );
  expect(codeWithout("harness")).toBe("invalid-artifact");
  expect(codeWithout("integration")).toBe("ok");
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
  const back = {
    fromStep: "tools",
    toStep: "harness",
    direction: "reverse" as const,
  };
  expect(checked({})).toBe("ok");
  expect(checked({ expiresAtMs: NOW })).toBe("expired-transition");
  expect(checked({ issuedAtMs: NOW + DAY })).toBe("invalid-artifact");
  expect(checked({}, transition.sequence)).toBe("sequence-replay");
  for (const change of [
    { evidence: { ...evidence, operatorRace: false } },
    { evidence: { ...evidence, stepsExercised: ["baseline"] } },
    { edges: edges.map((edge) => ({ ...edge, readableBothWays: false })) },
    { edges: edges.map((edge) => ({ ...edge, toStep: "elsewhere" })) },
    // The way back was not tested against what the newer release wrote.
    { edges: [...edges, { ...edges[0], ...back }] as Transition["edges"] },
    { edges: edges.map((edge) => ({ ...edge, exercised: false })) },
    // The last step stands alone.
    { edges: edges.slice(0, -1) },
    { platforms: ["linux-x64", "darwin-arm64"] },
    { steps: [...steps, ...steps.slice(0, 1)] },
  ])
    expect(checked(change)).toBe("incomplete-evidence");
});

const verified = (manifest: typeof source) => ({
  manifest,
  digest: canonicalDigest(manifest),
});
const problemOf = (
  change: Partial<Transition>,
  [from, to] = [verified(source), verified(target)],
) => releaseProblem({ ...transition, ...change }, from, to);

test("a transition leads from its first release to its second one", () => {
  expect(problemOf({})).toBeUndefined();
  const again = verified({ ...source, sequence: 7 });
  for (const releases of [
    [again, verified(target)],
    [verified(source), again],
  ] as const)
    expect(problemOf({}, [...releases])).toContain("not the manifests");
  const { steps } = transition;
  // It would start after the source release, or end before the target one.
  expect(problemOf({ steps: steps.slice(1) })).toContain("leaves out the hub");
  expect(problemOf({ steps: steps.slice(0, -1) })).toContain(
    "leaves out the plugin",
  );
  // Its ends run every package of their release, and one of the other as well.
  const extra = (at: number, plugin: string) =>
    steps.map((step, index) =>
      index === at ? { ...step, toolPlugins: { codex: plugin } } : step,
    );
  expect(problemOf({ steps: extra(0, next.plugin) })).toContain(next.plugin);
  expect(problemOf({ steps: extra(steps.length - 1, old.plugin) })).toContain(
    old.plugin,
  );
  const other = packageSet("C");
  const smuggled = steps.map((step) => ({
    ...step,
    otherHosts: [
      {
        dispatcher: old.dispatcher,
        harness: other.harness,
        plugin: old.plugin,
        integration: "absent-optional" as const,
      },
    ],
  }));
  expect(problemOf({ steps: smuggled })).toContain(other.harness);
});

test("a step cannot leave out a package that its release lists", () => {
  const { steps } = transition;
  const without = (at: number) =>
    steps.map((step, index) =>
      index === at ? { ...step, front: "absent-optional" as const } : step,
    );
  expect(problemOf({ steps: without(steps.length - 1) })).toContain("front");
  expect(problemOf({ steps: without(0) })).toContain("front");
  expect(problemOf({ steps: without(3) })).toBeUndefined();
});

test("a plugin listed for one tool is not listed for others", () => {
  const plugins = packageSet("codex");
  const to = verified({
    ...target,
    components: [
      ...target.components.map((listed) =>
        listed.component === "plugin"
          ? { ...listed, toolId: "claude-code" }
          : listed,
      ),
      {
        component: "plugin" as const,
        version: "1.2.0",
        digest: plugins.plugin,
        toolId: "codex",
      },
    ],
  });
  const lastWith = (toolPlugins: Record<string, string>) =>
    problemOf(
      {
        targetManifestDigest: to.digest,
        steps: transition.steps.map((step, at, all) =>
          at === all.length - 1
            ? { ...step, plugin: "absent-optional", toolPlugins }
            : step,
        ),
      },
      [verified(source), to],
    );
  const both = { "claude-code": next.plugin, codex: plugins.plugin };
  expect(lastWith(both)).toBeUndefined();
  expect(lastWith({ ...both, codex: next.plugin })).toContain("plugin");
  expect(lastWith({ ...both, opencode: next.plugin })).toContain(
    "is not in the release",
  );
  expect(lastWith({ "claude-code": next.plugin })).toContain("leaves out");
});

const running = (change: Partial<RunningSet> = {}): RunningSet => ({
  hub: next.hub,
  dispatcher: old.dispatcher,
  harness: old.harness,
  plugins: { "claude-code": old.plugin },
  platform: "linux-x64",
  exchangeVersion: 2,
  schemaVersion: 8,
  ...change,
});
const namesOf = (set: RunningSet) =>
  testedAt(transition, set).map(({ step }) => step);

test("only a listed combination is allowed, never one inferred from pairs", () => {
  expect(namesOf(running())).toContain("writer");
  // Each of these packages is in the transition, but not beside the others.
  expect(namesOf(running({ harness: next.harness }))).toEqual([]);
  expect(
    namesOf(running({ hub: old.hub, dispatcher: next.dispatcher })),
  ).toEqual([]);
  expect(namesOf(running({ exchangeVersion: 3 }))).toEqual([]);
  expect(namesOf(running({ schemaVersion: 7 }))).toEqual([]);
  expect(namesOf(running({ platform: "darwin-arm64" }))).toEqual([]);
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
  const own = { ...transition, steps };
  const set = running({ plugins: { "claude-code": old.plugin, codex } });
  expect(testedAt(own, set)).not.toEqual([]);
  expect(testedAt(own, { ...set, plugins: { codex: old.plugin } })).toEqual([]);
});

test("a package that a host lacks passes only where that set lacked it", () => {
  const steps = transition.steps.map((step) => ({
    ...step,
    testedWithout: [],
    // Another set without a poller says nothing about this one.
    otherHosts: [
      {
        dispatcher: next.dispatcher,
        harness: old.harness,
        plugin: old.plugin,
        integration: old.integration,
        testedWithout: ["integration" as const],
      },
    ],
  }));
  const present = { ...transition, steps };
  expect(testedAt(present, running())).toEqual([]);
  expect(
    testedAt(present, running({ integration: old.integration })),
  ).not.toEqual([]);
  expect(testedAt(transition, running({ plugins: {} }))).toEqual([]);
  const none = steps.map((step) => ({
    ...step,
    plugin: "absent-optional" as const,
    integration: "absent-optional" as const,
  }));
  expect(
    testedAt({ ...transition, steps: none }, running({ plugins: {} })),
  ).not.toEqual([]);
});

test("a host stands only at the steps whose own packages it runs", () => {
  const names = (set: RunningSet) =>
    standsAt(transition, set).map(({ step }) => step);
  // It was tested beside the last step too, and has not come that far.
  expect(namesOf(running())).toContain("tools");
  expect(names(running())).toEqual(["writer", "front", "app", "poller"]);
  expect(names(running({ dispatcher: next.dispatcher }))).toEqual([
    "dispatcher",
  ]);
});

test("a list of revocations that lost one, or an older one, is refused", () => {
  const first = revocationOf(3, { componentDigests: [next.harness] });
  const second = revocationOf(5, { manifestDigests: [old.hub] });
  const statement = release.freshness([first, second]);
  const last = { highestSequence: 5, checkedAtMs: NOW };
  const at = { nowMs: NOW, maxAgeMs: DAY, last };
  const check = (known: (typeof first)[], limits = at, file = statement) =>
    codeOf(verifyFreshness(file, known, roots, limits));
  expect(check([first, second])).toBe("ok");
  expect(check([second])).toBe("incomplete-evidence");
  expect(check([first])).toBe("incomplete-evidence");
  // The same name with another body withdraws something else.
  expect(check([{ ...first, componentDigests: [] }, second])).toBe(
    "incomplete-evidence",
  );
  const after = { ...last, highestSequence: 6 };
  expect(check([first, second], { ...at, last: after })).toBe(
    "sequence-replay",
  );
  const later = { ...last, checkedAtMs: NOW + 1 };
  expect(check([first, second], { ...at, last: later })).toBe(
    "sequence-replay",
  );
  expect(check([first, second], { ...at, nowMs: NOW + 2 * DAY })).toBe(
    "revocation-stale",
  );
  // A statement that leaves one out does not hide what this Hub already has.
  const none = { highestSequence: 0, checkedAtMs: 0 };
  expect(
    check([first, second], { ...at, last: none }, release.freshness([first])),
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
