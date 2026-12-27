// Scope: the form of the claim key in every offer and lease that a whole Hub
// stores for a tracker issue: a pickup and a follow-up.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import {
  claim,
  type Offers,
  openOffers,
  WORK_ID,
} from "./hub-offers-fixture.ts";
import { list } from "./hub-read-fixture.ts";
import {
  merged,
  openTakeover,
  PULL_WORK,
  show,
} from "./hub-takeover-fixture.ts";

const EARLIER = JSON.stringify([String(REPO_ID), "12"]);
const NAMED = JSON.stringify([FORGE, String(REPO_ID), "12"]);

/** The stored keys of tracker assignments: in the offers, then in the leases. */
function stored({ hub }: Pick<Offers, "hub">) {
  using db = new Database(hub.config.databasePath, { readonly: true });
  const ids = (query: string) => db.query(query).values().flat();
  return {
    offers: ids(
      `SELECT json_extract(t.value,'$.id') FROM offer, json_each(offer.payload,'$.targets') AS t
        WHERE json_extract(t.value,'$.kind')='tracker-assignment' ORDER BY offer.evaluation`,
    ),
    leases: ids(
      "SELECT resource_id FROM exclusive_target WHERE resource_kind='tracker-assignment'",
    ),
  };
}

const forms = [
  [false, EARLIER],
  [true, NAMED],
] as const;

test.each(forms)(
  "a pickup with sourceInstanceClaimKeys %p stores %s",
  async (sourceInstanceClaimKeys, key) => {
    await using offers = await openOffers({ sourceInstanceClaimKeys });
    await offers.join();
    await offers.dispatch();
    const served = await offers.feed.poll(null);
    expect(await claim(offers, served)).toMatchObject({
      ok: true,
      value: { workId: WORK_ID, attempt: 1 },
    });
    expect(stored(offers)).toEqual({ offers: [key], leases: [key] });
  },
);

test.each(forms)(
  "a follow-up with sourceInstanceClaimKeys %p stores %s",
  async (sourceInstanceClaimKeys, key) => {
    await using on = await openTakeover({ sourceInstanceClaimKeys });
    const closes = {
      closingIssuesReferences: list([
        { number: 12, repository: { databaseId: REPO_ID } },
      ]),
    };
    await on.seedIssue();
    show(on.reads, { more: closes });
    expect(await on.takeOver()).toMatchObject({ recorded: true });
    await on.read({ more: { ...closes, ...merged } });
    expect(await on.offer("offerFollowup")).toMatchObject({ ok: true });
    expect(await on.claim()).toMatchObject({ workId: PULL_WORK, attempt: 1 });
    expect(stored(on)).toEqual({ offers: [key], leases: [key] });
  },
);
