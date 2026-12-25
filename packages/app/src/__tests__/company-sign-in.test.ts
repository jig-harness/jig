// Scope: when the page offers the company's sign-in, where that leads, and how
// a page whose session is over gets back to the access gateway.
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { CompanySignIn } from "../company-sign-in.ts";
import type { LiveState } from "../live-viewer.ts";
import { endSession } from "../protocol.ts";
import { until, useDocument } from "./dom.ts";

useDocument();

const front = { phase: "live", authority: { principalId: "front:maya" } };
const company = { phase: "live", authority: { principalId: "oidc:0a1b" } };
const lost = { phase: "unavailable", authority: undefined };
const stateOf = (state: object) => state as LiveState;

let asked: { path: string; method: string; csrf: string | null }[] = [];
let answers: Record<string, Response | undefined> = {};
function answer(given: typeof answers) {
  asked = [];
  answers = given;
  spyOn(globalThis, "fetch").mockImplementation((async (
    path: string,
    init: RequestInit = {},
  ) => {
    const { method = "GET", headers } = init;
    const csrf = new Headers(headers).get("x-jig-csrf");
    asked.push({ path, method, csrf });
    const given = answers[path];
    if (!given) throw new TypeError("offline");
    return given.clone();
  }) as unknown as typeof fetch);
}
afterEach(() => mock.restore());

const offer = (signIn: boolean, session = false) => ({
  "/company/sign-in": Response.json({ signIn, session }),
});
const link = ({ root }: CompanySignIn) => root.querySelector("a");
const ended = ({ root }: CompanySignIn) =>
  root.querySelector<HTMLElement>(":scope > div");

test("the gateway's viewer finds the sign-in on the Account page only", async () => {
  answer(offer(true));
  const view = new CompanySignIn();
  view.update(stateOf(front), false);
  expect([view.root.hidden, asked]).toEqual([true, []]);
  location.hash = "#account";
  view.update(stateOf(front), true);
  await until(() => !view.root.hidden);
  expect(link(view)?.textContent).toBe("Sign in with your company");
  expect(link(view)?.getAttribute("href")).toBe(
    "/auth/login?return=%2F%23account",
  );
  expect(ended(view)?.hidden).toBe(true);
  view.update(stateOf(front), true);
  expect(asked).toHaveLength(1);
  // Whoever signed in has no use for it.
  view.update(stateOf(company), true);
  expect(view.root.hidden).toBe(true);
});

test("nothing is offered where the front knows no such sign-in", async () => {
  for (const answers of [
    offer(false),
    { "/company/sign-in": new Response("", { status: 404 }) },
    {},
  ]) {
    answer(answers);
    const view = new CompanySignIn();
    view.update(stateOf(lost), false);
    await Bun.sleep(5);
    expect(asked).toHaveLength(1);
    expect(view.root.hidden).toBe(true);
    // Offline it would ask again, in the middle of a later test.
    view.dispose();
  }
});

test("somebody who never signed in is not told that it ended", async () => {
  answer(offer(true));
  const view = new CompanySignIn();
  view.update(stateOf(lost), false);
  await until(() => !view.root.hidden);
  expect(ended(view)?.hidden).toBe(true);
});

test("a page that shows nobody offers it until somebody is there", async () => {
  answer(offer(true, true));
  const reload = Promise.withResolvers<void>();
  const leaves = [false, true];
  const view = new CompanySignIn(
    async () => leaves.shift() ?? false,
    reload.resolve,
  );
  view.update(stateOf(lost), false);
  await until(() => !view.root.hidden);
  expect(ended(view)?.hidden).toBe(false);
  // The page tries again by itself, and the offer does not flicker.
  view.update(stateOf({ phase: "catching-up" }), false);
  expect([view.root.hidden, asked.length]).toEqual([false, 1]);
  const other = ended(view)?.querySelector("button");
  other?.click();
  await until(() => !!ended(view)?.textContent?.includes("Try again"));
  other?.click();
  await reload.promise;
  view.update(stateOf(front), false);
  expect(view.root.hidden).toBe(true);
});

test("losing the gateway's viewer asks again, for a session of another tab", async () => {
  answer(offer(true));
  const view = new CompanySignIn();
  view.update(stateOf(front), true);
  await until(() => !view.root.hidden);
  answer(offer(true, true));
  view.update(stateOf(lost), true);
  await until(() => ended(view)?.hidden === false);
  view.update(stateOf(lost), true);
  expect(asked).toHaveLength(1);
});

test("what it is told stays when nothing is offered", () => {
  answer(offer(false));
  const view = new CompanySignIn();
  view.tell("Notices go on.");
  view.update(stateOf(company), false);
  expect(view.root.hidden).toBe(false);
  expect(link(view)?.hidden).toBe(true);
  expect(ended(view)?.hidden).toBe(true);
  expect(view.root.textContent).toContain("Notices go on.");
});

test("an answer that was overtaken changes nothing", async () => {
  const slow = Promise.withResolvers<Response>();
  answer(offer(true, true));
  spyOn(globalThis, "fetch").mockImplementationOnce(
    (() => slow.promise) as unknown as typeof fetch,
  );
  const view = new CompanySignIn();
  view.update(stateOf(front), true);
  view.update(stateOf(lost), true);
  await until(() => ended(view)?.hidden === false);
  slow.resolve(Response.json({ signIn: false, session: false }));
  await Bun.sleep(5);
  expect(view.root.hidden).toBe(false);
});

test("a question that failed is asked again, with a pause", async () => {
  const busy = { "/company/sign-in": new Response("", { status: 503 }) };
  for (const failed of [{}, busy]) {
    answer(failed);
    const view = new CompanySignIn(undefined, undefined, 20);
    view.update(stateOf(lost), false);
    view.update(stateOf(lost), false);
    await Bun.sleep(0);
    expect(asked).toHaveLength(1);
    answer(offer(true, true));
    // No paint of the page is needed.
    await until(() => !view.root.hidden);
    expect(ended(view)?.hidden).toBe(false);
  }
});

test("a page that is gone, or found somebody, asks no more", async () => {
  for (const leave of [
    (view: CompanySignIn) => view.dispose(),
    (view: CompanySignIn) => view.update(stateOf(front), false),
  ]) {
    answer({});
    const view = new CompanySignIn(undefined, undefined, 10);
    view.update(stateOf(lost), false);
    // Once while the question is under way, once while it waits to ask again.
    leave(view);
    await Bun.sleep(30);
    expect(asked).toHaveLength(1);
    view.update(stateOf(lost), true);
    await Bun.sleep(0);
    leave(view);
    const { length } = asked;
    await Bun.sleep(30);
    expect(asked).toHaveLength(length);
  }
});

test("a question that gets no answer ends", async () => {
  const deadline = new AbortController();
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(
    deadline.signal,
  );
  spyOn(globalThis, "fetch").mockImplementation(
    ((_: string, { signal }: RequestInit) =>
      new Promise((_, reject) =>
        signal?.addEventListener("abort", () => reject(signal.reason)),
      )) as unknown as typeof fetch,
  );
  const view = new CompanySignIn(undefined, undefined, 20);
  view.update(stateOf(lost), false);
  expect(timeout).toHaveBeenCalledWith(8_000);
  deadline.abort();
  answer(offer(true));
  await until(() => !view.root.hidden);
});

test("a session ends with its own token, and one the Hub forgot is over", async () => {
  const out = { path: "/auth/logout", method: "POST" };
  answer({
    "/auth/me": Response.json({ csrfToken: "mine" }),
    "/auth/logout": Response.json({ signedOut: true }),
  });
  expect(await endSession()).toBe(true);
  expect(asked.at(-1)).toEqual({ ...out, csrf: "mine" });
  const refused = (status: number) => new Response("{}", { status });
  answer({ "/auth/me": refused(401), "/auth/logout": refused(401) });
  expect(await endSession()).toBe(true);
  expect(asked.at(-1)).toEqual({ ...out, csrf: null });
  answer({ "/auth/me": refused(503), "/auth/logout": refused(503) });
  expect(await endSession()).toBe(false);
});
