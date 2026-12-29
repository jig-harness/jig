// Scope: one of two hosts, or the Hub itself, away for ten minutes with a result
// that the Hub knows or that ended meanwhile, through the installed programs. The
// issue stays with its own host, which makes its one push and one draft.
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
import { type Host, withTwoHosts } from "./two-hosts-fixture.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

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
        planChange(suite, two.world, "Known to the Hub.\n");
        const [away, other] = await taken(two, 12);
        const proposal = await away.waiting(12, "approval");
        away.connect(false);
        await away.event("hub-disconnected");
        away.approve(proposal);
        outlastsLease(12);
        // The other host goes on with other work meanwhile, and not with this.
        planChange(suite, two.world, "Other work.\n");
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
        planChange(suite, two.world, "Pushed unheard.\n");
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
          planChange(suite, two.world, "Kept through both.\n", true);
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
