// Browser controls and positions of an agent's question card.
import { strict as assert } from "node:assert";
import type { Page } from "playwright-core";

export const WAIT = { timeout: 15_000 };

export const status = (page: Page) => page.locator(".decision-status");
export const says = (page: Page, text: string | RegExp) =>
  status(page)
    .filter({ hasText: text })
    .waitFor(WAIT)
    .catch(async (cause: unknown) => {
      assert.fail(`The card says: ${await status(page).textContent()}
${String(cause)}`);
    });
/** The line at the button. */
export const note = (page: Page) => page.locator(".decision-note");
export const send = (page: Page) => page.locator(".decision-send");
export const option = (page: Page, name: string) =>
  page.locator(".decision-card .answer-option", { hasText: name });
export const act = (page: Page, name: string) =>
  page.locator(".decision-card").getByRole("button", { name, exact: true });

/** Where everything on the card stands in the window, but what comes below its
 * controls. */
export const places = (page: Page) =>
  page
    .locator(
      ".decision-card :is(h2, .decision-status, .answer-option, .button, details):not(.decision-below *)",
    )
    .evaluateAll((nodes) =>
      nodes.map((node) => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return [node.className || node.tagName, x, y, width, height];
      }),
    );
/** The places once the window has come to rest. */
export async function atRest(page: Page) {
  let last = await places(page);
  for (let look = 0; look < 40; look += 1) {
    await page.waitForTimeout(50);
    const next = await places(page);
    if (Bun.deepEquals(next, last)) return next;
    last = next;
  }
  assert.fail("The card does not come to rest");
}
export const hasFocus = async (page: Page) =>
  (await page.locator(".decision-send:focus").count()) === 1;

const TEXT = "Neither. Please show the other way.";
const PRESSES = ["answer", "words", "explain", "later"] as const;
export const ENDPOINT = {
  answer: "answer",
  words: "tell",
  explain: "tell",
  later: "later",
} as const;

export async function pressCard(
  page: Page,
  press: keyof typeof ENDPOINT,
  key: boolean,
  touch: boolean,
) {
  const push = (control: ReturnType<typeof act>) =>
    key
      ? control.press("Enter", WAIT)
      : touch
        ? control.tap(WAIT)
        : control.click(WAIT);
  if (press === "answer") {
    const input = option(page, "Left").locator("input");
    if (key) await input.press("Space", WAIT);
    else if (touch) await option(page, "Left").tap(WAIT);
    else await option(page, "Left").click(WAIT);
    await push(send(page));
    return;
  }
  if (press === "words") {
    const fold = page.locator(".decision-words");
    if ((await fold.getAttribute("open")) === null)
      await push(fold.locator("summary"));
    await fold.locator("textarea").fill(TEXT);
    await push(act(page, "Send your words"));
  } else await push(act(page, press === "explain" ? "Explain this" : "Later"));
}

export const presses = PRESSES.flatMap((press) =>
  (
    ["known", "unknown and recorded", "unknown and not recorded"] as const
  ).flatMap((outcome) =>
    (["same page", "reload", "second tab"] as const).map(
      (from) => [press, outcome, from] as const,
    ),
  ),
);
