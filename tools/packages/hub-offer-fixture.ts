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

type Host = ReturnType<typeof openHost>;

/** Offers of one observed work item, each at the evaluation it names. */
export async function workOffers({ hub }: TestHub, { clock }: Scratch) {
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
    edit: { offerId?: string; evaluation?: number } = {},
  ) => {
    const { hostId, incarnation, grantRevision } = host.state.current();
    const recorded = await hub.recordWorkOffer({
      hostId,
      boot: incarnation,
      grantRevision,
      workId: "work",
      offerId: OFFER,
      target: "item:12",
      evidenceRevision: 1,
      evaluation: 1,
      remaining: 3,
      expiresAtMs: clock.now() + MINUTE,
      targets: [branch, assignment],
      inputs: [position],
      ...edit,
    });
    assert(recorded.ok, JSON.stringify(recorded));
  };
}
