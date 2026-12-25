import { describe, expect, test } from "bun:test";
import type {
  HostCapacityEntry,
  ViewerInboxItem,
  ViewerRowUpdate,
  WorkShowReply,
} from "@jig/protocol/contract";
import { browser } from "@jig/protocol/bindings/browser";
import { FleetHealth } from "../fleet-health.ts";
import { InboxView } from "../inbox-view.ts";
import type { LiveState, LiveViewer } from "../live-viewer.ts";
import { waits } from "../merge-words.ts";
import { ViewerProtocol } from "../protocol.ts";
import { displayHost } from "../query.ts";
import { QueueView } from "../queue-view.ts";
import { hostHref, relayRoute } from "../routes.ts";
import { WorkActions } from "../work-actions.ts";
import { WorkDetail } from "../work-detail.ts";
import { WorkList } from "../work-list.ts";
import { until, useDocument } from "./dom.ts";
import { hello, NOW, scope, snapshot } from "./fixtures.ts";
import { writesFixture } from "./personal-fixtures.ts";

useDocument();

const SHARED_ID = "a".repeat(32);
const PERSONAL_ID = "b".repeat(32);

const sharedHost: HostCapacityEntry = {
  hostId: SHARED_ID,
  displayName: "Cedar",
  hostKind: "shared",
  ownership: "fleet",
  ownerPrincipalId: null,
  status: "online",
  lastSeenAtMs: NOW,
  incarnation: "boot-1",
  packageSetStatus: "compatible",
  totalSlots: 4,
  usedSlots: 1,
  availableSlots: 3,
  accountWalls: [],
  circuitBreakerStates: [],
  activeAttemptCount: 1,
  unresolvedEffectCount: 0,
  ownerLeaseRepos: [],
};

const personalHost: HostCapacityEntry = {
  hostId: PERSONAL_ID,
  displayName: "Private-Laptop",
  hostKind: "personal",
  ownership: "fleet",
  status: "online",
  lastSeenAtMs: NOW,
  incarnation: "boot-2",
  packageSetStatus: "compatible",
  totalSlots: 2,
  usedSlots: 1,
  availableSlots: 1,
  accountWalls: [],
  circuitBreakerStates: [],
  activeAttemptCount: 1,
  unresolvedEffectCount: 0,
  ownerLeaseRepos: [],
};

const sampleIssue: ViewerRowUpdate = {
  workId: "issue:github.com:1001:12",
  repoId: "example/app",
  issueKey: "12",
  title: "Fix queue rendering",
  state: "running",
  hostId: SHARED_ID,
  evidenceRevision: 2,
  updatedAtMs: NOW - 60_000,
  priority: 2,
  issueLabels: ["ready"],
};

const samplePull: ViewerRowUpdate = {
  workId: "pull:github.com:1001:44",
  repoId: "example/app",
  prNumber: 44,
  title: "Add capacity labels",
  state: "ready-to-merge",
  mergeReadiness: "ready",
  readinessExpiresAtMs: NOW + 600_000,
  hostId: SHARED_ID,
  evidenceRevision: 3,
  updatedAtMs: NOW - 30_000,
};

const withoutHost = (row: ViewerRowUpdate): ViewerRowUpdate => {
  const { hostId: _hostId, ...rest } = row;
  return rest;
};

function makeState(
  fleetScope: "none" | "all",
  rows: readonly ViewerRowUpdate[],
  inbox: readonly ViewerInboxItem[] = [],
  hosts: readonly HostCapacityEntry[] = fleetScope === "all"
    ? [sharedHost, personalHost]
    : [],
): LiveState {
  return {
    phase: "live",
    authority: {
      ...hello,
      fleetScope,
      capabilities: ["work.read", "work.operate", "health.read", "fleet.read"],
      githubPickupLabel: "ready",
    },
    view: {
      streamSeq: 1,
      cursor: "c1",
      rows: new Map(rows.map((row) => [row.workId, row])),
      inbox: new Map(inbox.map((item) => [item.inboxId, item])),
      health: {
        ...snapshot.health,
        activeHosts: hosts.length,
        hosts: [...hosts],
      },
    },
    current: true,
    confirmedAtMs: NOW,
    problem: undefined,
    diagnostic: undefined,
    scopeEpoch: 1,
    dataVersion: 1,
    now: NOW,
  };
}

describe("hosts-4 view visibility for users and administrators", () => {
  test("displayHost and merge words omit host-as-subject copy", () => {
    expect(displayHost(sampleIssue, new Map())).toBe("");
    expect(waits.host).toBe("free capacity");
  });

  test("protocol opts into the optional Work detail fields", async () => {
    let sentHeaders: Headers | undefined;
    const protocol = new ViewerProtocol(browser, async (_wire, headers) => {
      sentHeaders = headers;
      return Response.json({
        kind: "error",
        v: 1,
        id: "err",
        payload: { code: "not-found", reason: "missing" },
      });
    });
    await protocol
      .read(
        "work.show",
        { workId: sampleIssue.workId },
        ["work.read"],
        new AbortController().signal,
      )
      .catch(() => undefined);
    expect(sentHeaders?.get("x-jig-work-ran-on")).toBe("1");
    expect(sentHeaders?.get("x-jig-work-run-facts")).toBe("1");
    expect(sentHeaders?.get("x-jig-work-attempt-contact")).toBe("1");
    expect(sentHeaders?.get("x-jig-attempt-decline")).toBe("1");
    expect(sentHeaders?.get("x-jig-paused-lane")).toBe("1");
    expect(sentHeaders?.get("x-jig-followup-writes")).toBe("1");
    expect(sentHeaders?.get("x-jig-work-rounds")).toBe("1");
    expect(sentHeaders?.get("x-jig-shown-occurrence")).toBe("1");
    expect(sentHeaders?.get("x-jig-inbox-replaced")).toBe("1");
    expect(sentHeaders?.get("x-jig-merge-wait-reason")).toBe("1");
    expect(sentHeaders?.get("x-jig-merge-blockers")).toBe("1");
    expect(sentHeaders?.get("x-jig-pull-standing")).toBe("1");
    expect(sentHeaders?.get("x-jig-round-reads")).toBe("1");
    expect(sentHeaders?.get("x-jig-cycle-median")).toBe("1");
  });

  test("Work list shows host below columns for admin and hides host and filter for user", async () => {
    for (const role of ["user", "admin"] as const) {
      const fixture = await writesFixture();
      const row = role === "user" ? withoutHost(sampleIssue) : sampleIssue;
      const view = fixture.state.view;
      if (!view) throw new Error("missing view");
      fixture.set({
        authority: {
          ...hello,
          fleetScope: role === "admin" ? "all" : "none",
          capabilities: ["work.read", "health.read"],
        },
        view: {
          ...view,
          rows: new Map([[row.workId, row]]),
          health: {
            ...snapshot.health,
            activeHosts: role === "admin" ? 1 : 0,
            hosts: role === "admin" ? [sharedHost] : [],
          },
        },
      });
      fixture.viewer.list = async () => ({
        ...scope,
        items: [row],
        page: snapshot.page,
      });
      const list = new WorkList(fixture.viewer, "work", () => undefined);
      await until(() => list.root.querySelectorAll(".work-row").length === 1);
      const reportText =
        list.root.querySelector(".record-report")?.textContent ?? "";
      const hostLabel = [
        ...list.root.querySelectorAll("label.facet-field"),
      ].find((node) => node.textContent?.includes("Machines")) as
        | HTMLElement
        | undefined;
      if (role === "admin") {
        expect(reportText).toContain("Machine Cedar");
        expect(hostLabel?.hidden).toBe(false);
      } else {
        expect(reportText).not.toContain("Machine");
        expect(reportText).not.toContain("Cedar");
        expect(hostLabel?.hidden).toBe(true);
      }
      list.dispose();
    }
  });

  test("Work detail renders ranOn for shared, personal, departed, and unknown hosts", async () => {
    const cases = [
      {
        label: "user shared host",
        fleetScope: "none" as const,
        row: withoutHost(sampleIssue),
        ranOn: {
          name: "Cedar",
          place: "process",
        } as WorkShowReply["payload"]["ranOn"],
        expectText: "Ran on Cedar",
        expectLink: false,
      },
      {
        label: "user personal host",
        fleetScope: "none" as const,
        row: withoutHost(sampleIssue),
        ranOn: {
          name: null,
          place: "process",
        } as WorkShowReply["payload"]["ranOn"],
        expectText: "Ran on a personal machine",
        expectLink: false,
      },
      {
        label: "user unknown host",
        fleetScope: "none" as const,
        row: withoutHost(sampleIssue),
        ranOn: undefined,
        expectText: null,
        expectLink: false,
      },
      {
        label: "admin shared host links to Health",
        fleetScope: "all" as const,
        row: sampleIssue,
        ranOn: {
          name: "Cedar",
          place: "process",
        } as WorkShowReply["payload"]["ranOn"],
        expectText: "Ran on Cedar",
        expectLink: true,
      },
      {
        label: "admin personal host links to Health",
        fleetScope: "all" as const,
        row: { ...sampleIssue, hostId: PERSONAL_ID },
        ranOn: {
          name: "Private-Laptop",
          place: "process",
        } as WorkShowReply["payload"]["ranOn"],
        expectText: "Ran on Private-Laptop",
        expectLink: true,
      },
    ];
    for (const item of cases) {
      const fixture = await writesFixture();
      const state = makeState(item.fleetScope, [item.row]);
      fixture.set(state);
      fixture.viewer.show = async () => ({
        ...scope,
        row: item.row,
        ...(item.ranOn ? { ranOn: item.ranOn } : {}),
        activeAttempt: 1,
      });
      const detail = new WorkDetail(
        fixture.viewer,
        new WorkActions(fixture.viewer, fixture.writes),
      );
      detail.update(fixture.state, {
        section: "work",
        workId: item.row.workId,
      });
      await until(() =>
        item.expectText === null
          ? (detail.root.textContent?.includes("Active attempt 1") ?? false)
          : (detail.root.textContent?.includes(item.expectText) ?? false),
      );
      const ranOnEl = detail.root.querySelector(".detail-ran-on");
      if (item.expectText === null) {
        expect(ranOnEl).toBeNull();
      } else {
        expect(ranOnEl?.textContent).toBe(item.expectText);
        const anchor = ranOnEl?.querySelector<HTMLAnchorElement>("a");
        if (item.expectLink) {
          expect(anchor?.getAttribute("href")).toBe(
            hostHref(item.row.hostId ?? ""),
          );
        } else {
          expect(anchor).toBeNull();
        }
      }
      expect(detail.root.textContent).not.toContain("On a host");
      if (item.fleetScope === "none") {
        expect(detail.root.textContent).not.toContain("Private-Laptop");
        expect(detail.root.textContent).not.toContain(SHARED_ID);
        expect(detail.root.textContent).not.toContain(PERSONAL_ID);
      }
      detail.dispose();
    }
  });

  test("Queue shows Waiting, Offered, or Running for users without host names", () => {
    const waiting = {
      ...sampleIssue,
      workId: "issue:linear:team:1",
      issueKey: "ENG-1",
      workflowState: "queued" as const,
      state: "waiting" as const,
      hostId: null,
    };
    const offered = {
      ...sampleIssue,
      workId: "issue:linear:team:2",
      issueKey: "ENG-2",
      workflowState: "queued" as const,
      state: "queued" as const,
      hostId: null,
    };
    const running: ViewerRowUpdate = {
      ...withoutHost(sampleIssue),
      workId: "issue:linear:team:3",
      issueKey: "ENG-3",
      workflowState: "queued",
      state: "running",
    };
    const userQueue = new QueueView(
      makeState("none", [waiting, offered, running]),
    );
    const cells = [...userQueue.root.querySelectorAll(".rq-host")].map(
      (n) => n.textContent,
    );
    expect(cells).toEqual(["Waiting", "Offered", "Running"]);
    expect(userQueue.root.textContent).not.toContain("On a host");
    expect(userQueue.root.textContent).not.toContain("Cedar");
  });

  test("Queue tells an administrator that work with an earlier host is offered again", () => {
    const again: ViewerRowUpdate = {
      ...sampleIssue,
      workflowState: "queued",
      state: "queued",
    };
    const queue = new QueueView(makeState("all", [again]));
    expect(queue.root.querySelector(".rq-host")?.textContent).toBe(
      "CedarOffered",
    );
  });

  test("Inbox omits host for users and keeps host for admins", async () => {
    const item: ViewerInboxItem = {
      inboxId: "in-1",
      workId: sampleIssue.workId,
      repoId: sampleIssue.repoId,
      category: "needs-decision",
      summary: "Pick rollout order",
      createdAtMs: NOW - 10_000,
    };
    const fixture = await writesFixture();
    const userInbox = new InboxView(
      makeState("none", [withoutHost(sampleIssue)], [item]),
      fixture.writes,
    );
    userInbox.update(
      makeState("none", [withoutHost(sampleIssue)], [item]),
      item.inboxId,
    );
    expect(userInbox.root.textContent).not.toContain("Cedar");
    expect(userInbox.root.textContent).not.toContain("On a host");
    expect(userInbox.detail.textContent).not.toContain("Cedar");
    expect(userInbox.detail.textContent).not.toContain("On a host");

    const adminInbox = new InboxView(
      makeState("all", [sampleIssue], [item]),
      fixture.writes,
    );
    adminInbox.update(makeState("all", [sampleIssue], [item]), item.inboxId);
    expect(adminInbox.root.textContent).toContain("Cedar");
    expect(adminInbox.detail.textContent).toContain("Cedar");
  });

  test("Merge detail hides host for users and keeps host for admins", async () => {
    for (const role of ["user", "admin"] as const) {
      const fixture = await writesFixture();
      const row = role === "user" ? withoutHost(samplePull) : samplePull;
      const state = makeState(role === "admin" ? "all" : "none", [row]);
      fixture.set(state);
      const detail = new WorkDetail(
        fixture.viewer,
        new WorkActions(fixture.viewer, fixture.writes),
      );
      detail.update(fixture.state, { section: "merge", workId: row.workId });
      if (role === "admin") {
        expect(detail.root.textContent).toContain("Cedar");
      } else {
        expect(detail.root.textContent).not.toContain("Cedar");
        expect(detail.root.textContent).not.toContain("On a host");
      }
      detail.dispose();
    }
  });

  test("saved link with a host filter opened by a user leaks no host UI or ID", async () => {
    expect(relayRoute(`#work?host=${SHARED_ID}`)).toEqual({ section: "work" });

    let asked = 0;
    const state = makeState("none", [sampleIssue], [], []);
    const viewer = {
      state,
      capacityFrom: 0,
      capacity: async () => {
        asked += 1;
        return { ...scope, items: [], page: snapshot.page };
      },
      health: async () => ({ ok: true }),
      rolloutStatus: async () => ({ ...scope, active: null }),
    } as unknown as LiveViewer;
    const fleet = new FleetHealth(viewer, SHARED_ID);
    try {
      await Promise.resolve();
      expect(asked).toBe(0);
      const details = fleet.root.querySelector<HTMLElement>(".host-results");
      expect(details?.hidden).toBe(true);
      expect(fleet.root.innerHTML).not.toContain(SHARED_ID);
      expect(fleet.root.textContent).not.toContain("Selected machine");
    } finally {
      fleet.dispose();
    }
  });
});
