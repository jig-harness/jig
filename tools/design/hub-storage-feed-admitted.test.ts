// Scope: which decisions of the feed changed work in a reader's repositories.
import { expect, test } from "bun:test";
import { connect } from "../../packages/hub/src/storage/connection.ts";
import {
  FEED_DECISIONS,
  type FeedChange,
  feedChangeOf,
} from "../../packages/hub/src/storage/feed-changes.ts";
import { feedOperations } from "../../packages/hub/src/storage/feed.ts";
import { openHubStorage } from "../../packages/hub/src/storage/index.ts";
import { fixture } from "./hub-storage-fixture.ts";
import {
  issue,
  issueRead,
  pull,
  pullRead,
  readNow,
} from "./hub-storage-read-fixture.ts";

const ISSUE = "issue:tracker:team:item";
const PULL = "pull:forge:repository:7";
const nothing: FeedChange = {
  items: [],
  work: [],
  targets: [],
  left: {},
  unlinked: {},
};

/** The issue is in `other` now, and the pull request in `repository`. */
function openFeed(f: ReturnType<typeof fixture>) {
  using store = openHubStorage(f.config);
  readNow(store, issue, [issueRead({}, "other")]);
  readNow(store, pull, [pullRead()]);
  f.db.run("DELETE FROM recovery_position");
  f.db.run(
    "INSERT INTO recovery_position (singleton,serial,op_id,fence,epoch) VALUES (1,0,NULL,1,1)",
  );
  const { db, sqlite } = connect(f.config);
  const feed = feedOperations(db, () => {
    throw new TypeError("the feed is only read here");
  });
  let serial = 0;
  return {
    db,
    since: feed.feedAdmittedSince,
    decide(change: Partial<FeedChange>) {
      serial += 1;
      f.db
        .query(
          `INSERT INTO stream_delta (p,audience,stream_seq,part,revision,binding,delta)
            VALUES ('work','viewer',?,0,?,'',?)`,
        )
        .run(serial, serial, JSON.stringify({ ...nothing, ...change }));
      this.reach(serial);
    },
    reach(at: number) {
      f.db
        .query("UPDATE recovery_position SET serial=?,op_id='decision'")
        .run(at);
    },
    [Symbol.dispose]: () => sqlite.close(),
  };
}

test("each decision counts for the repositories its work was in then", () => {
  using f = fixture();
  using feed = openFeed(f);
  expect(feed.since(0, ["repository"])).toEqual({ serial: 0, admitted: [] });
  feed.decide({ items: [PULL] });
  feed.decide({ items: [ISSUE] });
  feed.decide({ items: [ISSUE], left: { [ISSUE]: "repository" } });
  feed.decide({ items: [ISSUE] });
  feed.decide({ waiting: [PULL] });
  feed.decide({ rounds: [PULL] });
  feed.decide({ work: [ISSUE] });
  feed.decide({});
  feed.decide({ items: ["issue:tracker:team:gone"] });
  expect(feed.since(0, ["repository"])).toEqual({
    serial: 9,
    admitted: [1, 2, 3, 5, 6],
  });
  expect(feed.since(0, ["other"])?.admitted).toEqual([3, 4, 7]);
  expect(feed.since(3, ["repository"])?.admitted).toEqual([5, 6]);
  expect(feed.since(0, [])?.admitted).toEqual([]);
});

test("a hold counts for the work it names and the orders that wait for it", () => {
  using f = fixture();
  using feed = openFeed(f);
  f.db.run(
    "INSERT INTO work_order VALUES ('work',?,'shared-target',1,1,NULL,1,'{}')",
    [PULL],
  );
  const hold = {
    table: "control_request",
    before: null,
    after: { target: "shared-target" },
  } as unknown as Parameters<typeof feedChangeOf>[0][number];
  expect(feedChangeOf([hold], feed.db)?.held).toEqual([PULL]);
  // That nothing waited is said as well, or a later order would count for it.
  const lone = { ...hold, after: { target: "lone-target" } };
  expect(feedChangeOf([lone], feed.db)?.held).toEqual([]);
  feed.decide({ targets: [ISSUE] });
  feed.decide({ targets: ["shared-target"] });
  feed.decide({ hostGrantScopes: ["repository:owner/repository"] });
  expect(feed.since(0, ["repository"])?.admitted).toEqual([2]);
  expect(feed.since(0, ["other"])?.admitted).toEqual([1]);

  // An entry that names its orders counts for those, whoever waits now.
  feed.decide({ targets: ["shared-target"], held: [ISSUE] });
  feed.decide({ targets: ["shared-target"], held: [PULL] });
  expect(feed.since(3, ["repository"])?.admitted).toEqual([5]);
  expect(feed.since(3, ["other"])?.admitted).toEqual([4]);
});

test("a serial that the feed no longer reaches back to has no answer", () => {
  using f = fixture();
  using feed = openFeed(f);
  feed.reach(FEED_DECISIONS + 1);
  expect(feed.since(0, ["repository"])).toBeUndefined();
  expect(feed.since(1, ["repository"])?.admitted).toEqual([]);
  expect(feed.since(FEED_DECISIONS + 2, ["repository"])).toBeUndefined();
});
