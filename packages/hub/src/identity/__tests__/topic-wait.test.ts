// Scope: what a held wait checks between a decision of the Hub and its reply,
// at moments that a whole Hub can't be stopped at.
import { expect, test } from "bun:test";
import { refuse, succeed, type ViewerAccess } from "../../core/viewer/ports.ts";
import { RequestRefusal } from "../../server/refusal.ts";
import { heldPolls } from "../../viewer/limit.ts";
import { heldTopicWait } from "../topic-wait.ts";

const NOW = 1_800_000_000_000;
const access: ViewerAccess = {
  instanceId: "hub",
  principalId: "alice",
  principalKind: "human",
  audience: "cli",
  grantRevision: 1,
  grantExpiresAtMs: NOW + 3_600_000,
  scopeDigest: "0".repeat(64),
  repositories: [],
  capabilities: [],
  fleetScope: "none",
  teamIds: [],
  visibleHostIds: [],
};
const topicId = `topic_${"0".repeat(32)}`;
const asked = {
  topicId,
  term: 1,
  leadKey: "k".repeat(43),
  after: 0,
  waitMs: 20_000,
};
const quiet = {
  topicId,
  revision: 2,
  newest: 0,
  newestAtMs: null,
  unread: 0,
  open: [1],
};
const answered = {
  ...quiet,
  revision: 3,
  newest: 3,
  newestAtMs: NOW,
  unread: 1,
};

/** A wait that is held, and what a test turns while it is. With `waitMs` zero
 * or no place left, it is answered at once instead. */
function holding({ waitMs = asked.waitMs, hasPlace = true } = {}) {
  const state = {
    hasAccess: true,
    decides: true,
    reaches: true,
    standing: quiet,
    reads: 0,
  };
  let decision: () => void = () => undefined;
  const listening = Promise.withResolvers<void>();
  const polls = heldPolls(() => NOW);
  while (!hasPlace && polls.admitWait(access.principalId));
  const read = Promise.withResolvers<void>();
  const reply = heldTopicWait(
    {
      hub: {
        ready: async () => state.decides,
        onDecision(told) {
          decision = told;
          return () => undefined;
        },
      },
      now: () => NOW,
      viewers: {
        polls,
        verifyAccess: () =>
          state.hasAccess
            ? succeed(undefined)
            : refuse("token-revoked", "The token has ended"),
      },
    },
    {
      access,
      asked: { ...asked, waitMs },
      signal: new AbortController().signal,
    },
    {
      async look() {
        state.reads += 1;
        listening.resolve();
        const { standing } = state;
        if (waitMs === 0 || !hasPlace) await read.promise;
        return standing;
      },
      stands() {
        if (!state.reaches) throw new RequestRefusal("not-found");
      },
    },
  );
  return {
    state,
    polls,
    reply,
    /** Lets a wait that is answered at once go on after its read. */
    goOn: read.resolve,
    held: listening.promise,
    decide: () => decision(),
  };
}

test("access that ended is refused before the topic is read again", async () => {
  const { state, reply, held, decide } = holding();
  await held;
  Object.assign(state, { hasAccess: false, standing: answered });
  decide();
  await expect(reply).rejects.toThrow("has expired or been revoked");
  expect(state.reads).toBe(1);
});

test("access that ends while the topic is read gets no reply", async () => {
  const { state, reply, held, decide } = holding();
  await held;
  Object.defineProperty(state, "standing", {
    get() {
      state.hasAccess = false;
      return answered;
    },
  });
  decide();
  await expect(reply).rejects.toThrow("has expired or been revoked");
  expect(state.reads).toBe(2);
});

test("a topic that closes while the Hub proves that it decides gets no reply", async () => {
  const { state, reply, held, decide } = holding();
  await held;
  Object.defineProperty(state, "decides", {
    get() {
      state.reaches = false;
      return true;
    },
  });
  Object.assign(state, { standing: answered });
  decide();
  await expect(reply).rejects.toMatchObject({
    failure: { code: "not-found" },
  });
});

test("a Hub that no longer decides tells no news", async () => {
  const { state, reply, held, decide } = holding();
  await held;
  Object.assign(state, { decides: false, standing: answered });
  decide();
  await expect(reply).rejects.toThrow("cannot verify its recovery state");
});

for (const [name, options, againMs] of [
  ["asks for no time", { waitMs: 0 }, 0],
  ["finds no place", { hasPlace: false }, 30_000],
] as const)
  test(`a wait that ${name} looks once more before it is answered at once`, async () => {
    for (const [change, failure] of [
      [{ hasAccess: false }, { code: "token-revoked" }],
      [{ reaches: false }, { code: "not-found" }],
      [{ decides: false }, { code: "recovery-paused" }],
    ] as const) {
      const { state, reply, held, goOn } = holding(options);
      await held;
      Object.assign(state, change);
      goOn();
      await expect(reply).rejects.toMatchObject({ failure });
    }
    const { state, reply, goOn } = holding(options);
    goOn();
    expect(await reply).toEqual({ ...quiet, againMs });
    expect(state.reads).toBe(1);
  });

test("a Hub that stops ends the waits that it holds", async () => {
  const { polls, reply, held } = holding();
  await held;
  const began = performance.now();
  polls.end();
  await expect(reply).rejects.toThrow("cannot verify its recovery state");
  expect(performance.now() - began).toBeLessThan(1_000);
});
