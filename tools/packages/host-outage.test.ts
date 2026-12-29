// Scope: one of two hosts away for ten minutes while an issue is worked on,
// through the installed programs. Its lease ends, the other host takes the issue
// over, and whichever of them publishes first, there is one push and one draft.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eventually } from "./dispatcher-host-fixture.ts";
import { planChange } from "./first-run-fixture.ts";
import { agentEvent, signalIsolatedAgent } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import {
  isSkipped,
  postgres,
  SLOW,
  taken,
  TEN_MINUTES,
} from "./host-outage-fixture.ts";
import { type Host, type TwoHosts, withTwoHosts } from "./two-hosts-fixture.ts";

const LAPSED = "released:lease-lapsed";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

/** The agent of an issue ends while its host cannot reach the Hub. */
async function endsUnheard(two: TwoHosts, issue: number, text: string) {
  planChange(suite, two.world, text, true);
  const [away, other] = await taken(two, issue);
  await agentEvent(suite, "staying");
  away.connect(false);
  signalIsolatedAgent(suite);
  const kept = await away.waiting(issue, "hub");
  expect(two.world.attempts(issue)).toEqual([null]);
  return { away, other, kept };
}

/** The Hub gives the issue up for the host that is away. */
const lapses = ({ world }: TwoHosts, issue: number) =>
  eventually("the lapse", () => world.attempts(issue)[0] === LAPSED);

test.skipIf(isSkipped)(
  "an issue whose host is away past its lease gets one draft, from the host that took it over",
  async () => {
    await withTwoHosts(suite, postgres, async (two) => {
      const { world, advance, inMinutes, serve } = two;
      const { forge } = world;
      /** Its result is refused, whatever its owner approved, and is kept. */
      const comesBack = async (away: Host, issue: number, text: string) => {
        away.connect(true);
        await inMinutes(away.event("stopping", issue));
        await eventually("the end of the old attempt", () =>
          away.proposals().every(({ workId }) => !workId.endsWith(`:${issue}`)),
        );
        expect(away.unpublished()).toContain(forge.patchOf(text));
      };
      await serve(async () => {
        await two.start();

        // The first host is back before the second one has published.
        const early = await endsUnheard(two, 12, "Said by the first.\n");
        early.away.approve(early.kept);
        planChange(suite, two.world, "Said by the second.\n");
        advance(TEN_MINUTES);
        await lapses(two, 12);
        const proposal = await inMinutes(early.other.waiting(12, "approval"));
        await comesBack(early.away, 12, "Said by the first.\n");
        expect(forge.pushes).toBe(0);
        early.other.approve(proposal);
        await early.other.event("released", 12);
        expect(world.attempts(12)).toEqual([LAPSED, "completed"]);
        expect(forge.branches()).toEqual(["jig/issue-12-2"]);
        expect(forge.show("jig/issue-12-2:README.md")).toBe(
          "Said by the second.",
        );

        // It is back after the second one has published.
        const late = await endsUnheard(two, 13, "Too late.\n");
        late.away.approve(late.kept);
        planChange(suite, two.world, "In time.\n");
        advance(TEN_MINUTES);
        await lapses(two, 13);
        late.other.approve(await inMinutes(late.other.waiting(13, "approval")));
        await late.other.event("released", 13);
        await comesBack(late.away, 13, "Too late.\n");
        expect(world.attempts(13)).toEqual([LAPSED, "completed"]);
        expect(forge.pushes).toBe(2);
        expect(forge.pulls).toMatchObject([
          { draft: true, head: "jig/issue-12-2" },
          { draft: true, head: "jig/issue-13-2" },
        ]);
      });
    });
  },
  SLOW,
);
