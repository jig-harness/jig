// Scope: a person answers an agent's question on its Inbox card in Chromium,
// against a whole Hub: by keyboard on a phone in both themes, without the right
// to answer, on a page that is behind, and after a lost reply.
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chromium, type Page } from "playwright-core";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { buildPackage } from "./build-package.ts";
import {
  forwardAsAlice,
  launchOptions,
  routeAsAlice,
} from "./dashboard-browser-fixture.ts";
import { enrollmentScratch, ORIGIN } from "./hub-enrollment-fixture.ts";
import {
  asked,
  openQuestions,
  type Questions,
  REPO,
} from "./hub-question-fixture.ts";
import { terms } from "./hub-viewer-requests.ts";

const ROOT = join(import.meta.dirname, "../..");
const WAIT = { timeout: 10_000 };
const FORMAT = "Which export format should the report use?";
const NAME = "Should the report keep its old name?";

/** A Hub that serves the dashboard and whose agent has asked `FORMAT`, and a
 * phone that has the dashboard open. */
async function open() {
  const built = enrollmentScratch();
  const dir = join(built.directory, "relay");
  const { digest } = await buildPackage(ROOT, "packages/app", dir);
  const on = await openQuestions({}, { relay: loadRelay(dir, digest) });
  const taken = await on.start();
  await on.report(taken, { outcome: "asked", question: asked(FORMAT) });
  const browser = await chromium.launch(launchOptions());
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    serviceWorkers: "block",
  });
  await routeAsAlice(page, on.hub);
  return {
    on,
    page,
    async [Symbol.asyncDispose]() {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await browser.close();
      await on[Symbol.asyncDispose]();
      built[Symbol.dispose]();
    },
  };
}

/** The attempt that follows an answer. */
async function nextAttempt(on: Questions) {
  await on.settle();
  const served = await on.next();
  return { served, taken: await on.take(served) };
}

const visit = (page: Page, theme = "light") =>
  page.goto(`${ORIGIN}/?theme=${theme}#inbox`, {
    waitUntil: "domcontentloaded",
    ...WAIT,
  });

const see = (page: Page, text: string) =>
  page.locator(".work-detail").getByText(text).first().waitFor(WAIT);

const press = (page: Page, name: string) =>
  page.locator(".work-detail").getByRole("button", { name }).click(WAIT);

/** Press Tab until the element that `selector` names has the focus. */
async function tabTo(page: Page, selector: string) {
  const there = page.locator(`${selector}:focus`);
  for (let step = 0; step < 60; step += 1) {
    if (await there.count()) return;
    await page.keyboard.press("Tab");
  }
  throw new Error(`The keyboard does not reach ${selector}`);
}

const focused = (page: Page) => page.locator(":focus").textContent();

/** The answers that the Hub keeps, oldest first. */
function answersOf({ hub }: Questions) {
  using db = new Database(hub.config.databasePath, { readonly: true });
  return db
    .query<{ option: string; note: string | null }, []>(
      `SELECT json_extract(proposal,'$.question.answer.option') AS option,
         json_extract(proposal,'$.question.answer.note') AS note
       FROM attempt WHERE json_extract(proposal,'$.question.answer') IS NOT NULL
       ORDER BY attempt_no`,
    )
    .all();
}

async function answerByKeyboard(page: Page, text: string) {
  await page.getByText(text).first().waitFor(WAIT);
  await tabTo(page, ".inbox-row .record-title");
  await page.keyboard.press("Enter");
  await see(page, text);
  // The page is live now.
  await see(page, "Choose an option to continue.");
  // The suggestion is marked, and nothing is chosen in advance.
  expect(await page.locator(".work-detail em").count()).toBe(1);
  expect(await page.locator(".work-detail input:checked").count()).toBe(0);
  await tabTo(page, 'input[type="radio"]');
  await page.keyboard.press("ArrowDown");
  expect(await page.locator(".work-detail input:checked").inputValue()).toBe(
    "B",
  );
  await page.keyboard.press("Tab");
  await page.keyboard.type("Keep the header row.");
  await tabTo(page, ".send-panel .button.primary");
  expect(await focused(page)).toBe("Preview answer");
  await page.keyboard.press("Enter");
  await see(page, "Confirm your answer");
  await see(page, "starts another attempt on #12 with it");
  // A second press of the same key would go back, and sends nothing.
  expect(await focused(page)).toBe("Edit answer");
  await page.keyboard.press("Tab");
  expect(await focused(page)).toBe("Send answer");
  await page.keyboard.press("Enter");
  await see(page, "You · JSON");
  await see(page, "Decision receipt");
  expect(
    await page
      .locator(".work-detail")
      .evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
}

test("a person answers by keyboard at 390 px in both themes, and the next attempt gets it", async () => {
  await using opened = await open();
  const { on, page } = opened;
  const answer = { option: "B", note: "Keep the header row." };
  await visit(page, "light");
  await answerByKeyboard(page, FORMAT);
  const { served, taken } = await nextAttempt(on);
  expect(served.events).toMatchObject([{ payload: { answers: [answer] } }]);
  await see(page, "Attempt 2 started after your answer");
  expect(await page.locator(".work-detail .inbox-stage").textContent()).toBe(
    "Acted",
  );
  await on.report(taken, { outcome: "asked", question: asked(NAME) });
  await visit(page, "dark");
  await answerByKeyboard(page, NAME);
  expect(answersOf(on)).toEqual([answer, answer]);
}, 60_000);

test("a page that is behind, a lost reply and a missing right each say what happened", async () => {
  await using opened = await open();
  const { on, page } = opened;
  const reader = { ...terms, repositories: [REPO] };
  await on.hub.admin.allowViewer({ ...reader, capabilities: ["work.read"] });
  await visit(page);
  await page.getByRole("link", { name: FORMAT }).click(WAIT);
  await see(page, "Your access does not allow an answer here.");
  await see(page, "Costs: Larger files.");
  expect(await page.locator(".work-detail :is(button, input)").count()).toBe(0);

  await on.hub.admin.allowViewer(reader);
  await visit(page);
  await page.getByRole("link", { name: FORMAT }).click(WAIT);
  await page.getByLabel("JSON").check(WAIT);
  await press(page, "Preview answer");
  // From here on the page hears nothing new, while another person answers and
  // the next attempt asks something else.
  const behind = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  await page.route(`${ORIGIN}/feed/changes`, async (route) => {
    held.resolve();
    await behind.promise;
    await route.fallback();
  });
  await held.promise;
  expect(await on.send(await on.intent({ option: "A" }))).toMatchObject({
    status: 200,
  });
  const { taken } = await nextAttempt(on);
  await on.report(taken, { outcome: "asked", question: asked(NAME) });
  await press(page, "Send answer");
  await see(page, "The Hub did not take this answer");
  expect(answersOf(on)).toEqual([{ option: "A", note: null }]);
  behind.resolve();
  await see(page, "This question no longer waits for an answer.");

  // The Hub records the next answer, and its reply is lost.
  const sent: unknown[] = [];
  await page.route(`${ORIGIN}/feed/work/answer`, async (route) => {
    sent.push(JSON.parse(route.request().postData() ?? "{}").payload);
    if (sent.length > 1) return await route.fallback();
    await forwardAsAlice(route, on.hub);
    await route.abort();
  });
  await visit(page);
  await page.getByRole("link", { name: NAME }).click(WAIT);
  await page.getByLabel("JSON").check(WAIT);
  await press(page, "Preview answer");
  await page.getByRole("button", { name: "Send answer" }).evaluate((node) => {
    const button = node as unknown as { click(): void };
    button.click();
    button.click();
  });
  await see(page, "Outcome unknown");
  expect(sent).toHaveLength(1);
  await press(page, "Send the same answer again");
  await see(page, "Decision receipt");
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
  expect(answersOf(on).map(({ option }) => option)).toEqual(["A", "B"]);
}, 60_000);
