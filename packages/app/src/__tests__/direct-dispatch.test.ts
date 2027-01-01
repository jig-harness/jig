// Scope: direct Hub dispatch from Relay Work (OP-VIEW-21), the command-first
// then pickup-label order, refusal display without sending labels, recovery
// across reloads, and hiding Dispatch where it cannot act.
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { Window } from "happy-dom";
import {
  issuePlace,
  readDispatchRecovery,
  restoredDispatchFields,
  runHubDispatch,
} from "../direct-dispatch.ts";
import { hubDispatchIssue, PersonalWrites } from "../personal-write.ts";
import { ViewerRefusal } from "../protocol.ts";
import { WorkActions } from "../work-actions.ts";
import { hello, NOW } from "./fixtures.ts";
import { issue, REPO, writesFixture } from "./personal-fixtures.ts";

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

const signal = new AbortController().signal;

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

function appliedReply(requestId = "offer-123") {
  return {
    requestId,
    requestRevision: 1,
    state: "applied" as const,
    recordedAtMs: NOW,
    grantRevision: hello.grantRevision,
    grantExpiresAtMs: hello.grantExpiresAtMs,
    serverTimeMs: NOW,
  };
}

/** Real mutex-style lock manager shared across simulated tabs. */
function sharedLocks(): LockManager {
  const held = new Set<string>();
  return {
    request: async (
      name: string,
      options: LockOptions,
      callback: (lock: Lock | null) => Promise<unknown>,
    ) => {
      if (options.ifAvailable && held.has(name)) return await callback(null);
      held.add(name);
      try {
        return await callback({ name, mode: "exclusive" });
      } finally {
        held.delete(name);
      }
    },
  } as unknown as LockManager;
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

async function openHosted(options?: {
  locks?: LockManager;
  row?: ViewerRowUpdate;
  labelStatus?: string;
  unreadPulls?: string;
  onChange?: (kind: string, payload: unknown) => Promise<unknown>;
}) {
  const fixture = await writesFixture({
    locks: options?.locks ?? sharedLocks(),
  });
  const calls: { kind: string; payload: Record<string, unknown> }[] = [];
  fixture.set({
    authority: { ...hello, githubPickupLabel: "jig:hub-pickup" },
  });
  const row = options?.row ?? hostedRow;
  fixture.hub.row = row;
  fixture.rows(row);
  fixture.viewer.change = (async (
    kind: string,
    payload: unknown,
    _signal: AbortSignal,
    onHeaders?: (headers: Headers) => void,
  ) => {
    calls.push({ kind, payload: payload as Record<string, unknown> });
    if (options?.labelStatus)
      onHeaders?.(
        new Headers({ "X-Jig-Linear-Pickup-Label": options.labelStatus }),
      );
    if (options?.unreadPulls)
      onHeaders?.(new Headers({ "X-Jig-Unread-Pulls": options.unreadPulls }));
    if (options?.onChange) return await options.onChange(kind, payload);
    return appliedReply();
  }) as typeof fixture.viewer.change;
  const actions = new WorkActions(fixture.viewer, fixture.writes);
  actions.update(fixture.state, row);
  const confirm = async () => {
    press(actions.root, "Dispatch");
    await until(() => !!find(actions.root, "Confirm dispatch"));
    press(actions.root, "Confirm dispatch");
  };
  const reload = (locks = sharedLocks()) => {
    const writes = new PersonalWrites(fixture.viewer, fixture.vault, {
      address: () => ({ protocol: "https:", hostname: "relay.example" }),
      phone: () => true,
      present: () => true,
      locks,
      storage: fixture.storage,
    });
    writes.bind(hello);
    const panel = new WorkActions(fixture.viewer, writes);
    panel.update(fixture.state, row);
    return { writes, panel };
  };
  return { fixture, actions, calls, confirm, reload };
}

test("hosted Dispatch is hidden where the viewer only reads the repository", async () => {
  const { fixture, actions } = await openHosted();
  try {
    expect(find(actions.root, "Dispatch")?.disabled).toBe(false);
    actions.update(
      fixture.set({
        authority: {
          ...hello,
          githubPickupLabel: "jig:hub-pickup",
          repositories: [REPO, "example/other"],
          operateRepositories: ["example/other"],
        },
      }),
      hostedRow,
    );
    expect(find(actions.root, "Dispatch")).toBeUndefined();
  } finally {
    actions.dispose();
  }
});

test.each([
  {
    outcome: "a lost dispatch reply",
    action: "Repeat the same dispatch",
    status: "Dispatch outcome unknown",
    onChange: async () => {
      throw new TypeError("connection lost");
    },
  },
  {
    outcome: "a failed pickup label",
    action: "Add label jig:hub-pickup",
    status: "Dispatched by Jig",
    onChange: async () => appliedReply(),
  },
  {
    outcome: "an uncertain pickup label",
    action: "Check GitHub",
    status: "Dispatched by Jig",
    onChange: async () => appliedReply(),
  },
])(
  "hosted recovery follows the repository grant after $outcome",
  async ({ action, status, onChange }) => {
    const { fixture, actions, confirm } = await openHosted({ onChange });
    fixture.github.onWrite = () =>
      action === "Check GitHub"
        ? Promise.reject(new TypeError("connection lost"))
        : Response.json({}, { status: 403 });
    try {
      await confirm();
      await until(() => !!find(actions.root, action));
      const authority = { ...hello, githubPickupLabel: "jig:hub-pickup" };
      actions.update(
        fixture.set({
          authority: {
            ...authority,
            repositories: [REPO, "example/other"],
            operateRepositories: ["example/other"],
          },
        }),
        hostedRow,
      );
      expect(actions.root.textContent).toContain(status);
      expect(find(actions.root, action)).toBeUndefined();
      actions.update(fixture.set({ authority }), hostedRow);
      expect(find(actions.root, action)?.disabled).toBe(false);
    } finally {
      actions.dispose();
    }
  },
);

test("hosted Dispatch sends work.dispatch to the Hub first, then adds jig:hub-pickup on GitHub", async () => {
  const order: string[] = [];
  const { fixture, actions, calls, confirm } = await openHosted({
    onChange: async (kind) => {
      order.push(`hub:${kind}`);
      return appliedReply();
    },
  });
  fixture.github.onWrite = () => {
    order.push("github:label");
    return Response.json([{ name: "jig:hub-pickup" }], { status: 201 });
  };

  await confirm();
  await until(
    () =>
      !!actions.root.textContent?.includes("Dispatched by Jig") &&
      fixture.github.writes.length === 1,
  );

  expect(order).toEqual(["hub:work.dispatch", "github:label"]);
  expect(calls).toMatchObject([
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

for (const [outcome, issueLabels] of [
  ["dispatched", ["jig:hub-pickup"]],
  ["not labelled", []],
] as const)
  test(`a dispatch past an unread pull request says so once it is ${outcome}`, async () => {
    const unreadPulls = "The Hub could not read example/sample#7.";
    const { fixture, actions, confirm } = await openHosted({
      row: { ...hostedRow, issueLabels: [...issueLabels] },
      unreadPulls,
    });
    fixture.github.onWrite = () => new Response("", { status: 500 });
    await confirm();
    await until(
      () => !!actions.root.textContent?.includes("Dispatched by Jig"),
    );
    expect(actions.root.textContent).toContain(unreadPulls);
  });

test("an issue that has the pickup label and never started is dispatched once, and GitHub is not written", async () => {
  const labelled = { ...hostedRow, issueLabels: ["jig:hub-pickup"] };
  const { fixture, actions, calls, confirm } = await openHosted({
    row: labelled,
  });
  await confirm();
  await until(() => !!actions.root.textContent?.includes("Dispatched by Jig"));
  expect(calls.map(({ kind }) => kind)).toEqual(["work.dispatch"]);
  expect(fixture.github.writes).toEqual([]);
  expect(find(actions.root, "Dispatch")).toBeUndefined();

  // Once the Hub acted on the label, there is nothing left to dispatch.
  for (const state of ["queued", "running"] as const) {
    const acted = await openHosted({ row: { ...labelled, state } });
    expect(find(acted.actions.root, "Dispatch")).toBeUndefined();
  }
});

test("a pickup label that differs only in case is the same label to GitHub", async () => {
  // A fresh Hub row showing the label in another case needs no label write.
  const row = { ...hostedRow, issueLabels: ["JIG:HUB-PICKUP"] };
  const { fixture } = await openHosted();
  fixture.hub.row = row;
  const prepared = await fixture.writes.prepareDispatch(hostedRow, signal);
  expect(prepared.write).toBe("Dispatch through Jig");

  // GitHub's own label list is read without regard to case too: nothing is written twice.
  const again = await openHosted();
  again.fixture.github.labels.push("JIG:HUB-PICKUP");
  await again.confirm();
  await until(
    () =>
      again.fixture.writes.outcome(
        again.fixture.writes.dispatchSubject(hostedRow),
      )?.state === "sent",
  );
  expect(again.calls).toHaveLength(1);
  expect(again.fixture.github.writes).toEqual([]);
});

test("the Hub's fresh row decides whether the pickup label is still to be added", async () => {
  const labelled = { ...hostedRow, issueLabels: ["jig:hub-pickup"] };
  // The label went after the page listed the issue, under the same revision.
  const gone = await openHosted({ row: labelled });
  gone.fixture.hub.row = hostedRow;
  const readded = await gone.fixture.writes.prepareDispatch(labelled, signal);
  expect(readded.write).toContain("then add label jig:hub-pickup");
  await gone.fixture.writes.send(readded, signal);
  expect(gone.calls).toHaveLength(1);
  expect(gone.fixture.github.labels).toContain("jig:hub-pickup");

  // It came after the page listed the issue.
  const came = await openHosted();
  came.fixture.hub.row = labelled;
  const kept = await came.fixture.writes.prepareDispatch(hostedRow, signal);
  expect(kept.write).toBe("Dispatch through Jig");

  // It went between the review and the confirmation.
  came.fixture.hub.row = hostedRow;
  await expect(came.fixture.writes.send(kept, signal)).rejects.toThrow(
    "What you confirmed has changed",
  );
  expect(came.calls).toEqual([]);
  expect(came.fixture.github.writes).toEqual([]);
});

test("a Hub refusal (hold, open blocker, no grant, quarantine) shows its reason in Work and sends no label", async () => {
  const cases: [code: string, expectedText: string][] = [
    ["work-stopped", "hold"],
    ["effect-forbidden", "dependency"],
    ["outside-scope", "access"],
    ["quarantine-active", "recovering"],
    ["exclusivity-held", "already"],
    ["hub-busy", "press again in a moment"],
  ];
  for (const [code, expectedText] of cases) {
    const { fixture, actions, confirm } = await openHosted({
      onChange: async () => {
        throw new ViewerRefusal(code);
      },
    });
    await confirm();
    await until(() =>
      (actions.root.textContent ?? "").toLowerCase().includes(expectedText),
    );
    expect(fixture.github.writes).toEqual([]);
  }
});

test("dispatch rereads work that the active roster leaves outside", async () => {
  const { fixture } = await openHosted();
  const view = fixture.state.view;
  if (!view) throw new Error("Missing test view");
  fixture.set({ view: { ...view, activeWork: true, rows: new Map() } });
  let calls = 0;
  Object.defineProperty(fixture.viewer, "show", {
    value: async () => {
      calls += 1;
      return { row: fixture.hub.row };
    },
  });
  await expect(
    fixture.writes.prepareDispatch(hostedRow, signal),
  ).resolves.toMatchObject({ row: hostedRow });
  expect(calls).toBe(2);
  fixture.hub.row = {
    ...hostedRow,
    evidenceRevision: hostedRow.evidenceRevision + 1,
  };
  await expect(
    fixture.writes.prepareDispatch(hostedRow, signal),
  ).rejects.toThrow("The issue changed");
});

test("if the label write fails after Hub dispatch, Work says so, survives reload, and adds the label without re-dispatching", async () => {
  const { fixture, actions, calls, confirm, reload } = await openHosted();
  fixture.github.onWrite = () => new Response("", { status: 403 });

  await confirm();
  await until(() => !!find(actions.root, "Add label jig:hub-pickup"));
  expect(actions.root.textContent).toContain("Dispatched by Jig");
  expect(calls).toHaveLength(1);

  // Unlabelled outcome blocks starting a new dispatch with a fresh key.
  await expect(
    fixture.writes.prepareDispatch(hostedRow, signal),
  ).rejects.toThrow("Already dispatched");

  // Reloading keeps the unlabelled state and Add label action without re-dispatching.
  const next = reload();
  expect(find(next.panel.root, "Add label jig:hub-pickup")).toBeDefined();
  fixture.github.onWrite = undefined;
  fixture.github.labels.length = 0;
  press(next.panel.root, "Add label jig:hub-pickup");
  await until(() => fixture.github.labels.includes("jig:hub-pickup"));
  expect(calls).toHaveLength(1);
});

test("an uncertain label write hides Add label, offers Check GitHub only, and survives reload", async () => {
  const { fixture, actions, calls, confirm, reload } = await openHosted();
  fixture.github.onWrite = () => Promise.reject(new TypeError("network drop"));

  await confirm();
  await until(() => !!find(actions.root, "Check GitHub"));
  expect(find(actions.root, "Add label jig:hub-pickup")).toBeUndefined();

  // Calling addPickupLabel directly is also refused/no-op while uncertain.
  await fixture.writes.addPickupLabel(
    fixture.writes.dispatchSubject(hostedRow),
  );
  expect(fixture.github.writes).toHaveLength(1);

  // Reload preserves uncertain label state (Check GitHub only, no Add label).
  const next = reload();
  expect(find(next.panel.root, "Check GitHub")).toBeDefined();
  expect(find(next.panel.root, "Add label jig:hub-pickup")).toBeUndefined();
  fixture.github.labels.push("jig:hub-pickup");
  press(next.panel.root, "Check GitHub");
  await until(
    () =>
      next.writes.outcome(next.writes.dispatchSubject(hostedRow))?.state ===
      "sent",
  );
  expect(calls).toHaveLength(1);
});

test("Check GitHub finds a pickup label that differs only in case", async () => {
  const { fixture, actions, confirm, reload } = await openHosted();
  fixture.github.onWrite = () => Promise.reject(new TypeError("network drop"));

  await confirm();
  await until(() => !!find(actions.root, "Check GitHub"));
  const next = reload();
  fixture.github.labels.length = 0;
  fixture.github.labels.push("JIG:HUB-PICKUP");
  press(next.panel.root, "Check GitHub");
  await until(
    () =>
      next.writes.outcome(next.writes.dispatchSubject(hostedRow))?.state ===
      "sent",
  );
  expect(fixture.github.writes).toHaveLength(1);
});

test("a lost Hub reply survives reload with its idempotency key, blocks new keys, and replays the same key", async () => {
  let dropReply = true;
  const { fixture, actions, calls, confirm, reload } = await openHosted({
    onChange: async () => {
      if (dropReply) throw new TypeError("connection lost");
      return appliedReply();
    },
  });

  await confirm();
  await until(() => !!find(actions.root, "Repeat the same dispatch"));
  expect(calls).toHaveLength(1);
  const firstKey = calls[0]?.payload.idempotencyKey;

  // Starting a fresh dispatch while hub-unknown is blocked.
  await expect(
    fixture.writes.prepareDispatch(hostedRow, signal),
  ).rejects.toThrow("earlier Jig dispatch");

  // Reloading restores hub-unknown with the exact same idempotencyKey & revision.
  const next = reload();
  expect(find(next.panel.root, "Repeat the same dispatch")).toBeDefined();

  // A pre-replay refusal (e.g. csrf-failed or outside-scope) must preserve hub-unknown
  // and its recovery key rather than allowing a new dispatch with a fresh key.
  const subject = next.writes.dispatchSubject(hostedRow);
  const originalChange = fixture.viewer.change;
  fixture.viewer.change = (async (kind: string, payload: unknown) => {
    calls.push({ kind, payload: payload as Record<string, unknown> });
    throw new ViewerRefusal("csrf-failed");
  }) as typeof fixture.viewer.change;
  await expect(next.writes.retryHubDispatch(subject, signal)).rejects.toThrow(
    "session check",
  );
  expect(next.writes.outcome(subject)).toMatchObject({
    state: "hub-unknown",
    idempotencyKey: firstKey,
  });
  await expect(next.writes.prepareDispatch(hostedRow, signal)).rejects.toThrow(
    "earlier Jig dispatch",
  );

  // Once the session is valid again, repeating still sends the exact original key.
  fixture.viewer.change = originalChange;
  dropReply = false;
  press(next.panel.root, "Repeat the same dispatch");
  await until(() => fixture.github.labels.includes("jig:hub-pickup"));
  expect(calls).toHaveLength(3);
  expect(calls[2]?.payload).toEqual({
    workId: hostedRow.workId,
    expectedEvidenceRevision: 12,
    idempotencyKey: firstKey,
    attempt: null,
  });
  expect(calls[2]?.payload).toEqual(calls[0]?.payload ?? {});
});

test("confirming after the pickup label or sender changed refuses without dispatching", async () => {
  const { fixture, calls } = await openHosted();
  const prepared = await fixture.writes.prepareDispatch(hostedRow, signal);
  // Label changes before Confirm finishes.
  fixture.set({
    authority: { ...hello, githubPickupLabel: "jig:other-pickup" },
  });
  await expect(fixture.writes.send(prepared, signal)).rejects.toThrow(
    "What you confirmed has changed",
  );
  expect(calls).toHaveLength(0);
  expect(fixture.github.writes).toHaveLength(0);
});

test("double click and two competing tabs send one Hub dispatch", async () => {
  let releaseHub!: () => void;
  const hubGate = new Promise<void>((resolve) => {
    releaseHub = resolve;
  });
  const locks = sharedLocks();
  const { fixture, actions, calls, reload } = await openHosted({
    locks,
    onChange: async () => {
      await hubGate;
      return appliedReply();
    },
  });

  // Both tabs prepare before either confirms (real concurrent race).
  const tab2 = reload(locks);
  const tab2Prepared = await tab2.writes.prepareDispatch(hostedRow, signal);

  // Tab 1 prepares and double-clicks Confirm while Hub call is in flight.
  press(actions.root, "Dispatch");
  await until(() => !!find(actions.root, "Confirm dispatch"));
  const confirmButton = find(actions.root, "Confirm dispatch");
  confirmButton?.click();
  confirmButton?.click();
  await until(() => calls.length === 1);

  // Tab 2 clicks Confirm while Tab 1 holds the lock -> refused by lock.
  await expect(tab2.writes.send(tab2Prepared, signal)).rejects.toThrow(
    "Another tab is sending",
  );

  releaseHub();
  await until(() => fixture.github.labels.includes("jig:hub-pickup"));
  expect(calls).toHaveLength(1);
});

test("Dispatch button is hidden (never disabled) when the person lacks work.operate or the item cannot be dispatched", async () => {
  const { fixture, actions } = await openHosted();

  // Missing work.operate -> no Dispatch button
  fixture.set({
    authority: {
      ...hello,
      capabilities: ["work.read"],
      githubPickupLabel: "jig:hub-pickup",
    },
  });
  actions.update(fixture.state, hostedRow);
  expect(find(actions.root, "Dispatch")).toBeUndefined();

  fixture.set({
    authority: { ...hello, githubPickupLabel: "jig:hub-pickup" },
  });

  // Non-dispatchable states -> no Dispatch button
  for (const row of [
    { ...hostedRow, state: "running" as const },
    { ...hostedRow, state: "queued" as const },
    { ...hostedRow, state: "closed" as const },
    { ...hostedRow, prNumber: 9, state: "waiting" as const },
    { ...hostedRow, prNumber: 9, state: "stopped" as const },
    {
      ...hostedRow,
      state: "stopped" as const,
      driveState: "driving" as const,
    },
    {
      ...hostedRow,
      state: "running" as const,
      driveState: "held" as const,
    },
  ]) {
    fixture.rows(row);
    actions.update(fixture.state, row);
    expect(find(actions.root, "Dispatch")).toBeUndefined();
    const panel = actions.root.querySelector<HTMLElement>(".send-panel");
    expect(panel?.hidden).toBe(true);
    expect(panel?.textContent).toBe("");
  }

  // Held or stopped unstarted rows -> recovery guidance shown, no Dispatch button
  for (const row of [
    { ...hostedRow, state: "stopped" as const },
    { ...hostedRow, driveState: "held" as const },
    { ...hostedRow, driveState: "stopped" as const },
    { ...hostedRow, blockerKinds: ["hold" as const] },
  ]) {
    fixture.rows(row);
    actions.update(fixture.state, row);
    expect(find(actions.root, "Dispatch")).toBeUndefined();
    const panel = actions.root.querySelector<HTMLElement>(".send-panel");
    expect(panel?.hidden).toBe(false);
    const text = panel?.textContent ?? "";
    expect(text).toContain("In Work, use Release a hold or stop");
    expect(text).toContain("release a related or wider control at its source");
    expect(text).toContain("invalid hold-label policy");
    expect(text).toContain("Only a person can release a stop.");
    expect(text).toContain("Then choose Dispatch again.");
  }

  // Open blocker -> reason shown, no Dispatch button
  const blockerRef = {
    trackerInstanceId: "github.com",
    namespace: "1001",
    issueId: "4",
    issueKey: "4",
  };
  const blocked = { ...hostedRow, blockedBy: [blockerRef] };
  fixture.rows(blocked, {
    workId: "issue:github.com:1001:4",
    repoId: REPO,
    issueKey: "4",
    issueRef: blockerRef,
    state: "waiting",
    evidenceRevision: 1,
    updatedAtMs: NOW,
  });
  actions.update(fixture.state, blocked);
  expect(find(actions.root, "Dispatch")).toBeUndefined();
  expect(actions.root.textContent).toContain("Blocked by 4.");

  // Quarantine -> reason shown, no Dispatch button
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
    "recovering",
  );

  // Ready waiting issue -> enabled Dispatch button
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

test("hosted Dispatch works without an unlocked browser GitHub token and survives reload", async () => {
  const { fixture, actions, calls, confirm, reload } = await openHosted();
  fixture.vault.lock();

  await confirm();
  await until(() => !!find(actions.root, "Unlock to send"));
  expect(calls).toHaveLength(1);
  expect(actions.root.textContent).toContain("Dispatched by Jig");
  expect(actions.root.textContent).toContain("jig:hub-pickup");
  expect(fixture.github.writes).toEqual([]);

  // Reloading while locked still shows Dispatched by the Hub and Unlock to send.
  const next = reload();
  expect(next.panel.root.textContent).toContain("Dispatched by Jig");
  expect(find(next.panel.root, "Unlock to send")).toBeDefined();
});

const linearId = "b00757f0-2480-4491-93dc-902ada43d811";
const linearRow = {
  ...hostedRow,
  workflowState: "backlogged" as const,
  assignee: null,
  issueKey: "ENG-42",
  workId: `issue:workspace:team:${linearId}`,
  issueRef: {
    trackerInstanceId: "workspace",
    namespace: "team",
    issueId: linearId,
    issueKey: "ENG-42",
  },
};

test.each(["confirmed", "unconfirmed"])(
  "Linear Dispatch uses the Hub without a personal token (%s)",
  async (labelStatus) => {
    const row = linearRow;
    const { fixture, actions, calls, confirm, reload } = await openHosted({
      row,
      labelStatus,
    });
    try {
      await confirm();
      await until(
        () =>
          !!fixture.writes.outcome(fixture.writes.dispatchSubject(row)) &&
          actions.root.textContent.includes(
            labelStatus === "confirmed"
              ? "Linear pickup label confirmed"
              : "could not confirm the Linear pickup label",
          ),
      );
      expect(calls).toMatchObject([
        { kind: "work.dispatch", payload: { workId: row.workId } },
      ]);
      expect(find(actions.root, "Check GitHub")).toBeUndefined();
      if (labelStatus === "unconfirmed") {
        const { panel } = reload();
        expect(panel.root.textContent).toContain(
          "could not confirm the Linear pickup label",
        );
        panel.dispose();
      }
    } finally {
      actions.dispose();
    }
  },
);

test.each([
  ["effect-forbidden", "still in Linear’s Triage"],
  ["exclusivity-held", "assigned to it in Linear"],
  [
    "work-stopped",
    "In Work, use Release a hold or stop, or release a related or wider control at its source",
  ],
  ["attempt-closed", "closed or already completed"],
])("a Linear dispatch refused with %s says why", async (code, reason) => {
  const { fixture, actions, confirm } = await openHosted({ row: linearRow });
  fixture.viewer.change = () => Promise.reject(new ViewerRefusal(code));
  try {
    await confirm();
    await until(() => actions.root.textContent.includes(reason));
    expect(actions.root.textContent).toContain(reason);
  } finally {
    actions.dispose();
  }
});

const thirdRow = {
  ...linearRow,
  workId: "issue:fake.site:10000:10042",
  issueKey: "PROJ-42",
  issueRef: {
    trackerInstanceId: "fake.site",
    namespace: "10000",
    issueId: "10042",
    issueKey: "PROJ-42",
  },
};

test.each([
  ["PROJ-42", "10042"],
  ["ABC", "abc"],
])(
  "issue %s of a source that allows other IDs than UUIDs is dispatched through the Hub alone",
  async (issueKey, issueId) => {
    const row = {
      ...thirdRow,
      issueKey,
      workId: `issue:fake.site:10000:${issueId}`,
      issueRef: { ...thirdRow.issueRef, issueId, issueKey },
    };
    const { fixture, actions, calls, confirm } = await openHosted({ row });
    try {
      const prepared = await fixture.writes.prepareDispatch(row, signal);
      expect(prepared).toMatchObject({
        target: `${issueKey} · ${row.repoId}`,
        write: "Dispatch through Jig",
      });
      await confirm();
      await until(() => actions.root.textContent.includes("Dispatched by Jig"));
      expect(calls).toMatchObject([
        { kind: "work.dispatch", payload: { workId: row.workId } },
      ]);
      expect(actions.root.textContent).not.toContain("Linear");
      expect(fixture.github.writes).toEqual([]);
    } finally {
      actions.dispose();
    }
  },
);

test("a Linear issue without a UUID, and one of an unknown source, is not dispatched", () => {
  expect(hubDispatchIssue(linearRow)).toBe(true);
  expect(hubDispatchIssue(thirdRow)).toBe(true);
  for (const trackerInstanceId of ["workspace", "linear.app"])
    expect(
      hubDispatchIssue({
        workId: `issue:${trackerInstanceId}:10000:10042`,
        issueRef: { ...thirdRow.issueRef, trackerInstanceId },
      }),
    ).toBe(false);
  // Nor does its number pass for that of a GitHub issue.
  const like = { namespace: REPO, issueId: "I_5", issueKey: "5" };
  for (const [trackerInstanceId, found] of [
    ["github.com", true],
    ["linear.app", false],
    ["fake.site", false],
  ] as const)
    expect(issuePlace({ ...like, trackerInstanceId }) !== undefined).toBe(
      found,
    );
  // The row's work must be the issue it names.
  expect(
    hubDispatchIssue({ ...thirdRow, workId: "issue:fake.site:10000:7" }),
  ).toBe(false);
});

test("a dispatch names the newest attempt the row showed, or that it showed none", async () => {
  for (const [row, attempt] of [
    [hostedRow, null],
    [{ ...hostedRow, attempt: 3 }, 3],
  ] as const) {
    const { actions, calls, confirm } = await openHosted({ row });
    await confirm();
    await until(
      () => !!actions.root.textContent?.includes("Dispatched by Jig"),
    );
    expect(calls.map(({ payload }) => payload.attempt)).toEqual([attempt]);
  }
});

test("a fresh read that shows another attempt refuses before anything is sent", async () => {
  const { fixture, calls } = await openHosted();
  const prepared = await fixture.writes.prepareDispatch(hostedRow, signal);
  fixture.hub.row = { ...hostedRow, attempt: 1 };
  await expect(fixture.writes.send(prepared, signal)).rejects.toThrow(
    "Review it",
  );
  expect(calls).toHaveLength(0);
});

test("a Hub that refuses a dispatch on an attempt it did not show asks the person to look again", async () => {
  const { fixture, actions, confirm } = await openHosted({
    onChange: async () => {
      throw new ViewerRefusal("stale-revision");
    },
  });
  await confirm();
  await until(() =>
    (actions.root.textContent ?? "").includes("an attempt started or ended"),
  );
  expect(actions.root.textContent).toContain("Review it again.");
  expect(fixture.github.writes).toEqual([]);
});

test("an older Hub that takes no attempt gets the same dispatch without it", async () => {
  const { actions, calls, confirm } = await openHosted({
    onChange: async (_kind, payload) => {
      if ("attempt" in (payload as object))
        throw new ViewerRefusal("invalid-request");
      return appliedReply();
    },
  });
  await confirm();
  await until(() => !!actions.root.textContent?.includes("Dispatched by Jig"));
  const [named, plain] = calls.map(({ payload }) => payload);
  expect(named).toMatchObject({ attempt: null });
  const { attempt: _attempt, ...rest } = named ?? {};
  expect(plain).toEqual(rest);
});

test("a dispatch kept by an older page is repeated as it was sent, without an attempt", async () => {
  const sent: Record<string, unknown>[] = [];
  const viewer = {
    change: async (_kind: string, payload: Record<string, unknown>) => {
      sent.push(payload);
      return appliedReply();
    },
  } as unknown as Parameters<typeof runHubDispatch>[0];
  const kept = (hosted: Record<string, unknown>) =>
    readDispatchRecovery({
      subject: "s",
      sender: { login: "", dispatchTo: "", revision: "" },
      target: "t",
      place: { repo: "o/r", number: 5, id: "5", pull: false },
      hosted: {
        phase: "pending",
        workId: hostedRow.workId,
        evidenceRevision: 12,
        idempotencyKey: "k",
        ...hosted,
      },
    });
  for (const [hosted, attempt] of [
    [{}, undefined],
    [{ attempt: null }, null],
    [{ attempt: 2 }, 2],
  ] as const) {
    const recovery = kept(hosted);
    if (!recovery) throw new Error("the kept dispatch was not read");
    const { row } = restoredDispatchFields(recovery);
    expect(await runHubDispatch(viewer, row, "k", signal)).toEqual({
      ok: true,
    });
    expect(sent.at(-1)?.attempt).toBe(attempt);
    expect("attempt" in (sent.at(-1) ?? {})).toBe(attempt !== undefined);
  }
  expect(kept({ attempt: 0 })).toBeUndefined();
});

test("a hub that kept the key without an attempt answers the repeat, and no other refusal is sent again", async () => {
  for (const [code, sends] of [
    ["key-reused", 2],
    ["stale-revision", 1],
    ["exclusivity-held", 1],
  ] as const) {
    const sent: Record<string, unknown>[] = [];
    const viewer = {
      change: async (_kind: string, payload: Record<string, unknown>) => {
        sent.push(payload);
        if ("attempt" in payload) throw new ViewerRefusal(code);
        return appliedReply();
      },
    } as unknown as Parameters<typeof runHubDispatch>[0];
    const step = await runHubDispatch(viewer, hostedRow, "kept", signal);
    expect(step.ok).toBe(sends === 2);
    expect(sent).toHaveLength(sends);
    expect(sent[0]).toEqual({
      workId: hostedRow.workId,
      expectedEvidenceRevision: 12,
      idempotencyKey: "kept",
      attempt: null,
    });
    if (sends === 2) {
      const { attempt: _attempt, ...plain } = sent[0] ?? {};
      expect(sent[1]).toEqual(plain);
    }
  }
});
