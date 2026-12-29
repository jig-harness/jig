// Scope: a claim through a whole Hub, which knows from the repository's own base
// whether the parent is an epic and which areas are listed.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { signedBy } from "./hub-enrollment-fixture.ts";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import { ISSUE, openOffers, PARTITION } from "./hub-offers-fixture.ts";
import { baseAnswer, issueAnswer, list } from "./hub-read-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";

test("a claim keeps an epic and an area by what the repository's own base names", async () => {
  await using offers = await openOffers();
  const { hub, host, feed, scratch, reads, source } = offers;
  reads.answer("JigBase", () =>
    baseAnswer(undefined, {
      isTruncated: false,
      text: "{issue_tracker: {labels: {epic: initiative}}, do_item: {agents: {codearea_areas: {'area:tools': tools}}}}",
    }),
  );
  reads.answer("JigIssue", ({ variables }) =>
    issueAnswer(
      variables.number === 99
        ? { number: 99, labels: list([{ name: "initiative" }]) }
        : {
            parent: { number: 99, repository: { databaseId: REPO_ID } },
            labels: list([
              { name: "ready" },
              { name: "area:tools" },
              { name: "area:Zora Quillfeather" },
            ]),
          },
    ),
  );
  await offers.join();
  const parent = JSON.stringify([String(REPO_ID), "99"]);
  await source.refresher.refresh(
    { partition: PARTITION, target: parent },
    AbortSignal.timeout(5_000),
  );
  await offers.dispatch(ISSUE);
  const [event] = (await feed.poll(null)).events;
  if (event?.kind !== "work.offered") throw new HubFixtureError("no offer");
  const { payload } = event;
  const send = signedBy(
    host.state.current(),
    hub.pin,
    scratch.clock,
    "/v1/work/claim",
    {
      kind: "work.claim",
      v: 1,
      id: "epic-claim",
      payload: {
        offerId: payload.offerId,
        workId: payload.workId,
        expectedEvidenceRevision: payload.evidenceRevision,
        evaluationGeneration: payload.evaluationGeneration,
        grantRevision: payload.grantRevision,
        idempotencyKey: "claim-epic-claim",
      },
    },
  );
  expect(await send()).toMatchObject({ kind: "work.granted" });
  using db = new Database(hub.config.databasePath, { readonly: true });
  const row = db
    .query<{ body: string }, []>(
      "SELECT body FROM event_record WHERE family='claim-facts'",
    )
    .get();
  expect(JSON.parse(row?.body ?? "{}")).toMatchObject({
    parent: { id: `issue:${FORGE}:${REPO_ID}:99`, epic: true },
    areas: ["tools", { listed: false }],
  });
  expect(row?.body).not.toContain("Quillfeather");
});
