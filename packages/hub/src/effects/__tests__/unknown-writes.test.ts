// Scope: what the Hub leaves to a person although GitHub shows something that
// could be the write: it never takes a likeness for the write itself.
import { expect, test } from "bun:test";
import type { EffectTarget } from "@jig/protocol/contract";
import { digestBytes } from "../../recovery-log/integrity.ts";
import type { ForgeReader } from "../forge-reading.ts";
import { type UnknownWritesOptions, unknownWrites } from "../unknown-writes.ts";

type Hub = UnknownWritesOptions["hub"];
type Described = NonNullable<ReturnType<Hub["describedEffect"]>>;

const REPO = "sample/widgets";
const SENT = "5".repeat(40);
const ID = "a".repeat(32);
const HOUR = 3_600_000;
const BOUNDS = { withinMs: 1_000, signal: new AbortController().signal };
const digestOf = (text: string) => digestBytes(new TextEncoder().encode(text));

const push: EffectTarget = {
  repo: REPO,
  branch: "topic",
  expectedHeadSha: null,
  expectedNewHeadSha: SENT,
  patchDigest: digestOf("patch"),
  bindingAuthorityGeneration: 1,
};
const opening: EffectTarget = {
  action: "pr-open",
  repo: REPO,
  baseBranch: "main",
  headBranch: "topic",
  titleDigest: digestOf("Fix it"),
  bodyDigest: digestOf("Because."),
  bindingAuthorityGeneration: 1,
};
const head = { ref: "topic", sha: SENT, repo: { full_name: REPO } };
const forge: ForgeReader = {
  rest: async ({ path }) => {
    const body = path.includes("/matching-refs/")
      ? [{ ref: "refs/heads/topic", object: { sha: SENT } }]
      : [
          {
            number: 7,
            title: "Fix it, renamed",
            body: "Because.",
            state: "open",
            created_at: new Date(HOUR + 5_000).toISOString(),
            html_url: `https://github.com/${REPO}/pull/7`,
            head,
            base: { ref: "main" },
          },
        ];
    return { ok: true, value: { body: JSON.stringify(body) } };
  },
};

/** One write that waits, and every decision that was recorded of it. */
function waiting(effect: Partial<Described>, reader = forge, fails = false) {
  const decided: unknown[] = [];
  let state: Described["state"] = effect.state ?? "escalated";
  const hub: Hub = {
    describedEffect: () => ({
      reservationId: ID,
      invocationId: "b".repeat(32),
      effectKind: "git.push",
      target: push,
      workId: "issue:github.com:1:2",
      attempt: 1,
      hostId: "host",
      hostRevoked: false,
      handedOverAtMs: HOUR,
      ...effect,
      state,
    }),
    commitBehind: () => SENT,
    resolveEffect: async (decision) => {
      if (fails) throw new Error("the log is away");
      decided.push(decision);
      return { ok: true } as Awaited<ReturnType<Hub["resolveEffect"]>>;
    },
  };
  return {
    decided,
    escalate: () => {
      state = "escalated";
    },
    writes: unknownWrites({ hub, forge: reader, now: () => 2 * HOUR }),
  };
}

test("a pull request that only looks like the one that was sent stays a question", async () => {
  const { writes, decided } = waiting({
    effectKind: "forge.write",
    target: opening,
  });
  expect(await writes.again(ID, BOUNDS)).toBe(false);
  expect(await writes.check(ID, BOUNDS)).toMatchObject({
    state: "waiting",
    answers: ["arrived", "did-not-arrive"],
  });
  expect(decided).toEqual([]);
});

test("a write that the Hub never let the machine begin did not arrive", async () => {
  const { writes, decided } = waiting({
    invocationId: null,
    handedOverAtMs: null,
  });
  expect(await writes.again(ID, BOUNDS)).toBe(false);
  expect(await writes.check(ID, BOUNDS)).toMatchObject({
    answers: ["did-not-arrive"],
    absentFromMs: null,
  });
  expect(decided).toEqual([]);
});

test.each(["launch", "pr.merge"] as const)(
  "a %s is not settled here",
  async (effectKind) => {
    const { writes, decided } = waiting({ effectKind });
    expect(await writes.again(ID, BOUNDS)).toBe(false);
    expect(await writes.check(ID, BOUNDS)).toBeUndefined();
    const answer = { reservationId: ID, evidence: "", operatorId: "alice" };
    expect(
      await writes.answer(
        { ...answer, answer: "did-not-arrive" },
        () => true,
        BOUNDS,
      ),
    ).toEqual({ ok: false, code: "effect-forbidden" });
    expect(decided).toEqual([]);
  },
);

test("a look that fails does not keep the write from becoming a question", async () => {
  const { writes, decided } = waiting(
    { state: "possibly-sent" },
    { rest: () => Promise.reject(new Error("a defect")) },
  );
  const looked = await writes.before(ID, BOUNDS);
  expect(await looked.settle()).toBe(false);
  expect(decided).toEqual([]);
});

test("a record that fails leaves the write to the next look", async () => {
  const { writes, escalate } = waiting({ state: "possibly-sent" }, forge, true);
  const looked = await writes.before(ID, BOUNDS);
  escalate();
  expect(await looked.settle()).toBe(false);
});

/** A branch that is somewhere else than the write left it. */
const branchAt = (sha: string): ForgeReader => ({
  rest: async ({ path }) =>
    path.includes("/matching-refs/")
      ? {
          ok: true,
          value: {
            body: JSON.stringify([
              { ref: "refs/heads/topic", object: { sha } },
            ]),
          },
        }
      : { ok: false, failure: { code: "not-found", reason: "none" } },
});

test("an answer is bound to more than the words on the card", async () => {
  const [one, other] = [`${"6".repeat(39)}1`, `${"6".repeat(39)}2`];
  const before = await waiting({}, branchAt(one)).writes.check(ID, BOUNDS);
  const after = waiting({}, branchAt(other));
  const now = await after.writes.check(ID, BOUNDS);
  expect(now?.shown).toEqual(before?.shown ?? null);
  expect(before?.evidence).toBeString();
  expect(
    await after.writes.answer(
      {
        reservationId: ID,
        evidence: before?.evidence ?? "",
        answer: "did-not-arrive",
        operatorId: "alice",
      },
      () => true,
      BOUNDS,
    ),
  ).toEqual({ ok: false, code: "stale-revision" });
  expect(after.decided).toEqual([]);
});
