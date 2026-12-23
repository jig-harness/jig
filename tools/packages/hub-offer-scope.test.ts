// Scope: the claim resolves an offered repository name against the Hub's
// configured repositories and the work it belongs to.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { claim, openOffers, REPO } from "./hub-offers-fixture.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";

test("the claim refuses an allowed repository name that is another repository than the work and branch", async () => {
  const otherRepo = "sample/other";
  await using offers = await openOffers({
    repositories: [
      { repositoryId: String(REPO_ID), repoId: REPO },
      { repositoryId: "2002", repoId: otherRepo },
    ],
    scope: { repositories: [REPO, otherRepo], queues: ["default"] },
  });
  await offers.join();
  const { offerId } = await offers.dispatch();
  const served = await offers.feed.poll(null);
  using db = new Database(offers.hub.config.databasePath);
  db.run(
    `UPDATE stream_delta SET delta=json_set(delta,'$.repo',?)
      WHERE p='work' AND json_extract(delta,'$.offerId')=?`,
    [otherRepo, offerId],
  );
  expect(await claim(offers, served)).toEqual({
    ok: false,
    code: "outside-scope",
  });
  expect(db.query("SELECT COUNT(*) FROM attempt").values()).toEqual([[0]]);
});

test("the claim refuses an allowed repository name that the Hub has not configured", async () => {
  const otherRepo = "sample/other";
  await using offers = await openOffers({
    scope: { repositories: [REPO, otherRepo], queues: ["default"] },
  });
  await offers.join();
  const { offerId } = await offers.dispatch();
  const served = await offers.feed.poll(null);
  using db = new Database(offers.hub.config.databasePath);
  db.run(
    `UPDATE stream_delta SET delta=json_set(delta,'$.repo',?)
      WHERE p='work' AND json_extract(delta,'$.offerId')=?`,
    [otherRepo, offerId],
  );
  expect(await claim(offers, served)).toEqual({
    ok: false,
    code: "outside-scope",
  });
});
