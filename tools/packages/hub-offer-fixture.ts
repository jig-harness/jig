// Scope: an offer of work in a Hub's real storage, for the tests of claims and
// of the host that makes them.
import { strict as assert } from "node:assert";
import {
  repoPartition,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import {
  assignment,
  branch,
  observation,
  trusted,
} from "../design/hub-storage-fixture.ts";
import type { openHost, Scratch, TestHub } from "./hub-enrollment-fixture.ts";

export const MINUTE = 60_000;
export const hex = (digit: string) => digit.repeat(32);
export const OFFER = hex("a");
/** The work of an issue. The one that most tests offer is simply "work". */
export const workIdOf = (item: number) =>
  item === 12 ? "work" : `work-${item}`;

type Host = ReturnType<typeof openHost>;

/** Offers of one observed work item, each at the evaluation it names. */
export async function workOffers(running: TestHub, { clock }: Scratch) {
  const { hub } = running;
  const partition = trackerPartition(observation.sourceInstanceId);
  await hub.addPartition(partition);
  await hub.addPartition(repoPartition("forge", "repository"));
  await hub.recordSourceObservation({
    ...trusted,
    kind: "tracker",
    observation,
  });
  const position = hub.nextSourceInvalidation(partition);
  assert(position);
  assert((await hub.applySourceInvalidation(position)).ok);
  assert((await hub.confirmSourceInvalidation(position, 110)).ok);

  return async (
    host: Host,
    {
      item = 12,
      ...edit
    }: {
      item?: number;
      offerId?: string;
      evaluation?: number;
      remaining?: number;
    } = {},
  ) => {
    const { hostId, incarnation, grantRevision } = host.state.current();
    const targets =
      item === 12
        ? [branch, assignment]
        : [
            { ...branch, ref: `refs/heads/jig/${item}` },
            { ...assignment, itemId: `item-${item}` },
          ];
    // The Hub may have started again since.
    const recorded = await running.hub.recordWorkOffer({
      hostId,
      boot: incarnation,
      grantRevision,
      workId: workIdOf(item),
      offerId: OFFER,
      target: `item:${item}`,
      evidenceRevision: 1,
      evaluation: 1,
      remaining: 3,
      expiresAtMs: clock.now() + MINUTE,
      targets,
      inputs: [position],
      ...edit,
    });
    assert(recorded.ok, JSON.stringify(recorded));
  };
}
