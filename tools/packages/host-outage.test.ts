// Scope: one of two hosts, or the Hub itself, away for ten minutes while an
// issue is worked on, through the installed programs. Whichever of them comes
// back first, the issue gets one push and one draft pull request, from the host
// that the Hub says holds it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eventually, hasUserManager } from "./dispatcher-host-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import {
  agentEvent,
  planAgent,
  signalIsolatedAgent,
  USAGE_LINE,
} from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import {
  type Host,
  PICKUP_LABEL,
  type TwoHosts,
  withTwoHosts,
} from "./two-hosts-fixture.ts";

const SLOW = 240_000;
const TEN_MINUTES = 600_000;
const LAPSED = "released:lease-lapsed";

const postgres = process.env.JIG_HUB_POSTGRES_TEST_URL ?? "";
const isSkipped =
  !postgres || !hasUserManager || skipsIsolation("an outage of one host");

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

/** What the next agent leaves, at once or when it is told to. */
function plan({ world }: TwoHosts, text: string, stays = false) {
  planAgent(suite, {
    files: {
      "a.patch": world.forge.patchOf(text),
      "pr.json": JSON.stringify({
        title: text.trim(),
        body: "Why.",
        draft: true,
      }),
      "jig-result.json": JSON.stringify({
        schema: "jig-worker-result/v1",
        summary: "Said more.",
        artifacts: [
          { artifactId: "patch", kind: "patch", relativePath: "a.patch" },
          { artifactId: "pr", kind: "pr-draft", relativePath: "pr.json" },
        ],
        proposedBranch: "main",
      }),
    },
    stdout: USAGE_LINE,
    ...(stays ? { stays: "until signalled" } : {}),
  });
}

/** Mark an issue. Returns the host that took it, and the other one. */
async function taken(two: TwoHosts, issue: number): Promise<[Host, Host]> {
  const { world, hosts } = two;
  const [first, second] = hosts;
  world.openIssue(issue);
  await world.label(issue, PICKUP_LABEL);
  const claims = (host: Host) =>
    host
      .events()
      .some(
        ({ event, workId }) =>
          event === "claimed" && String(workId).endsWith(`:${issue}`),
      );
  return await eventually<[Host, Host]>(`a claim of ${issue}`, () => {
    if (claims(first)) return [first, second];
    return claims(second) && [second, first];
  });
}

/** The agent of an issue ends while its host cannot reach the Hub. */
async function endsUnheard(two: TwoHosts, issue: number, text: string) {
  plan(two, text, true);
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
        plan(two, "Said by the second.\n");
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
        plan(two, "In time.\n");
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

test.skipIf(isSkipped)(
  "a result that the Hub knows stays with its host while that host is away",
  async () => {
    await withTwoHosts(suite, postgres, async (two) => {
      const { world, advance, inMinutes, serve } = two;
      const { forge } = world;
      const outlastsLease = (issue: number) => {
        advance(TEN_MINUTES);
        expect(world.leaseExpiry(issue)).toBeLessThan(two.now());
      };
      await serve(async () => {
        await two.start();

        // It is approved while its host is away.
        plan(two, "Known to the Hub.\n");
        const [away, other] = await taken(two, 12);
        const proposal = await away.waiting(12, "approval");
        away.connect(false);
        await away.event("hub-disconnected");
        away.approve(proposal);
        outlastsLease(12);
        // The other host goes on with other work meanwhile, and not with this.
        plan(two, "Other work.\n");
        const [worker] = await taken(two, 13);
        expect(worker).toBe(other);
        other.approve(await other.waiting(13, "approval"));
        await other.event("released", 13);
        expect(await world.dispatch(12, 1)).toStartWith("already-claimed:");
        expect(forge.branches()).toEqual(["jig/issue-13-1"]);
        away.connect(true);
        await inMinutes(away.event("released", 12));
        expect(world.attempts(12)).toEqual(["completed"]);

        // The network goes when the push has arrived and nobody told the Hub.
        plan(two, "Pushed unheard.\n");
        const [pusher] = await taken(two, 14);
        const pushed = await pusher.waiting(14, "approval");
        let cut = false;
        forge.afterPush = () => {
          pusher.connect(false);
          cut = true;
        };
        pusher.approve(pushed);
        await Promise.all([
          eventually("the disconnect after the push", () => cut, 60_000),
          pusher.waiting(14, "hub"),
        ]);
        forge.afterPush = () => undefined;
        outlastsLease(14);
        expect(await world.dispatch(14, 1)).toStartWith("already-claimed:");
        pusher.connect(true);
        await inMinutes(pusher.event("released", 14), { reconciling: 14 });
        expect(world.attempts(14)).toEqual(["completed"]);
        expect(forge.pushes).toBe(3);
        expect(forge.pulls.map(({ head }) => head)).toEqual([
          "jig/issue-13-1",
          "jig/issue-12-1",
          "jig/issue-14-1",
        ]);
      });
    });
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "a result that ended while the Hub was killed is published by its own host, also when that one is back last",
  async () => {
    await withTwoHosts(suite, postgres, async (two) => {
      const { world, advance, inMinutes, serve } = two;
      const { forge } = world;
      let hosts: [Host, Host] | undefined;
      await serve(
        async () => {
          await two.start();
          plan(two, "Kept through both.\n", true);
          hosts = await taken(two, 12);
          await agentEvent(suite, "staying");
        },
        { crash: true },
      );
      if (!hosts) throw new Error("no host took the issue");
      const [away, other] = hosts;
      signalIsolatedAgent(suite);
      await away.waiting(12, "hub");
      away.connect(false);
      advance(TEN_MINUTES);
      expect(world.leaseExpiry(12)).toBeLessThan(two.now());
      await serve(async () => {
        await inMinutes(other.event("hub-reconnected"));
        expect(await world.dispatch(12, 1)).toStartWith("already-claimed:");
        away.connect(true);
        away.approve(await inMinutes(away.waiting(12, "approval")));
        await inMinutes(away.event("released", 12));
        expect(world.attempts(12)).toEqual(["completed"]);
        expect(forge.pushes).toBe(1);
        expect(forge.pulls).toMatchObject([
          { draft: true, head: "jig/issue-12-1" },
        ]);
        expect(other.events().map(({ event }) => event)).not.toContain(
          "claimed",
        );
        expect(away.unpublished()).toEqual([]);
      });
    });
  },
  SLOW,
);
