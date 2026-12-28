import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { CommandTokens } from "../command-tokens.ts";
import { HubActions } from "../hub-actions.ts";
import { InboxView } from "../inbox-view.ts";
import { ViewerError, ViewerRefusal } from "../protocol.ts";
import { WorkActions } from "../work-actions.ts";
import { NOW, scope, snapshot } from "./fixtures.ts";
import {
  done,
  issue,
  locks,
  newCredential,
  question,
  writesFixture,
} from "./personal-fixtures.ts";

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
  // The recommendation first, the other options, then the person's own words.
  expect(options.map((option) => option.getAttribute("value"))).toEqual([
    "no",
    "yes",
    "in-words",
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
  expect(view.detail.textContent).toContain(
    "Waiting for Jig to report what happened next",
  );
  expect(github.writes).toHaveLength(1);
});

test("an unknown answer can be cleared after the person checks GitHub", async () => {
  const { view, choose, writes, github } = await openQuestion();
  choose("no");
  press(view.detail, "Preview answer");
  await until(() => !!find(view.detail, "Send as Person"));
  github.onWrite = () => Promise.reject(new TypeError("connection lost"));
  press(view.detail, "Send as Person");
  await until(() => !!view.detail.textContent?.includes("Outcome unknown"));
  expect(find(view.detail, "Check GitHub")).toBeDefined();
  expect(find(view.detail, "Clear this attempt")).toBeDefined();
  press(view.detail, "Clear this attempt");
  await until(() => !!find(view.detail, "Preview answer"));
  expect(writes.outcome(writes.answerSubject(question))).toBeUndefined();
});

test("the account is chosen by where the answer is written", async () => {
  const { view, choose, vault, fixture } = await openQuestion();
  vault.forget();
  await vault.add({ ...newCredential, owners: "trackers" });
  const { decision } = question;
  const { view: seen } = fixture.state;
  if (!decision || !seen) throw new Error("Missing view");
  const elsewhere = {
    ...question,
    decision: {
      ...decision,
      receiver: `pickup@${question.repoId}#5`,
      destination: {
        kind: "issue" as const,
        issueRef: {
          trackerInstanceId: "tracker",
          namespace: "trackers/shared",
          issueId: "I_5",
          issueKey: "5",
        },
      },
    },
  };
  fixture.set({ view: { ...seen, inbox: new Map([["inb-8", elsewhere]]) } });
  view.update(fixture.state, "inb-8");
  choose("no");
  expect(find(view.detail, "Preview answer")?.disabled).toBe(false);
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
  expect(view.root.textContent).toContain("Recent outcomes · 1");
  expect(view.detail.textContent).toContain("no longer lists this question");
  expect(view.detail.textContent).toContain(
    "Waiting for Jig to report what happened next",
  );
});

test("a question asked again needs an answer after the first was sent", async () => {
  const { view, choose, refresh, fixture } = await openQuestion();
  choose("no");
  press(view.detail, "Preview answer");
  await until(() => !!find(view.detail, "Send as Person"));
  press(view.detail, "Send as Person");
  await until(() => !!view.detail.textContent?.includes("Accepted by GitHub"));
  expect(view.root.textContent).toContain("Needs your answer · 0");
  const { view: seen } = fixture.state;
  const { decision } = question;
  if (!seen || !decision) throw new Error("Missing view");
  const again = {
    ...question,
    occurrenceId: "park9",
    decision: { ...decision, occurrenceId: "park9" },
  };
  fixture.set({ view: { ...seen, inbox: new Map([["inb-8", again]]) } });
  refresh();
  expect(view.root.textContent).toContain("Needs your answer · 1");
  expect(view.root.textContent).toContain("Recent outcomes · 0");
  expect(view.detail.textContent).not.toContain("Accepted by GitHub");
  choose("no");
  expect(find(view.detail, "Preview answer")?.disabled).toBe(false);
});

test("a write refused after its panel moved on still says so", async () => {
  const { view, choose, refresh, fixture, github } = await openQuestion();
  choose("no");
  press(view.detail, "Preview answer");
  await until(() => !!find(view.detail, "Send as Person"));
  github.onWrite = () => {
    fixture.set({ phase: "offline" });
    refresh();
    return new Response("", { status: 403 });
  };
  press(view.detail, "Send as Person");
  await until(() => !!view.detail.textContent?.includes("refused the token"));
  expect(view.detail.textContent).toContain("Nothing was sent");
  fixture.set({ phase: "live" });
  refresh();
  expect(view.detail.textContent).toContain("refused the token");
  expect(find(view.detail, "Preview answer")).toBeDefined();
  expect(view.detail.querySelector("fieldset")?.disabled).toBe(false);
});

test("focus stays in the panel when its button is replaced by a disabled one", async () => {
  const { view, choose } = await openQuestion();
  document.body.append(view.detail);
  choose("no");
  find(view.detail, "Preview answer")?.focus();
  press(view.detail, "Preview answer");
  expect(find(view.detail, "Checking…")?.disabled).toBe(true);
  expect(view.detail.contains(document.activeElement)).toBe(true);
  await until(() => !!find(view.detail, "Send as Person"));
  expect(view.detail.contains(document.activeElement)).toBe(true);
});

test("Work offers dispatch beside a ready issue and names what blocks another", async () => {
  const fixture = await writesFixture();
  const blocked = {
    ...issue,
    workId: "w6",
    title: "Blocked issue",
    blockedBy: [{ ...issue.issueRef, issueId: "I_7", issueKey: "7" }],
  } as typeof issue;
  fixture.rows(done, issue, blocked);
  const actions = new WorkActions(fixture.viewer, fixture.writes);
  actions.update(fixture.state, blocked);
  expect(find(actions.root, "Dispatch")).toBeUndefined();
  expect(actions.root.textContent).toContain("Blocked by 7.");
  actions.update(fixture.state, issue);
  press(actions.root, "Dispatch");
  await until(() => !!find(actions.root, "Send as Person"));
  expect(actions.root.textContent).toContain("Confirm what is sent");
  expect(find(actions.root, "Cancel")).toBeDefined();
  press(actions.root, "Send as Person");
  await until(() => !!actions.root.textContent?.includes("has the assignment"));
  expect(actions.root.textContent).not.toContain("Decision receipt");
  // Assigned and then unassigned: the old success no longer holds.
  fixture.rows(done, { ...issue, assignee: "factory" });
  actions.update(fixture.state, issue);
  fixture.github.issue.assignees.length = 0;
  const waiting = { ...issue, evidenceRevision: issue.evidenceRevision + 1 };
  fixture.hub.row = waiting;
  fixture.rows(done, waiting);
  actions.update(fixture.state, waiting);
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

test("the Reason field is described by what becomes of the text", async () => {
  const fixture = await writesFixture();
  const actions = new HubActions(fixture.viewer);
  const described = actions.root
    .querySelector("input")
    ?.getAttribute("aria-describedby");
  const note = actions.root.querySelector(`#${described}`)?.textContent;
  expect(note).toContain("Its administrator can remove the text");
  expect(note).toContain("Leave out passwords and personal details");
});

test("a lost reply repeats the same Hub request rather than asking twice", async () => {
  const fixture = await writesFixture();
  const { viewer } = fixture;
  const sent: unknown[] = [];
  let answer = () => Promise.reject<never>(new ViewerRefusal("stale-revision"));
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
  // A refusal recorded nothing, so the person may ask again at once.
  await until(() => !!actions.root.textContent?.includes("Jig refused"));
  expect(find(actions.root, "Repeat the same request")).toBeUndefined();
  expect(find(actions.root, "Ask Jig")?.disabled).toBe(false);
  sent.length = 0;
  answer = () => Promise.reject(new TypeError("connection lost"));
  submit(actions.root);
  await until(() => !!find(actions.root, "Repeat the same request"));
  expect(find(actions.root, "Ask Jig")?.disabled).toBe(true);
  // A refused repeat leaves the first request as unknown as it was.
  answer = () => Promise.reject(new ViewerRefusal("hub-busy"));
  press(actions.root, "Repeat the same request");
  await until(() => !!actions.root.textContent?.includes("hub-busy"));
  expect(actions.root.textContent).not.toContain("Jig refused");
  expect(find(actions.root, "Repeat the same request")).toBeDefined();
  answer = () => Promise.resolve(reply) as Promise<never>;
  press(actions.root, "Repeat the same request");
  await until(() => !!find(actions.root, "Check outcome"));
  expect(sent).toHaveLength(3);
  expect(sent[1]).toEqual(sent[0]);
  expect(sent[2]).toEqual(sent[0]);
  expect(sent[0]).toMatchObject({
    workId: issue.workId,
    expectedEvidenceRevision: issue.evidenceRevision,
    reason: "Waiting for the release",
  });
  // A status region that is rebuilt is read out again.
  const status = actions.root.querySelector(".hub-status p");
  actions.update(fixture.state, issue);
  expect(actions.root.querySelector(".hub-status p")).toBe(status);
  actions.update(fixture.set({}), issue);
  await until(() => !!actions.root.textContent?.includes("Hold: applied."));
});

test("a lost Hub request keeps its key and never asks twice", async () => {
  const fixture = await writesFixture();
  const sent: unknown[] = [];
  const reply = {
    ...scope,
    requestId: "req-1",
    requestRevision: 1,
    state: "recorded",
    recordedAtMs: NOW,
  };
  const answers = [
    () => Promise.reject(new TypeError("connection lost")),
    () => Promise.reject(new ViewerRefusal("stale-revision")),
    () => Promise.reject(new TypeError("connection lost")),
    () => Promise.resolve(reply),
  ];
  Object.defineProperty(fixture.viewer, "change", {
    value: (_kind: string, payload: unknown) => {
      sent.push(payload);
      return answers.shift()?.();
    },
  });
  const actions = new HubActions(fixture.viewer);
  actions.update(fixture.state, issue);
  const reason = actions.root.querySelector("input");
  if (!reason) throw new Error("Reason unavailable");
  reason.value = "Waiting for the release";
  submit(actions.root);
  await until(() => !!find(actions.root, "Repeat the same request"));
  // The Hub finds a recorded key before it compares revisions.
  press(actions.root, "Repeat the same request");
  await until(
    () => !!actions.root.textContent?.includes("the work changed since"),
  );
  expect(find(actions.root, "Repeat the same request")).toBeUndefined();
  expect(find(actions.root, "Ask Jig")?.disabled).toBe(false);
  submit(actions.root);
  await until(() => !!find(actions.root, "Repeat the same request"));
  expect(find(actions.root, "Start over")).toBeUndefined();
  expect(find(actions.root, "Ask Jig")?.disabled).toBe(true);
  press(actions.root, "Repeat the same request");
  await until(() => !!find(actions.root, "Check outcome"));
  expect(sent).toHaveLength(4);
  expect(sent[1]).toEqual(sent[0]);
  expect(sent[3]).toEqual(sent[2]);
});

test.each(["hold", "stop"])(
  "a %s says when it reaches a running attempt, before and after it is recorded",
  async (verb) => {
    const fixture = await writesFixture();
    Object.defineProperty(fixture.viewer, "change", {
      value: async () => ({
        ...scope,
        requestId: "req-1",
        requestRevision: 1,
        state: "recorded",
        recordedAtMs: NOW,
      }),
    });
    const actions = new HubActions(fixture.viewer);
    actions.update(fixture.state, issue);
    const select = actions.root.querySelector("select");
    const reason = actions.root.querySelector("input");
    if (!select || !reason) throw new Error("Request form unavailable");
    select.value = verb;
    select.dispatchEvent(new window.Event("change") as unknown as Event);
    const running =
      "goes on until its machine renews its lease or the lease ends";
    expect(actions.root.querySelector("form")?.textContent).toContain(running);
    reason.value = "Wrong approach";
    submit(actions.root);
    await until(() => !!find(actions.root, "Check outcome"));
    const status = actions.root.querySelector(".hub-status")?.textContent;
    expect(status).toContain("recorded. It blocks new work");
    expect(status).toContain(running);
  },
);

test("a Hub that is recovering is named as the reason a request fails", async () => {
  const fixture = await writesFixture();
  Object.defineProperty(fixture.viewer, "change", {
    value: () => Promise.reject(new ViewerError("recovery-paused")),
  });
  const actions = new HubActions(fixture.viewer);
  actions.update(fixture.state, issue);
  const reason = actions.root.querySelector("input");
  if (!reason) throw new Error("Reason unavailable");
  reason.value = "Waiting for the release";
  submit(actions.root);
  await until(() => !!find(actions.root, "Repeat the same request"));
  const text = actions.root.textContent;
  expect(text).toContain("Jig takes no changes while it recovers");
  expect(text).toContain("It is never recorded twice.");
  expect(text).not.toContain("did not arrive");
});

test("the Hub token access menu follows the viewer's grant", async () => {
  const { viewer, state, set } = await writesFixture();
  const tokens = new CommandTokens(viewer);
  const menu = tokens.root.querySelector<HTMLSelectElement>(
    'select:has(option[value="read"])',
  );
  if (!menu) throw new Error("Access menu unavailable");
  const authority = state.authority;
  if (!authority) throw new Error("Viewer grant unavailable");
  tokens.update(state);
  menu.value = "operate";
  tokens.update(
    set({ authority: { ...authority, capabilities: ["work.read"] } }),
  );
  expect([...menu.options].map(({ value }) => value)).toEqual(["read"]);
  expect(menu.value).toBe("read");
  tokens.update(set({ authority }));
  expect([...menu.options].map(({ value }) => value)).toEqual([
    "read",
    "operate",
  ]);
  tokens.dispose();
});

test("a Hub token lost in transit is found and revoked, never issued again", async () => {
  const fixture = await writesFixture();
  const { viewer } = fixture;
  const tokenId = "ab".repeat(16);
  const sent: { kind: string; payload: Record<string, unknown> }[] = [];
  const items: Record<string, unknown>[] = [];
  let refused = false;
  let lost = false;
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
        if (refused) throw new ViewerRefusal("outside-scope");
        if (kind === "viewer.token.revoke") {
          items.length = 0;
          return {};
        }
        if (!lost) items.push({ ...payload, tokenId, revokedAtMs: null });
        throw new DOMException("", "TimeoutError");
      },
    },
  });
  const tokens = new CommandTokens(viewer, fixture.storage, locks());
  tokens.update(fixture.state);
  await until(() => !!tokens.root.textContent?.includes("No active tokens"));
  submit(tokens.root);
  await until(() => !!tokens.root.textContent?.includes("answer was lost"));
  expect(sent.map(({ kind }) => kind)).toEqual([
    "viewer.token.issue",
    "viewer.token.revoke",
  ]);
  expect(sent[0]?.payload.capabilities).toEqual(["work.read"]);
  expect(sent[1]?.payload.tokenId).toBe(tokenId);

  // With no token found, the page does not claim that it revoked one.
  expect(tokens.root.textContent).toContain("was revoked");
  lost = true;
  submit(tokens.root);
  await until(() => !!tokens.root.textContent?.includes("did not see"));
  expect(tokens.root.textContent).not.toContain("was revoked");

  refused = true;
  submit(tokens.root);
  await until(() => !!tokens.root.textContent?.includes("outside-scope"));
  expect(sent).toHaveLength(4);
});

test("a Hub token lost while leaving the Account page is revoked next visit", async () => {
  const fixture = await writesFixture();
  const { viewer } = fixture;
  const tokenId = "cd".repeat(16);
  const sent: { kind: string; payload: Record<string, unknown> }[] = [];
  const items: Record<string, unknown>[] = [];
  Object.defineProperties(viewer, {
    tokens: {
      value: async () => ({
        items: [...items],
        page: snapshot.page,
        serverTimeMs: NOW,
      }),
    },
    change: {
      value: (
        kind: string,
        payload: Record<string, unknown>,
        signal: AbortSignal,
      ) => {
        sent.push({ kind, payload });
        if (kind === "viewer.token.revoke") {
          items.length = 0;
          return Promise.resolve({});
        }
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => {
            items.push({ ...payload, tokenId, revokedAtMs: null });
            reject(signal.reason);
          });
        });
      },
    },
  });
  const tokens = new CommandTokens(viewer, fixture.storage, locks(true));
  tokens.update(fixture.state);
  await until(() => !!tokens.root.textContent?.includes("No active tokens"));
  submit(tokens.root);
  await until(() => sent.some(({ kind }) => kind === "viewer.token.issue"));
  tokens.dispose();
  const next = new CommandTokens(viewer, fixture.storage, locks(true));
  next.update(fixture.state);
  await until(() => sent.some(({ kind }) => kind === "viewer.token.revoke"));
  await until(() => !!next.root.textContent?.includes("revoked"));
  expect(sent.map(({ kind }) => kind)).toEqual([
    "viewer.token.issue",
    "viewer.token.revoke",
  ]);
  expect(sent[1]?.payload.tokenId).toBe(tokenId);
});

test("an unresolved token issuance keeps its ID beside a newer one", async () => {
  const fixture = await writesFixture();
  const { viewer } = fixture;
  const sent: { kind: string; payload: Record<string, unknown> }[] = [];
  const items: Record<string, unknown>[] = [];
  const late = "ef".repeat(16);
  let calls = 0;
  Object.defineProperties(viewer, {
    tokens: {
      value: async () => ({
        items: [...items],
        page: snapshot.page,
        serverTimeMs: NOW,
      }),
    },
    change: {
      value: (kind: string, payload: Record<string, unknown>) => {
        sent.push({ kind, payload });
        if (kind === "viewer.token.revoke") {
          const at = items.findIndex(
            ({ tokenId }) => tokenId === payload.tokenId,
          );
          if (at >= 0) items.splice(at, 1);
          return Promise.resolve({});
        }
        calls += 1;
        if (calls === 2)
          items.push({
            ...payload,
            tokenId: "12".repeat(16),
            revokedAtMs: null,
          });
        return Promise.reject(new DOMException("", "TimeoutError"));
      },
    },
  });
  const first = new CommandTokens(viewer, fixture.storage, locks(true));
  first.update(fixture.state);
  await until(() => !!first.root.textContent?.includes("No active tokens"));
  submit(first.root);
  await until(() => calls === 1);
  await until(() => sent.length === 1);
  await until(() => first.root.textContent?.includes("did not see"));
  const firstId = sent[0]?.payload.clientCorrelationId;
  submit(first.root);
  await until(() => calls === 2);
  await until(() => sent.some(({ kind }) => kind === "viewer.token.revoke"));
  const secondRevoke = sent.find(({ kind }) => kind === "viewer.token.revoke");
  expect(secondRevoke?.payload.tokenId).toBe("12".repeat(16));
  // The first ID remains pending and revokes when its token appears later.
  items.push({
    clientCorrelationId: firstId,
    tokenId: late,
    revokedAtMs: null,
  });
  const next = new CommandTokens(viewer, fixture.storage, locks(true));
  next.update(fixture.state);
  await until(() => sent.some(({ payload }) => payload.tokenId === late));
  expect(
    sent.filter(({ kind }) => kind === "viewer.token.revoke"),
  ).toHaveLength(2);
});

test("a token still being issued in another tab is not revoked", async () => {
  const fixture = await writesFixture();
  const { viewer } = fixture;
  const sent: { kind: string; payload: Record<string, unknown> }[] = [];
  const items: Record<string, unknown>[] = [];
  const tokenId = "34".repeat(16);
  Object.defineProperties(viewer, {
    tokens: {
      value: async () => ({
        items: [...items],
        page: snapshot.page,
        serverTimeMs: NOW,
      }),
    },
    change: {
      value: (
        kind: string,
        payload: Record<string, unknown>,
        signal: AbortSignal,
      ) => {
        sent.push({ kind, payload });
        if (kind === "viewer.token.revoke") return Promise.resolve({});
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => {
            items.push({ ...payload, tokenId, revokedAtMs: null });
            reject(signal.reason);
          });
        });
      },
    },
  });
  const issuing = new CommandTokens(viewer, fixture.storage, locks(true));
  issuing.update(fixture.state);
  await until(() => !!issuing.root.textContent?.includes("No active tokens"));
  submit(issuing.root);
  await until(() => sent.some(({ kind }) => kind === "viewer.token.issue"));
  // Another tab sees the token while the issuing page still holds its lock.
  const busy = new CommandTokens(viewer, fixture.storage, locks(false));
  busy.update(fixture.state);
  await until(() => sent.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(sent.some(({ kind }) => kind === "viewer.token.revoke")).toBe(false);
  // Once the issuer is gone the next visit revokes it.
  issuing.dispose();
  const next = new CommandTokens(viewer, fixture.storage, locks(true));
  next.update(fixture.state);
  await until(() => sent.some(({ kind }) => kind === "viewer.token.revoke"));
  expect(sent.map(({ kind }) => kind)).toEqual([
    "viewer.token.issue",
    "viewer.token.revoke",
  ]);
});

test("a token issued while another tab looks for orphans is kept", async () => {
  const fixture = await writesFixture();
  const { viewer } = fixture;
  const sent: string[] = [];
  const items: Record<string, unknown>[] = [];
  const answer = Promise.withResolvers<void>();
  const listed = Promise.withResolvers<void>();
  Object.defineProperties(viewer, {
    tokens: {
      value: async () => {
        const read = [...items];
        if (read.length && !sent.includes("issued")) await listed.promise;
        return { items: read, page: snapshot.page, serverTimeMs: NOW };
      },
    },
    change: {
      value: async (kind: string, payload: Record<string, unknown>) => {
        sent.push(kind);
        if (kind === "viewer.token.revoke") return {};
        items.push({
          ...payload,
          tokenId: "56".repeat(16),
          revokedAtMs: null,
          expiresAtMs: NOW + 3_600_000,
        });
        await answer.promise;
        sent.push("issued");
        return { token: "shown-once" };
      },
    },
  });
  const issuing = new CommandTokens(viewer, fixture.storage, locks(true));
  issuing.update(fixture.state);
  await until(() => !!issuing.root.textContent?.includes("No active tokens"));
  submit(issuing.root);
  await until(() => items.length === 1);
  const looking = new CommandTokens(viewer, fixture.storage, {
    // The issuing tab's answer arrives just before this tab gets the lock.
    request: async (
      _name: string,
      _options: LockOptions,
      work: (lock: Lock | null) => Promise<void>,
    ) => {
      answer.resolve();
      await until(() => !!issuing.root.textContent?.includes("shown-once"));
      await work({} as Lock);
    },
  } as unknown as LockManager);
  looking.update(fixture.state);
  listed.resolve();
  await until(() => !!issuing.root.textContent?.includes("shown-once"));
  await until(() => !!looking.root.textContent?.includes("56565656"));
  expect(sent).not.toContain("viewer.token.revoke");
});

test("no Hub token is asked for when a lost answer could not be recovered", async () => {
  const fixture = await writesFixture();
  const { viewer, storage } = fixture;
  const asked: string[] = [];
  Object.defineProperties(viewer, {
    tokens: {
      value: async () => ({
        items: [],
        page: snapshot.page,
        serverTimeMs: NOW,
      }),
    },
    change: { value: async (kind: string) => asked.push(kind) },
  });
  // A browser that blocks storage may drop a write without an error.
  const blocked = {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  };
  for (const tokens of [
    new CommandTokens(viewer, blocked, locks()),
    new CommandTokens(viewer, storage, undefined),
  ]) {
    tokens.update(fixture.state);
    await until(() => !!tokens.root.textContent?.includes("No active tokens"));
    submit(tokens.root);
    await until(() => !!tokens.root.textContent?.includes("Nothing was made"));
  }
  expect(asked).toEqual([]);
});
