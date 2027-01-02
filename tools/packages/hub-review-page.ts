// Scope: the dashboard's own client before a whole Hub, through the trusted
// front, with what its Inbox takes from the pull requests that ask for reviews.
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { browser } from "../../packages/app/src/__tests__/binding.ts";
import {
  type LiveState,
  LiveViewer,
} from "../../packages/app/src/live-viewer.ts";
import { ViewerProtocol } from "../../packages/app/src/protocol.ts";
import {
  mayBeAsked,
  reviewAsked,
} from "../../packages/app/src/review-asked.ts";
import { createFront } from "../../packages/front/src/front.ts";
import { compareStrings } from "../../packages/hub/src/core/viewer/sorted.ts";
import {
  FRONT_SECRET,
  ORIGIN,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";

/** The open pull requests whose review the page takes for the person's, and
 * whether it says that Jig cannot tell which login is theirs. */
export function reviewsOf({ authority, view }: LiveState) {
  const open = [...(view?.rows.values() ?? [])].filter(
    (row) => row.prNumber !== undefined && !row.isDraft && !row.closedAtMs,
  );
  return {
    listed: open
      .filter((row) => reviewAsked(row, authority))
      .map(({ workId }) => workId)
      .sort(compareStrings),
    unknownLogin: open.some((row) => mayBeAsked(row, authority)),
  };
}
export type Reviews = ReturnType<typeof reviewsOf>;

let sockets = 0;

/** A page of Alice's that stays open. */
export async function openReviews(hub: TestHub, scratch: Scratch) {
  sockets += 1;
  const unix = join(scratch.directory, `f${sockets}.sock`);
  const front = createFront({
    hubUrl: hub.listeners.feed?.origin ?? "",
    dashboardOrigin: ORIGIN,
    secret: FRONT_SECRET,
  });
  await new Promise<void>((resolve) => front.listen(unix, resolve));
  const viewer = new LiveViewer(
    new ViewerProtocol(browser, (wire, headers, signal) => {
      headers.set("Origin", ORIGIN);
      headers.set("X-Forwarded-Host", new URL(ORIGIN).host);
      headers.set("Tailscale-User-Login", "alice@example.com");
      headers.set("X-Forwarded-For", "192.0.2.7");
      return fetch(`http://localhost${wire.path}`, {
        unix,
        method: wire.method,
        headers,
        signal,
        ...(wire.body === undefined ? {} : { body: wire.body }),
      });
    }),
  );
  const seen: Reviews[] = [];
  viewer.subscribe((state) => {
    if (state.authority && state.view) seen.push(reviewsOf(state));
  });
  viewer.setActive(true);
  return {
    viewer,
    /** Every state the page could have painted since the last call. */
    painted: () => seen.splice(0),
    /** The page once it is live under this grant and shows `wanted`. */
    async settled(grantRevision: number, wanted: Reviews): Promise<Reviews> {
      const end = performance.now() + 10_000;
      while (true) {
        const { state } = viewer;
        const now = reviewsOf(state);
        const done =
          state.phase === "live" &&
          state.current &&
          state.authority?.grantRevision === grantRevision &&
          Bun.deepEquals(now, wanted);
        if (done) return now;
        if (performance.now() >= end)
          assert.fail(
            `Review page did not settle under grant ${grantRevision}: phase=${state.phase}, current=${state.current}, grant=${state.authority?.grantRevision}, expected ${JSON.stringify(wanted)}, got ${JSON.stringify(now)}`,
          );
        // As when the person looks at the page again: no wait before a retry.
        if (state.phase === "unavailable") viewer.setActive(true);
        await Bun.sleep(5);
      }
    },
    async [Symbol.asyncDispose]() {
      viewer.dispose();
      front.closeAllConnections();
      await new Promise((resolve) => front.close(resolve));
    },
  };
}
