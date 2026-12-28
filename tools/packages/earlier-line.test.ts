// Scope: that the Hub and its hosts read the records of the earlier dispatcher
// line as that line writes them. The records come from its own writers.
import { expect, test } from "bun:test";
import { LEDGER_BEAT_SECONDS } from "../../plugin/shared/liveness.ts";
import {
  type EarlierLine,
  earlierLineOf,
  isDriven,
} from "../../packages/protocol/src/earlier-line.ts";
import { FOLLOWUP_CLAIM } from "../../packages/harness/src/shared/records/followup-claims.ts";
import {
  claimRule,
  renderClaim,
} from "../../packages/harness/src/skills/drive-pr/lib/state/ledger-claims.ts";
import {
  ledgerFromState,
  renderLedger,
} from "../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import { freshState } from "../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import { beatWindowMs } from "../../packages/harness/src/skills/drive-pr/lib/ledger-window.ts";

const AT = "2026-12-21T10:00:00.000Z";
const START = Temporal.Instant.from(AT).epochMilliseconds;
const read = (...bodies: string[]): EarlierLine =>
  earlierLineOf(bodies.map((body) => ({ body, createdAt: AT, vouched: true })));

function ledger(state: "running" | "stopped", beatSeconds?: number) {
  const rendered = renderLedger(
    ledgerFromState(freshState(7), {
      generation: 2,
      driver: {
        actor: "tree",
        clone: "clone",
        heartbeat: AT,
        state,
        ...(beatSeconds === undefined ? {} : { beatSeconds }),
      },
      narrative: ["A text with --> and <!-- in it."],
      claims: [],
    }),
  );
  if (!("body" in rendered)) throw new Error("the ledger did not render");
  return rendered.body;
}

const claim = (beatSeconds?: number) =>
  renderClaim({
    actor: "tree",
    clone: "clone",
    generation: 2,
    at: AT,
    ...(beatSeconds === undefined ? {} : { beatSeconds }),
  });

test("a drive counts for exactly as long as that line counts it", () => {
  for (const beat of [undefined, 1, LEDGER_BEAT_SECONDS, 600, 100_000]) {
    const until = START + beatWindowMs(beat);
    expect(read(ledger("running", beat))).toEqual({ drivenUntilMs: until });
    expect(read(claim(beat))).toEqual({ drivenUntilMs: until });
    const { lapseMs } = claimRule();
    if (typeof lapseMs !== "function") throw new Error("a fixed window");
    const payload = beat === undefined ? {} : { beatSeconds: beat };
    expect(lapseMs({ id: 1, key: "takeover:2", createdAt: AT, payload })).toBe(
      until - START,
    );
    expect(isDriven(read(claim(beat)), until - 1)).toBe(true);
    expect(isDriven(read(claim(beat)), until)).toBe(false);
  }
});

test("a claim counts from the forge creation time, not the at in its body", () => {
  const oldBody = renderClaim({
    actor: "tree",
    clone: "clone",
    generation: 2,
    at: "2020-01-01T00:00:00.000Z",
  });
  expect(
    earlierLineOf([{ body: oldBody, createdAt: AT, vouched: true }]),
  ).toEqual({ drivenUntilMs: START + beatWindowMs(undefined) });

  const freshBody = renderClaim({
    actor: "tree",
    clone: "clone",
    generation: 2,
    at: "2099-01-01T00:00:00.000Z",
  });
  const oldForge = Temporal.Instant.from(
    "2020-01-01T00:00:00.000Z",
  ).epochMilliseconds;
  expect(
    earlierLineOf([
      { body: freshBody, createdAt: "2020-01-01T00:00:00.000Z", vouched: true },
    ]),
  ).toEqual({ drivenUntilMs: oldForge + beatWindowMs(undefined) });
});

test("a drive that ended does not count, and a damaged record does", () => {
  expect(read(ledger("stopped"))).toEqual({});
  expect(read(ledger("running").replace(AT, "soon"))).toEqual({
    drivenUntilMs: START + beatWindowMs(undefined),
  });
  const damaged = ledger("running").replaceAll(AT, "soon");
  expect(read(damaged)).toEqual({ unreadable: true });
  expect(isDriven(read(damaged), START * 2)).toBe(true);
});

test("a follow-up counts by the word of somebody who can write there", () => {
  const body = `${FOLLOWUP_CLAIM.opens}\nIt is taken.`;
  const by = (...vouched: boolean[]) =>
    earlierLineOf(
      vouched.map((one) => ({ body, createdAt: AT, vouched: one })),
    );
  expect(by(true)).toEqual({ followedUp: true });
  expect(by(false)).toEqual({ followupUnproven: true });
  expect(by(false, true)).toEqual({ followedUp: true });
  expect(read(`> ${body}`)).toEqual({});
});
