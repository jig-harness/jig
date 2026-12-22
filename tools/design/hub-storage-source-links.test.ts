import { expect, test } from "bun:test";
import {
  type LinkAssertion,
  openHubStorage,
} from "../../packages/hub/src/storage/index.ts";
import { accepted, fixture } from "./hub-storage-fixture.ts";
import {
  issue,
  issueHint,
  issueRead,
  item,
  pull,
  pullRead,
  readNow,
} from "./hub-storage-read-fixture.ts";

const closes = (producer: string, items: readonly string[]): LinkAssertion => ({
  producer,
  scope: "repository",
  factFamily: "closing-references",
  relation: "closes",
  peers: items.map((id) => ({ partition: issue.partition, item: id })),
});

test("a retraction removes only its producer's edge", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const links = () =>
    store.sourceLinks(pull.partition, pull.target).map((link) => ({
      ...link,
      producers: link.producers.map(({ producer }) => producer),
    }));
  const link = (id: string, producers: string[]) =>
    ({
      relation: "closes",
      direction: "outgoing",
      peer: { partition: issue.partition, item: id },
      producers,
    }) as const;
  const second = '["team","second"]';
  readNow(store, pull, [pullRead()], {
    links: [
      closes("forge", [issue.target, second]),
      closes("body", [issue.target]),
    ],
  });
  expect(links()).toEqual([
    link(issue.target, ["body", "forge"]),
    link(second, ["forge"]),
  ]);
  readNow(store, pull, [pullRead()]);
  expect(links()).toHaveLength(2);
  readNow(store, pull, [pullRead()], { links: [closes("forge", [second])] });
  expect(links()).toEqual([
    link(issue.target, ["body"]),
    link(second, ["forge"]),
  ]);
  readNow(store, pull, [pullRead()], { links: [closes("forge", [])] });
  expect(links()).toEqual([link(issue.target, ["body"])]);
  expect(store.sourceLinks(issue.partition, issue.target)).toMatchObject([
    {
      relation: "closes",
      direction: "incoming",
      peer: { partition: pull.partition, item: pull.target },
      producers: [{ producer: "body", scope: "repository" }],
    },
  ]);
  const history = f.db
    .query<{ body: string }, []>(
      "SELECT body FROM event_record WHERE family='link' ORDER BY entity,revision",
    )
    .all()
    .map(({ body }) => JSON.parse(body))
    .filter(({ producer }) => producer === "forge")
    .map(({ asserted, retracted }) => [asserted.length, retracted.length]);
  expect(history).toEqual([
    [2, 0],
    [1, 1],
    [0, 1],
  ]);
});

test("a read with gaps adds links and retracts none", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const [first, second, third] = ["first", "second", "third"].map(
    (id) => `["team","${id}"]`,
  ) as [string, string, string];
  const links = () =>
    store
      .sourceLinks(pull.partition, pull.target)
      .map(({ peer, producers }) => [peer.item, producers[0]?.sourceRevision]);
  const read = (
    coverage: "complete" | "partial" | "unknown",
    ...sets: (readonly string[])[]
  ) =>
    readNow(store, pull, [pullRead()], {
      coverage,
      links: sets.map((items) => closes("forge", items)),
    });
  read("complete", [first, second]);
  // The whole set is left out, whatever the read covers.
  read("partial");
  read("complete");
  expect(links()).toEqual([
    [first, 900],
    [second, 900],
  ]);
  // Some are named. The others may have been cut, and keep their revision.
  read("partial", [second, third]);
  read("unknown", []);
  expect(links()).toEqual([
    [first, 900],
    [second, 903],
    [third, 903],
  ]);
  read("complete", [third]);
  expect(links()).toEqual([[third, 905]]);
  const history = f.db
    .query<{ body: string }, []>(
      "SELECT body FROM event_record WHERE family='link' ORDER BY revision",
    )
    .all()
    .map(({ body }) => JSON.parse(body))
    .map(({ sourceRevision, asserted, retracted }) => [
      sourceRevision,
      asserted.length,
      retracted.length,
    ]);
  // Only a read that changed the set is in its history.
  expect(history).toEqual([
    [900, 2, 0],
    [903, 3, 0],
    [905, 1, 2],
  ]);
});

test("blockers follow the trust of their observation and links collapse", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const blocker = (issueId: string) => ({
    trackerInstanceId: "tracker",
    namespace: "team",
    issueId,
    issueKey: issueId,
  });
  const links = () =>
    store
      .sourceLinks(issue.partition, issue.target)
      .map(({ relation, direction, peer }) => [relation, direction, peer.item]);
  expect(
    store.recordSourceObservation(
      issueHint({ blockedBy: [blocker("claimed")] }, 1),
    ),
  ).toEqual(accepted);
  expect(links()).toEqual([["blocked-by", "outgoing", '["team","claimed"]']]);
  readNow(store, issue, [issueRead({ blockedBy: [blocker("confirmed")] })]);
  const confirmed = ["blocked-by", "outgoing", '["team","confirmed"]'];
  expect(links()).toEqual([confirmed]);
  expect(
    store.recordSourceObservation(issueHint({ blockedBy: [] }, 2)),
  ).toEqual(accepted);
  expect(links()).toEqual([confirmed]);
  const attachment = (
    from: typeof pull,
    to: typeof pull,
    producer: string,
  ): LinkAssertion => ({
    producer,
    scope: from.partition,
    factFamily: "attachments",
    relation: "links",
    peers: [{ partition: to.partition, item: to.target }],
  });
  readNow(store, issue, [issueRead()], {
    links: [attachment(issue, pull, "tracker-attachment")],
  });
  readNow(store, pull, [pullRead()], {
    links: [attachment(pull, issue, "pull-body")],
  });
  expect(links()).toEqual([confirmed, ["links", "both", pull.target]]);
  expect(
    store
      .sourceLinks(issue.partition, issue.target)
      .at(-1)
      ?.producers.map(({ producer }) => producer),
  ).toEqual(["pull-body", "tracker-attachment"]);
  readNow(store, issue, [issueRead({ blockedBy: [] })]);
  expect(links()).toEqual([["links", "both", pull.target]]);
  expect(item(store, issue).presence.blockedBy).toBe("empty");
});
