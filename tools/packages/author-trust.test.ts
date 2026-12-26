// Scope: a host and a Hub of different releases still pass on a merge's review
// threads: neither gets a field that it does not know.
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import type { IdentityContext } from "../../packages/hub/src/identity/context.ts";
import { RequestRefusal } from "../../packages/hub/src/server/refusal.ts";
import { worldHandlers } from "../../packages/hub/src/work/world.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
} from "./hub-enrollment-fixture.ts";

const REPO = "sample/widgets";
const WORK = "pull:forge:1:7";
const plain = { author: "someone", body: "Later.", createdAtMs: 1 };
const thread = { threadId: "PRRT_1", threadRevision: 1, resolved: true };
const told = { ...plain, authorTrust: "outside", clipped: true } as const;

/** The Hub's own handler, on a merge with one thread. */
function handler(now: () => number) {
  const context = {
    now,
    random: randomBytes,
    hub: {
      findCredential: () => ({
        live: true,
        enrollment: { hostId: "host-1", scope: { repositories: [REPO] } },
      }),
      runningFollowup: () => ({
        repo: REPO,
        prNumber: 7,
        mergeSha: "a".repeat(40),
        evidenceRevision: 3,
      }),
    },
    followupThreads: async () => [{ ...thread, comments: [told] }],
  } as unknown as IdentityContext;
  return worldHandlers(context)["world.read"];
}

/** What a host reads from a Hub, and the fields it asked with. */
async function readFrom(name: string, isOlder: boolean) {
  using scratch = enrollmentScratch();
  const asked: string[][] = [];
  const answer = handler(() => scratch.clock.now());
  await using hub = await openHub(scratch, name, {
    watched: (kind, handle) =>
      kind === "world.read"
        ? (request) => {
            const { payload } = request.message as unknown as {
              payload: object;
            };
            asked.push(Object.keys(payload).sort());
            if (isOlder && "authorTrust" in payload)
              throw new RequestRefusal("invalid-request");
            return answer(request);
          }
        : handle,
  });
  const host = openHost(scratch, hub);
  await host.join();
  const client = hostHub(host.state, scratch.clock);
  return { read: await client.world(WORK, true), asked };
}

test("a Hub tells a host that asks for it how far each author is trusted", async () => {
  const { read, asked } = await readFrom("trust-new", false);
  expect(read.threads).toEqual([{ ...thread, comments: [told] }]);
  expect(asked).toEqual([["authorTrust", "include", "workId"]]);
});

test("a host that does not ask still reads that a text was cut", async () => {
  const { read, asked } = await readFrom("trust-old", true);
  expect(read.threads).toEqual([
    { ...thread, comments: [{ ...plain, body: "Later. [text clipped]" }] },
  ]);
  expect(asked).toEqual([
    ["authorTrust", "include", "workId"],
    ["include", "workId"],
  ]);
});
