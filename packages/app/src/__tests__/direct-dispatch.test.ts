// Scope: direct Hub dispatch from Relay Work (OP-VIEW-21), the command-first
// then pickup-label order, refusal display without sending labels, recovery
// when the label write fails, and hiding Dispatch where it cannot act.
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { Window } from "happy-dom";
import { ViewerRefusal } from "../protocol.ts";
import { WorkActions } from "../work-actions.ts";
import { hello, NOW } from "./fixtures.ts";
import { issue, locks, REPO, writesFixture } from "./personal-fixtures.ts";

let window: Window;
const names = ["document", "Node", "HTMLElement"] as const;
const originals = names.map(
  (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
);

beforeEach(() => {
  window = new Window({ url: "https://relay.example" });
  for (const name of names)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value: window[name],
    });
});
afterEach(async () => {
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
  await window.happyDOM.close();
});

async function until(predicate: () => boolean) {
  const deadline = performance.now() + 500;
  while (!predicate() && performance.now() < deadline) await Bun.sleep(1);
  expect(predicate()).toBe(true);
}

function find(root: HTMLElement, label: string) {
  return [...root.querySelectorAll("button")].find(
    ({ textContent }) => textContent === label,
  );
}
function press(root: HTMLElement, label: string) {
  const control = find(root, label);
  if (!control || control.disabled) throw new Error(`Cannot press ${label}`);
  control.click();
}

const hostedRow: ViewerRowUpdate = (() => {
  const { workflowState: _ws, assignee: _a, ...rest } = issue;
  return {
    ...rest,
    workId: "issue:github.com:1001:5",
    issueKey: "5",
    issueRef: {
      trackerInstanceId: "github.com",
      namespace: "1001",
      issueId: "5",
      issueKey: "5",
    },
    state: "waiting",
    issueLabels: [],
    blockedBy: [],
    evidenceRevision: 12,
    updatedAtMs: NOW,
  };
})();

test("hosted Dispatch sends work.dispatch to the Hub first, then adds jig:hub-pickup on GitHub", async () => {
  const fixture = await writesFixture();
  const order: string[] = [];
  const dispatchCalls: unknown[] = [];
  fixture.set({
    authority: { ...hello, githubPickupLabel: "jig:hub-pickup" },
  });
  fixture.hub.row = hostedRow;
  fixture.rows(hostedRow);
  fixture.viewer.change = (async (kind: string, payload: unknown) => {
    order.push(`hub:${kind}`);
    dispatchCalls.push({ kind, payload });
    return {
      requestId: "offer-123",
      requestRevision: 1,
      state: "applied",
      recordedAtMs: NOW,
      grantRevision: hello.grantRevision,
      grantExpiresAtMs: hello.grantExpiresAtMs,
      serverTimeMs: NOW,
    };
  }) as typeof fixture.viewer.change;
  fixture.github.onWrite = () => {
    order.push("github:label");
    return Response.json([{ name: "jig:hub-pickup" }], { status: 201 });
  };

  const actions = new WorkActions(fixture.viewer, fixture.writes);
  actions.update(fixture.state, hostedRow);
  press(actions.root, "Dispatch");
  await until(() => !!find(actions.root, "Confirm dispatch"));
  press(actions.root, "Confirm dispatch");
  await until(
    () =>
      !!actions.root.textContent?.includes("Dispatched by the Hub") &&
      fixture.github.writes.length === 1,
  );

  expect(order).toEqual(["hub:work.dispatch", "github:label"]);
  expect(dispatchCalls).toMatchObject([
    {
      kind: "work.dispatch",
      payload: {
        workId: hostedRow.workId,
        expectedEvidenceRevision: 12,
        idempotencyKey: expect.stringMatching(/^[a-f0-9]{32}$/),
      },
    },
  ]);
  expect(
    fixture.github.writes.map(({ url, init }) => [url, init.body]),
  ).toEqual([
    [
      "https://api.github.com/repositories/1001/issues/5/labels",
      '{"labels":["jig:hub-pickup"]}',
    ],
  ]);
});

test("a Hub refusal (hold, open blocker, no grant, quarantine) shows its reason in Work and sends no label", async () => {
  const cases: [code: string, expectedText: string][] = [
    ["work-stopped", "hold"],
    ["effect-forbidden", "dependency"],
    ["outside-scope", "grant"],
    ["quarantine-active", "quarantine"],
    ["exclusivity-held", "already"],
  ];
  for (const [code, expectedText] of cases) {
    const fixture = await writesFixture();
    fixture.set({
      authority: { ...hello, githubPickupLabel: "jig:hub-pickup" },
    });
    fixture.hub.row = hostedRow;
    fixture.rows(hostedRow);
    fixture.viewer.change = (async () => {
      throw new ViewerRefusal(code);
    }) as typeof fixture.viewer.change;

    const actions = new WorkActions(fixture.viewer, fixture.writes);
    actions.update(fixture.state, hostedRow);
    press(actions.root, "Dispatch");
    await until(() => !!find(actions.root, "Confirm dispatch"));
    press(actions.root, "Confirm dispatch");
    await until(() =>
      (actions.root.textContent ?? "").toLowerCase().includes(expectedText),
    );
    expect(fixture.github.writes).toEqual([]);
  }
});

test("if the label write fails after Hub dispatch, Work says so and offers to add the label without re-dispatching", async () => {
  const fixture = await writesFixture();
  let hubDispatches = 0;
  fixture.set({
    authority: { ...hello, githubPickupLabel: "jig:hub-pickup" },
  });
  fixture.hub.row = hostedRow;
  fixture.rows(hostedRow);
  fixture.viewer.change = (async () => {
    hubDispatches += 1;
    return {
      requestId: "offer-456",
      requestRevision: 1,
      state: "applied",
      recordedAtMs: NOW,
      grantRevision: hello.grantRevision,
      grantExpiresAtMs: hello.grantExpiresAtMs,
      serverTimeMs: NOW,
    };
  }) as typeof fixture.viewer.change;
  fixture.github.onWrite = () => new Response("", { status: 403 });

  const actions = new WorkActions(fixture.viewer, fixture.writes);
  actions.update(fixture.state, hostedRow);
  press(actions.root, "Dispatch");
  await until(() => !!find(actions.root, "Confirm dispatch"));
  press(actions.root, "Confirm dispatch");
  await until(() => !!find(actions.root, "Add label jig:hub-pickup"));
  expect(actions.root.textContent).toContain("Dispatched by the Hub");
  expect(hubDispatches).toBe(1);

  // Pressing Add label sends ONLY the GitHub label write, never work.dispatch again.
  fixture.github.onWrite = undefined;
  fixture.github.labels.length = 0;
  press(actions.root, "Add label jig:hub-pickup");
  await until(() => fixture.github.labels.includes("jig:hub-pickup"));
  expect(hubDispatches).toBe(1);
});

test("double click and two tabs send one Hub dispatch", async () => {
  const fixture = await writesFixture({ locks: locks(false) });
  let hubDispatches = 0;
  fixture.set({
    authority: { ...hello, githubPickupLabel: "jig:hub-pickup" },
  });
  fixture.hub.row = hostedRow;
  fixture.rows(hostedRow);
  fixture.viewer.change = (async () => {
    hubDispatches += 1;
    return {
      requestId: "offer-789",
      requestRevision: 1,
      state: "applied",
      recordedAtMs: NOW,
      grantRevision: hello.grantRevision,
      grantExpiresAtMs: hello.grantExpiresAtMs,
      serverTimeMs: NOW,
    };
  }) as typeof fixture.viewer.change;

  const actions = new WorkActions(fixture.viewer, fixture.writes);
  actions.update(fixture.state, hostedRow);
  press(actions.root, "Dispatch");
  await until(() => !!find(actions.root, "Confirm dispatch"));
  press(actions.root, "Confirm dispatch");
  await until(() => (actions.root.textContent ?? "").includes("Another tab"));
  expect(hubDispatches).toBe(0);
});

test("Dispatch button is hidden (never disabled) when the person lacks work.operate or the item cannot be dispatched", async () => {
  const fixture = await writesFixture();
  fixture.set({
    authority: { ...hello, githubPickupLabel: "jig:hub-pickup" },
  });
  const actions = new WorkActions(fixture.viewer, fixture.writes);

  // 1. Missing work.operate -> no Dispatch button at all
  fixture.set({
    authority: {
      ...hello,
      capabilities: ["work.read"],
      githubPickupLabel: "jig:hub-pickup",
    },
  });
  fixture.rows(hostedRow);
  actions.update(fixture.state, hostedRow);
  expect(find(actions.root, "Dispatch")).toBeUndefined();

  // Restore work.operate
  fixture.set({
    authority: { ...hello, githubPickupLabel: "jig:hub-pickup" },
  });

  // 2. Non-dispatchable states (running, queued/already offered, closed, PR) -> no Dispatch button
  for (const row of [
    { ...hostedRow, state: "running" as const },
    { ...hostedRow, state: "queued" as const },
    { ...hostedRow, state: "closed" as const },
    { ...hostedRow, prNumber: 9, state: "waiting" as const },
  ]) {
    fixture.rows(row);
    actions.update(fixture.state, row);
    expect(find(actions.root, "Dispatch")).toBeUndefined();
  }

  // 3. Waiting issue with open blocker -> shows reason, NO Dispatch button (not disabled!)
  const blockerRef = {
    trackerInstanceId: "github.com",
    namespace: "1001",
    issueId: "4",
    issueKey: "4",
  };
  const openBlocker: ViewerRowUpdate = {
    workId: "issue:github.com:1001:4",
    repoId: REPO,
    issueKey: "4",
    issueRef: blockerRef,
    state: "waiting",
    evidenceRevision: 1,
    updatedAtMs: NOW,
  };
  const blocked = { ...hostedRow, blockedBy: [blockerRef] };
  fixture.rows(blocked, openBlocker);
  actions.update(fixture.state, blocked);
  expect(find(actions.root, "Dispatch")).toBeUndefined();
  expect(actions.root.textContent).toContain("Blocked by 4.");

  // 4. Waiting issue during quarantine -> shows reason, NO Dispatch button
  const { view } = fixture.state;
  if (!view) throw new Error("Missing view");
  fixture.set({
    view: {
      ...view,
      rows: new Map([[hostedRow.workId, hostedRow]]),
      health: { ...view.health, quarantineActive: true },
    },
  });
  actions.update(fixture.state, hostedRow);
  expect(find(actions.root, "Dispatch")).toBeUndefined();
  expect((actions.root.textContent ?? "").toLowerCase()).toContain(
    "quarantine",
  );

  // 5. Ready waiting issue with work.operate -> enabled Dispatch button
  fixture.set({
    view: {
      ...view,
      rows: new Map([[hostedRow.workId, hostedRow]]),
      health: { ...view.health, quarantineActive: false },
    },
  });
  actions.update(fixture.state, hostedRow);
  const ready = find(actions.root, "Dispatch");
  expect(ready).toBeDefined();
  expect(ready?.disabled).toBe(false);
});

test("hosted Dispatch works without an unlocked browser GitHub token and explains the missing label", async () => {
  const fixture = await writesFixture();
  fixture.vault.lock();
  let hubDispatches = 0;
  fixture.set({
    authority: { ...hello, githubPickupLabel: "jig:hub-pickup" },
  });
  fixture.hub.row = hostedRow;
  fixture.rows(hostedRow);
  fixture.viewer.change = (async () => {
    hubDispatches += 1;
    return {
      requestId: "offer-no-pat",
      requestRevision: 1,
      state: "applied",
      recordedAtMs: NOW,
      grantRevision: hello.grantRevision,
      grantExpiresAtMs: hello.grantExpiresAtMs,
      serverTimeMs: NOW,
    };
  }) as typeof fixture.viewer.change;

  const actions = new WorkActions(fixture.viewer, fixture.writes);
  actions.update(fixture.state, hostedRow);
  press(actions.root, "Dispatch");
  await until(() => !!find(actions.root, "Confirm dispatch"));
  press(actions.root, "Confirm dispatch");
  await until(() => !!find(actions.root, "Unlock to send"));
  expect(hubDispatches).toBe(1);
  expect(actions.root.textContent).toContain("Dispatched by the Hub");
  expect(actions.root.textContent).toContain("jig:hub-pickup");
  expect(fixture.github.writes).toEqual([]);
});
