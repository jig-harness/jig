import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createScriptedClock } from "../../core/__tests__/scripted-clock.ts";
import type { WebhookSource } from "../../server/types.ts";
import { configuredSource } from "../bound-scope.ts";
import type { IssueLister } from "../issue-listing.ts";
import { type ScheduleOptions, startSourceSchedule } from "../schedule.ts";
import { createWebhookVerifier } from "../verifier.ts";

const FIVE_MINUTES_MS = 300_000;
const team = (trackerInstanceId: string, trackerNamespace: string) =>
  configuredSource({ kind: "tracker", trackerInstanceId, trackerNamespace });

/** The namespaces each lister was asked for while every source is served. */
async function listings(
  sources: ScheduleOptions["sources"],
  kinds: readonly string[],
) {
  const clock = createScriptedClock();
  const asked: string[] = [];
  const lister = (name: string): IssueLister => ({
    async list(namespace) {
      asked.push(`${name} ${namespace}`);
      return { read: 0, holdUntilAtMs: null };
    },
  });
  const schedule = startSourceSchedule({
    clock,
    nowMs: clock.wallMs,
    sources,
    scope: {
      check: async () => ({ kind: "served", authorityGeneration: 1 }),
    },
    storage: { nextSourceInvalidation: () => undefined },
    refresher: { refreshPending: async () => [] },
    scanner: { scan: async () => ({ kind: "completed" }) },
    lister: lister("forge"),
    trackerListers: new Map(kinds.map((kind) => [kind, lister(kind)])),
    recover: () => Promise.resolve(),
    onDefect: ({ cause }: { cause: string }) => asked.push(`defect ${cause}`),
  } as unknown as ScheduleOptions);
  await clock.advance(0);
  await clock.advance(FIVE_MINUTES_MS);
  await schedule[Symbol.asyncDispose]();
  return asked.sort();
}

test("a source is listed by the lister of its own kind and by no other", async () => {
  expect(
    await listings([team("sample.one", "PROJ")], ["linear", "sample"]),
  ).toEqual(["sample PROJ", "sample PROJ"]);
  expect(
    await listings(
      [team("org-1", "team-1"), team("sample.one", "PROJ")],
      ["linear", "sample"],
    ),
  ).toEqual(["linear team-1", "linear team-1", "sample PROJ", "sample PROJ"]);
});

test("a source of a kind without a lister is not handed to another kind's", async () => {
  expect(await listings([team("sample.one", "PROJ")], ["linear"])).toEqual([]);
});

const NOW_MS = 1_765_900_000_000;
const verifier = (secrets: Record<string, readonly string[]>) =>
  createWebhookVerifier({ secrets, nowMs: () => NOW_MS });

test("a delivery of a kind without a verifier is refused, whatever it is signed with", async () => {
  const secret = "sample-secret";
  const text = JSON.stringify({ webhookTimestamp: NOW_MS });
  const hex = createHmac("sha256", secret).update(text).digest("hex");
  const verify = verifier({
    github: [secret],
    linear: [secret],
    sample: [secret],
  });
  const delivered = (source: string) =>
    verify(
      {
        source: source as WebhookSource,
        instanceId: "hub",
        headers: new Headers({
          "x-hub-signature-256": `sha256=${hex}`,
          "x-hub-signature": `sha256=${hex}`,
          "linear-signature": hex,
        }),
        body: new TextEncoder().encode(text),
      },
      new AbortController().signal,
      NOW_MS + 1_000,
    );
  expect(await delivered("github")).toBe(true);
  expect(await delivered("linear")).toBe(true);
  for (const kind of ["sample", "unknown", "constructor", ""])
    expect(await delivered(kind)).toBe(false);
});
