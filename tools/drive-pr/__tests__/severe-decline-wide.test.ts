/**
 * At the `wide` autonomy level no provisional `rejected` or `wont-fix` closes
 * a severe finding: it is refused before the post, and the finding can be
 * parked for a person although its ruling says `escalated`, so that no re-arm
 * hands it back to be decided provisionally.
 */
import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { severeDeclinesSection } from "../../../packages/harness/src/skills/drive-pr/lib/severe-declines-section.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  ago,
  declineForge,
  type DeclineForge,
  HIGH,
  REPLY,
  ruling,
  SKILLS,
  TRIAGE,
  useDeclineForge,
} from "./severe-decline-fixture.ts";
import { parkedDecision } from "./severe-decline-park-fixture.ts";

useDeclineForge();

const T = "PRRT_a";
const MEDIUM = "🟡 **medium** (high confidence, quick) — a name is unclear.";
const WIDE =
  "review:\n  reviewer_app: example-review\nautonomy:\n  level: wide\n";
const PROVISIONAL = join(SKILLS, "drive-pr/provisional-reply.ts");

const REARM = join(SKILLS, "drive-pr/lib/driver/rearm-provisional.ts");

const provisional = (f: DeclineForge, outcome: string) =>
  f.run(PROVISIONAL, [T, "12", "--class", "escalated", "--what", "one line"], {
    stdin: `**${outcome}** — a policy call, see https://example.invalid/issues/1.`,
  });
const park = (f: DeclineForge, parkClass: string) =>
  f.state(
    ["park", "12", "--key", T, "--kind", "thread", "--class", parkClass],
    JSON.stringify(parkedDecision(parkClass)),
  );

/** What a re-arm hands the next round to decide provisionally. */
async function duties(f: DeclineForge, parked: unknown[]): Promise<unknown> {
  const r = await f.run("-e", [
    `import { provisionalDuties } from ${JSON.stringify(REARM)};
console.log(JSON.stringify(provisionalDuties(${JSON.stringify(parked)})));`,
  ]);
  expectSpawnExit(r, 0);
  return JSON.parse(r.stdout);
}

async function escalated(body: string): Promise<DeclineForge> {
  const f = declineForge({ [T]: [{ body }] }, WIDE);
  const escalate = { verdict: "escalate", class: "escalated" };
  expectSpawnExit(await f.rule(ruling(T, escalate)), 0);
  return f;
}

describe("a provisional decision on a severe finding", () => {
  for (const outcome of ["rejected", "wont-fix"])
    it(`refuses ${outcome} before the post, and lets a person decide`, async () => {
      const f = await escalated(HIGH);
      const refused = await provisional(f, outcome);
      expectSpawnExit(refused, 7);
      expect(refused.stderr).toContain("--class human-decision");
      expect(f.bodies(T)).toHaveLength(1);
      expect(f.resolved(T)).toBe(false);
      expectSpawnExit(await park(f, "human-decision"), 0);
      const { parked, decisions } = await f.read();
      expect(parked).toMatchObject([{ key: T, class: "human-decision" }]);
      expect(decisions ?? []).toEqual([]);
      // A re-arm leaves it with the person; an escalated one it hands back.
      expect(await duties(f, parked)).toBeNull();
      const [item] = parked;
      expect(await duties(f, [{ ...item, class: "escalated" }])).toHaveLength(
        1,
      );
    });

  it("leaves a person's own decline to the ordinary answer", async () => {
    const f = await escalated(HIGH);
    const own = "**rejected** — by design.";
    f.comment(T, { author: "lead", type: "User", at: ago(0.5), body: own });
    expectSpawnExit(await provisional(f, "rejected"), 7);
    expect(f.bodies(T)).toEqual([HIGH, own]);
    expect(f.resolved(T)).toBe(false);
    for (const script of [REPLY, TRIAGE])
      expectSpawnExit(await f.run(script, [T], { stdin: own }), 0);
    expect(f.resolved(T)).toBe(true);
    expect((await f.read()).severeDeclines).toMatchObject([
      { status: "declined", ruledBy: "person" },
    ]);
  });

  it("still takes a deferral, and declines a medium finding", async () => {
    for (const [body, outcome] of [
      [HIGH, "deferred"],
      [MEDIUM, "rejected"],
    ] as const) {
      const f = await escalated(body);
      expectSpawnExit(await provisional(f, outcome), 0);
      expect(f.resolved(T)).toBe(true);
    }
  });

  it("holds a park of a medium finding to the class of its ruling", async () => {
    const f = await escalated(MEDIUM);
    expectSpawnExit(await park(f, "human-decision"), 2);
  });
});

it("keeps a posted decline disclosed when a later try is refused", async () => {
  const f = declineForge({ [T]: [{ body: HIGH }] });
  const answer = { stdin: "**rejected** — the caller checks it first." };
  expectSpawnExit(await f.rule(ruling(T)), 0);
  expectSpawnExit(await f.run(TRIAGE, [T], answer), 0);
  const newer = { author: "lead", type: "User" as const, at: ago(0.5) };
  f.comment(T, { ...newer, body: "I am not sure, look again." });
  expectSpawnExit(await f.run(REPLY, [T], answer), 7);
  const { severeDeclines = [] } = await f.read();
  expect(severeDeclines).toMatchObject([{ key: T, status: "owed" }]);
  expect(severeDeclinesSection(severeDeclines)).toContain(
    "answered `rejected`, ruled by the review arbiter",
  );
  expectSpawnExit(await park(f, "human-decision"), 0);

  // A new ruling settles what was owed, and the posted decline still stands.
  for (const verdict of ["rejected", "fix-now"]) {
    const later = ruling(T, { verdict, contextAt: ago(0) });
    expectSpawnExit(await f.rule(later), 0);
    if (verdict === "fix-now")
      expectSpawnExit(await f.run(REPLY, [T], answer), 7);
    const after = (await f.read()).severeDeclines;
    expect(after).toMatchObject([{ status: "declined", outcome: "rejected" }]);
  }
});

it("reads a deleted account's comment as an unknown person's", async () => {
  const answer = { stdin: "**rejected** — the product's own word." };
  const gone = { author: null, type: "User" as const };
  const medium = declineForge({
    [T]: [{ body: MEDIUM }, { ...gone, body: "I agree.", at: ago(100) }],
  });
  expectSpawnExit(await medium.run(REPLY, [T], answer), 0);
  // It is newer context for a severe one, and never the decision itself.
  const high = declineForge({
    [T]: [
      { body: HIGH },
      { ...gone, body: "**rejected** — by design.", at: ago(0) },
    ],
  });
  expectSpawnExit(await high.rule(ruling(T)), 0);
  expectSpawnExit(await high.run(TRIAGE, [T], answer), 7);
  expect(high.resolved(T)).toBe(false);
});
