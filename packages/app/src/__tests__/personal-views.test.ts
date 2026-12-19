import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { CommandTokens } from "../command-tokens.ts";
import { HubActions } from "../hub-actions.ts";
import { InboxView } from "../inbox-view.ts";
import { ViewerError } from "../protocol.ts";
import { WorkActions } from "../work-actions.ts";
import { WorkList } from "../work-list.ts";
import { NOW, scope, snapshot } from "./fixtures.ts";
import { done, issue, question, writesFixture } from "./personal-fixtures.ts";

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

async function openQuestion() {
  const fixture = await writesFixture();
  const view = new InboxView(fixture.state, fixture.writes);
  const refresh = () => view.update(fixture.state, question.inboxId);
  fixture.writes.subscribe(refresh);
  fixture.vault.subscribe(refresh);
  refresh();
  const choose = (id: string) => {
    const option = view.detail.querySelector<HTMLInputElement>(
      `input[value="${id}"]`,
    );
    if (!option) throw new Error("Option unavailable");
    option.checked = true;
    option.dispatchEvent(new window.Event("change") as unknown as Event);
  };
  return { ...fixture, fixture, view, refresh, choose };
}

test("a question needs an explicit choice, a preview and a confirmation", async () => {
  const { view, choose, github } = await openQuestion();
  const options = [...view.detail.querySelectorAll("input[type=radio]")];
  expect(options.map((option) => option.getAttribute("value"))).toEqual([
    "no",
    "yes",
  ]);
  expect(options.some((option) => (option as HTMLInputElement).checked)).toBe(
    false,
  );
  expect(find(view.detail, "Preview answer")?.disabled).toBe(true);
  choose("yes");
  press(view.detail, "Preview answer");
  await until(() => !!find(view.detail, "Send as Person"));
  expect(view.detail.querySelector("pre")?.textContent).toStartWith(
    "answer scope: choose Include [16b74bb8ddf6]",
  );
  expect(github.writes).toEqual([]);
  press(view.detail, "Send as Person");
  await until(() => !!view.detail.textContent?.includes("Accepted by GitHub"));
  expect(view.detail.textContent).toContain("has not reported what it did");
  expect(github.writes).toHaveLength(1);
});

test("editing, locking or reframing withdraws a shown confirmation", async () => {
  const { view, choose, refresh, vault, fixture } = await openQuestion();
  const confirm = async () => {
    press(view.detail, "Preview answer");
    await until(() => !!find(view.detail, "Send as Person"));
  };
  choose("yes");
  await confirm();
  choose("no");
  expect(find(view.detail, "Send as Person")).toBeUndefined();
  await confirm();
  view.dispose();
  refresh();
  expect(find(view.detail, "Send as Person")).toBeUndefined();
  await confirm();
  vault.lock();
  expect(find(view.detail, "Send as Person")).toBeUndefined();
  expect(find(view.detail, "Unlock to send")).toBeDefined();
  press(view.detail, "Unlock to send");
  await until(() => vault.state.status === "open");
  await confirm();
  const { view: seen } = fixture.state;
  if (!seen) throw new Error("Missing view");
  const inbox = new Map([
    [question.inboxId, { ...question, summary: "Reframed" }],
  ]);
  fixture.set({ view: { ...seen, inbox } });
  refresh();
  expect(find(view.detail, "Send as Person")).toBeUndefined();
  expect(view.detail.textContent).toContain("The question changed");
});

test("an answered question that leaves the Inbox is not shown as acted on", async () => {
  const { view, choose, refresh, fixture } = await openQuestion();
  choose("no");
  press(view.detail, "Preview answer");
  await until(() => !!find(view.detail, "Send as Person"));
  press(view.detail, "Send as Person");
  await until(() => !!view.detail.textContent?.includes("Accepted by GitHub"));
  const { view: seen } = fixture.state;
  if (seen) fixture.set({ view: { ...seen, inbox: new Map() } });
  refresh();
  expect(view.root.textContent).toContain("Answered here · 1");
  expect(view.detail.textContent).toContain("no longer lists this question");
  expect(view.detail.textContent).toContain("has not reported what it did");
});

test("Work offers dispatch on a ready issue and names what blocks another", async () => {
  const fixture = await writesFixture();
  const blocked = {
    ...issue,
    workId: "w6",
    title: "Blocked issue",
    blockedBy: [{ ...issue.issueRef, issueId: "I_7", issueKey: "7" }],
  } as typeof issue;
  fixture.rows(done, issue, blocked);
  fixture.viewer.list = async () => ({
    ...scope,
    items: [issue, blocked],
    page: snapshot.page,
  });
  const list = new WorkList(fixture.viewer, "work", () => undefined);
  try {
    await until(() => !!list.root.textContent?.includes("Blocked by 7."));
    const open = [...list.root.querySelectorAll("a")].filter(
      ({ textContent }) => textContent === "Dispatch",
    );
    expect(open.map((item) => item.getAttribute("href"))).toEqual(["#work/w5"]);
    expect(find(list.root, "Dispatch")?.disabled).toBe(true);
  } finally {
    list.dispose();
  }
  const actions = new WorkActions(fixture.viewer, fixture.writes);
  actions.update(fixture.state, blocked);
  expect(find(actions.root, "Dispatch")?.disabled).toBe(true);
  actions.update(fixture.state, issue);
  press(actions.root, "Dispatch");
  await until(() => !!find(actions.root, "Send as Person"));
  fixture.rows(done, blocked);
  actions.update(fixture.state, undefined);
  expect(find(actions.root, "Send as Person")).toBeUndefined();
});

function submit(root: HTMLElement) {
  const form = root.querySelector("form");
  form?.dispatchEvent(
    new window.Event("submit", { cancelable: true }) as unknown as Event,
  );
}

test("a lost reply repeats the same Hub request rather than asking twice", async () => {
  const fixture = await writesFixture();
  const { viewer } = fixture;
  const sent: unknown[] = [];
  let answer = () => Promise.reject<never>(new TypeError("connection lost"));
  const reply = {
    ...scope,
    requestId: "req-1",
    requestRevision: 1,
    state: "recorded",
    recordedAtMs: NOW,
  };
  Object.defineProperties(viewer, {
    change: {
      value: (_kind: string, payload: unknown) => {
        sent.push(payload);
        return answer();
      },
    },
    request: { value: async () => ({ ...reply, state: "applied" }) },
  });
  const actions = new HubActions(viewer);
  actions.update(fixture.state, issue);
  submit(actions.root);
  expect(sent).toEqual([]);
  const reason = actions.root.querySelector("input");
  if (!reason) throw new Error("Reason unavailable");
  reason.value = "Waiting for the release";
  submit(actions.root);
  await until(() => !!find(actions.root, "Repeat the same request"));
  expect(find(actions.root, "Ask the Hub")?.disabled).toBe(true);
  answer = () => Promise.resolve(reply) as Promise<never>;
  press(actions.root, "Repeat the same request");
  await until(() => !!find(actions.root, "Check outcome"));
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
  expect(sent[0]).toMatchObject({
    workId: issue.workId,
    expectedEvidenceRevision: issue.evidenceRevision,
    reason: "Waiting for the release",
  });
  actions.update(fixture.set({}), issue);
  await until(() => !!actions.root.textContent?.includes("Hold: applied."));
});

test("a Hub token lost in transit is found and revoked, never issued again", async () => {
  const fixture = await writesFixture();
  const { viewer } = fixture;
  const tokenId = "ab".repeat(16);
  const sent: { kind: string; payload: Record<string, unknown> }[] = [];
  const items: Record<string, unknown>[] = [];
  let refused = false;
  Object.defineProperties(viewer, {
    tokens: {
      value: async () => ({
        items: [...items],
        page: snapshot.page,
        serverTimeMs: NOW,
      }),
    },
    change: {
      value: async (kind: string, payload: Record<string, unknown>) => {
        sent.push({ kind, payload });
        if (refused) throw new ViewerError("outside-scope");
        if (kind === "viewer.token.revoke") {
          items.length = 0;
          return {};
        }
        items.push({ ...payload, tokenId, revokedAtMs: null });
        throw new DOMException("", "TimeoutError");
      },
    },
  });
  const tokens = new CommandTokens(viewer);
  tokens.update(fixture.state);
  await until(
    () => !!tokens.root.textContent?.includes("No active Hub tokens"),
  );
  submit(tokens.root);
  await until(() => !!tokens.root.textContent?.includes("answer was lost"));
  expect(sent.map(({ kind }) => kind)).toEqual([
    "viewer.token.issue",
    "viewer.token.revoke",
  ]);
  expect(sent[0]?.payload.capabilities).toEqual(["work.read"]);
  expect(sent[1]?.payload.tokenId).toBe(tokenId);

  refused = true;
  submit(tokens.root);
  await until(() => !!tokens.root.textContent?.includes("outside-scope"));
  expect(sent).toHaveLength(3);
});
