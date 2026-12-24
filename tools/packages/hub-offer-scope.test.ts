// Scope: the claim resolves an offered repository name against the Hub's
// configured repositories and the work it belongs to.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readSources } from "../../packages/hub/src/program/sources-config.ts";
import {
  configuredRepositoryId,
  offerRepositoryMatches,
} from "../../packages/hub/src/storage/offer-scope.ts";
import { claim, openOffers, REPO, WORK_ID } from "./hub-offers-fixture.ts";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";

test("the claim accepts a matching configured repository name and branch target", async () => {
  await using offers = await openOffers();
  await offers.join();
  await offers.dispatch();
  const served = await offers.feed.poll(null);
  expect(await claim(offers, served)).toMatchObject({
    ok: true,
    value: { workId: WORK_ID, attempt: 1 },
  });
  using db = new Database(offers.hub.config.databasePath);
  expect(db.query("SELECT COUNT(*) FROM attempt").values()).toEqual([[1]]);
});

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

test("the claim and offerRepositoryMatches refuse when work matches the offered name but a branch target differs", async () => {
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
  const tx = drizzle(db);
  const matchingBranch = {
    kind: "branch",
    id: JSON.stringify([FORGE, String(REPO_ID), "refs/heads/jig/issue-12-1"]),
  };
  const otherBranch = {
    kind: "branch",
    id: JSON.stringify([FORGE, "2002", "refs/heads/jig/issue-12-1"]),
  };
  expect(
    offerRepositoryMatches(tx, WORK_ID, String(REPO_ID), [matchingBranch]),
  ).toBe(true);
  expect(
    offerRepositoryMatches(tx, WORK_ID, String(REPO_ID), [otherBranch]),
  ).toBe(false);
  expect(
    db.run(
      `UPDATE offer SET payload=json_set(payload,'$.targets[0].id',?)
        WHERE p='work' AND offer_id=? AND json_extract(payload,'$.targets[0].kind')='branch'`,
      [otherBranch.id, offerId],
    ).changes,
  ).toBe(1);
  expect(await claim(offers, served)).toEqual({
    ok: false,
    code: "outside-scope",
  });
  expect(db.query("SELECT COUNT(*) FROM attempt").values()).toEqual([[0]]);
});

test("the claim refuses a tracker issue without a verified repository binding even with only a tracker-assignment target", async () => {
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
  // Simulate a trusted tracker read with no verifiedRepositoryId (repo=NULL)
  // and an offer carrying only a tracker-assignment target.
  db.run("UPDATE source_item SET repo=NULL WHERE source_kind='issue'");
  const assignment = {
    kind: "tracker-assignment",
    id: JSON.stringify([String(REPO_ID), "12"]),
  };
  db.run(
    `UPDATE offer SET payload=json_set(payload,'$.targets',json(?))
      WHERE p='work' AND offer_id=?`,
    [JSON.stringify([assignment]), offerId],
  );
  db.run(
    `UPDATE stream_delta SET delta=json_set(delta,'$.repo',?)
      WHERE p='work' AND json_extract(delta,'$.offerId')=?`,
    [otherRepo, offerId],
  );
  const tx = drizzle(db);
  expect(offerRepositoryMatches(tx, WORK_ID, "2002", [assignment])).toBe(false);
  expect(await claim(offers, served)).toEqual({
    ok: false,
    code: "outside-scope",
  });
  expect(db.query("SELECT COUNT(*) FROM attempt").values()).toEqual([[0]]);
});

test("replaying a committed claim preserves replay and expired cleanup after its repository is renamed or removed", async () => {
  const repositories = [{ repositoryId: String(REPO_ID), repoId: REPO }];
  await using offers = await openOffers({ repositories });
  await offers.join();
  await offers.dispatch();
  const served = await offers.feed.poll(null);
  const firstClaim = await claim(offers, served, "lease-replay", 10_000);
  expect(firstClaim).toMatchObject({
    ok: true,
    value: { workId: WORK_ID, attempt: 1, leaseId: "lease-replay" },
  });
  repositories.splice(0, 1, {
    repositoryId: String(REPO_ID),
    repoId: "example-owner/renamed",
  });
  await offers.hub.restart();
  expect(await claim(offers, served, "lease-replay", 10_000)).toMatchObject({
    ok: true,
    changed: false,
    value: { workId: WORK_ID, attempt: 1, leaseId: "lease-replay" },
  });
  offers.scratch.advance(20_000);
  const replayed = await claim(offers, served, "lease-replay", 10_000);
  expect(replayed).toMatchObject({
    ok: false,
    code: "lease-expired",
    status: 409,
  });
  using db = new Database(offers.hub.config.databasePath);
  expect(
    db.query("SELECT terminal FROM attempt WHERE work_id=?").values(WORK_ID),
  ).toEqual([["released:refused-before-launch"]]);
  expect(db.query("SELECT COUNT(*) FROM exclusive_target").values()).toEqual([
    [0],
  ]);
});

test("ambiguous case-insensitive repository names are refused by configuration and by claim resolution", async () => {
  expect(
    configuredRepositoryId(
      [
        { repositoryId: String(REPO_ID), repoId: "Example-Owner/Sample" },
        { repositoryId: "2002", repoId: "example-owner/sample" },
      ],
      "example-owner/sample",
    ),
  ).toBeUndefined();

  await using offers = await openOffers({
    repositories: [
      { repositoryId: String(REPO_ID), repoId: "Example-Owner/Sample" },
      { repositoryId: "2002", repoId: "example-owner/sample" },
    ],
  });
  await offers.join();
  await offers.dispatch();
  const served = await offers.feed.poll(null);
  expect(await claim(offers, served)).toEqual({
    ok: false,
    code: "outside-scope",
  });
});

test("readSources refuses GitHub repositories whose names differ only in letter case", () => {
  expect(() =>
    readSources({
      github: {
        tokenFile: "/tmp/token",
        webhookSecretFiles: ["/tmp/webhook"],
        callsPerHour: 100,
        repositories: [
          {
            owner: "Example-Owner",
            ownerId: "1",
            name: "Sample",
            repositoryId: "101",
          },
          {
            owner: "example-owner",
            ownerId: "1",
            name: "sample",
            repositoryId: "202",
          },
        ],
      },
    }),
  ).toThrow("Two GitHub repositories share a name");
});
