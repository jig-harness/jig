// Scope: a Hub with two enrolled hosts, and issues marked for pickup.
import { randomBytes } from "node:crypto";
import { strict as assert } from "node:assert";
import { expect } from "bun:test";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import type { IssueSource } from "../../packages/hub/src/program/issue-offers.ts";
import type { HostScope } from "../../packages/protocol/src/contract/entry.ts";
import { openHost, request } from "./hub-enrollment-fixture.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import {
  feedOf,
  openOffers,
  PARTITION,
  REPO,
  SCOPE,
} from "./hub-offers-fixture.ts";
import { issueAnswer, list } from "./hub-read-fixture.ts";

export async function twoHosts(
  secondScope: HostScope = SCOPE,
  firstSlots = 1,
  secondSlots = 1,
) {
  const offers = await openOffers();
  const { hub, scratch, reads } = offers;
  reads.answer("JigIssue", ({ variables }) =>
    issueAnswer({
      number: Number(variables.number),
      url: `https://forge.example/${REPO}/issues/${variables.number}`,
    }),
  );
  const second = openHost(scratch, hub, "second");
  await offers.host.join({ ...request, scope: SCOPE, totalSlots: firstSlots });
  await second.join({
    ...request,
    scope: secondScope,
    totalSlots: secondSlots,
  });
  const hosts = [
    { host: offers.host, feed: offers.feed },
    { host: second, feed: feedOf(second, hub, scratch) },
  ];
  const idOf = ({ host }: (typeof hosts)[number]) =>
    host.state.current().hostId;
  /** The two hosts in the order: the one an offer went to, the other. */
  const byOffer = (hostId: string) => {
    const [first, other] = hosts;
    assert(first && other, "two hosts");
    return idOf(first) === hostId ? [first, other] : [other, first];
  };
  return { offers, hosts, idOf, byOffer };
}

/** The pickup of issues with the label, and these others, of which the Hub has
 * read these. */
export async function pickupsOf(
  {
    reads,
    hub,
    scratch,
    source,
    inTurn,
  }: Awaited<ReturnType<typeof openOffers>>,
  numbers: readonly number[],
  others: readonly string[] = [],
) {
  const label = "pickup";
  reads.answer("JigIssue", ({ variables }) =>
    issueAnswer({
      number: Number(variables.number),
      url: `https://forge.example/${REPO}/issues/${variables.number}`,
      labels: list([label, ...others].map((name) => ({ name }))),
    }),
  );
  for (const number of numbers)
    expect(
      await reads.refresher.refresh({
        partition: PARTITION,
        target: issueTarget(String(REPO_ID), String(number)),
      }),
    ).toEqual({ kind: "refreshed" });
  const { evaluate } = createPickups({
    storage: hub.hub,
    clock: { wallMs: scratch.clock.now, sleep: async () => "elapsed" as const },
    random: randomBytes,
    source,
    label,
    inTurn,
  });
  return () => evaluate(new AbortController().signal);
}

/** Three ways in which the Hub can't make an offer now: the repository is out of
 * its scope, nobody can say whether it is, and its base can't be read. */
export function unreadable(source: IssueSource): readonly IssueSource[] {
  const { scope, reader } = source;
  return [
    {
      ...source,
      scope: { ...scope, check: async () => ({ kind: "outside" }) },
    },
    {
      ...source,
      scope: {
        ...scope,
        check: async () => ({ kind: "unavailable", cause: "test" }),
      },
    },
    {
      ...source,
      reader: {
        ...reader,
        base: async () => ({
          ok: false,
          failure: { code: "unreachable", holdUntilAtMs: null },
        }),
      },
    },
  ];
}
