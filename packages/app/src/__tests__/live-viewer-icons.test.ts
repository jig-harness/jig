import { expect, test } from "bun:test";
import type { ViewKeep } from "../kept-start.ts";
import { LiveViewer } from "../live-viewer.ts";
import type { KeptView } from "../view-store.ts";
import { heartbeat, hello, NOW, ready, snapshot } from "./fixtures.ts";
import {
  fixture,
  type Message,
  pending,
  respond,
  until,
} from "./live-viewer-fixture.ts";

const APP = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>', "utf8").toString("base64")}`;

function keptList(): KeptView {
  return {
    scope: {
      instanceId: hello.instanceId,
      principalId: hello.principalId,
      grantRevision: hello.grantRevision,
      scopeDigest: hello.scopeDigest,
      grantExpiresAtMs: hello.grantExpiresAtMs,
    },
    view: {
      cursor: "feed-kept",
      streamSeq: 15,
      rows: new Map([[ready.workId, ready]]),
      inbox: new Map(),
      health: snapshot.health,
      repoIcons: new Map([["example/app", APP]]),
      repoIconsAt: new Map([["example/app", Date.now() - 60_000]]),
    },
    confirmedAtMs: Date.now() - 60_000,
    serverTimeMs: NOW - 60_000,
  };
}

function viewerWith(answer: (message: Message) => Response | undefined): {
  viewer: LiveViewer;
  keptViews: KeptView[];
} {
  const keptViews: KeptView[] = [];
  const keep: ViewKeep = {
    load: () => Promise.resolve(keptList()),
    keep: (view) => keptViews.push(view),
    flush: () => Promise.resolve(),
    clear: () => Promise.resolve(),
  };
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      const given = answer(message);
      if (given) return given;
      if (message.kind === "viewer.changes" && message.payload.waitMs)
        return pending(signal);
      return respond(message, "viewer.batch", {
        ...heartbeat,
        streamSeq: 21,
        cursor: "feed-next",
      });
    }),
    undefined,
    keep,
  );
  return { viewer, keptViews };
}

test("a Hub that names no icons yet leaves the kept ones shown and kept", async () => {
  const { viewer, keptViews } = viewerWith((message) =>
    message.kind === "viewer.changes" && message.payload.cursor === "feed-kept"
      ? respond(message, "viewer.batch", {
          ...heartbeat,
          streamSeq: 21,
          cursor: "feed-next",
          repoIcons: {},
        })
      : undefined,
  );
  try {
    viewer.setActive(true);
    const live = await until(viewer, (state) => state.phase === "live");
    expect(live.view?.repoIcons?.get("example/app")).toBe(APP);
    expect(keptViews.at(-1)?.view.repoIcons?.get("example/app")).toBe(APP);
  } finally {
    viewer.dispose();
  }
});

test("a new snapshot without icons keeps the known icon until the Hub sends one", async () => {
  const NEW_APP = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><title>new</title></svg>', "utf8").toString("base64")}`;
  let snapshots = 0;
  const { viewer } = viewerWith((message) => {
    if (message.kind === "viewer.snapshot") {
      snapshots += 1;
      return respond(message, "viewer.snapshot", snapshot);
    }
    if (message.kind !== "viewer.changes") return undefined;
    if (message.payload.cursor === "feed-kept")
      return respond(message, "viewer.batch", {
        ...heartbeat,
        cursor: null,
        streamSeq: NOW,
        reset: true,
        scopeInvalidation: { reason: "cursor-expired" },
      });
    if (message.payload.cursor === "feed-start")
      return respond(message, "viewer.batch", {
        ...heartbeat,
        streamSeq: 21,
        cursor: "feed-next",
        repoIcons: { "example/app": NEW_APP },
      });
    return undefined;
  });
  try {
    viewer.setActive(true);
    const replaced = await until(
      viewer,
      (state) => snapshots > 0 && state.view?.cursor !== "feed-kept",
    );
    expect(replaced.view?.repoIcons?.get("example/app")).toBe(APP);
    const live = await until(
      viewer,
      (state) => state.view?.repoIcons?.get("example/app") === NEW_APP,
    );
    expect(live.view?.repoIcons?.size).toBe(1);
  } finally {
    viewer.dispose();
  }
});
