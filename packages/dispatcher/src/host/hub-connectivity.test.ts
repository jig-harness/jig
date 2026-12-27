import { expect, test } from "bun:test";
import { trackHubConnectivity } from "./hub.ts";

test("a reply to an earlier held poll marks the Hub reachable again", () => {
  const observations: boolean[] = [];
  const connectivity = trackHubConnectivity((reachable) =>
    observations.push(reachable),
  );
  const poll = connectivity();
  const status = connectivity();
  status.failed();
  poll.answered();
  expect(observations).toEqual([false, true]);
});

test("a timeout from before the last Hub reply leaves it reachable", () => {
  const observations: boolean[] = [];
  const connectivity = trackHubConnectivity((reachable) =>
    observations.push(reachable),
  );
  connectivity().failed();
  const quick = connectivity();
  const slow = connectivity();
  quick.answered();
  slow.failed();
  expect(observations).toEqual([false, true]);

  connectivity().failed();
  connectivity().failed();
  connectivity().answered();
  expect(observations).toEqual([false, true, false, true]);
});
