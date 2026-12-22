/**
 * Shared scroll-settling helpers for `report-browser.test.ts`.
 *
 * Kept alongside the browser test so the main file stays within the
 * source-file-size ratchet (ADR-0007).
 */
import type { BrowserWindow } from "happy-dom";
import type { Page } from "playwright-core";

declare const window: BrowserWindow;
declare const requestAnimationFrame: BrowserWindow["requestAnimationFrame"];

/** Wait until the page's own smooth scrolling has ended: the position holds for ten frames in a row, within five seconds. */
export const scrollSettled = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((done, fail) => {
        const until = performance.now() + 5000;
        let last = -1;
        let held = 0;
        let frames = 0;
        const frame = () => {
          frames++;
          held = window.scrollY === last ? held + 1 : 0;
          last = window.scrollY;
          if (held >= 10) done();
          else if (performance.now() > until)
            fail(
              new Error(
                `scroll did not hold for ten frames within 5s: last at ${last}, held ${held} of ${frames} frames`,
              ),
            );
          else requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
      }),
  );

/**
 * Run `start`, which begins one of the page's smooth scrolls, then `then` in the
 * frame where that scroll is seen still moving (the position changed over each
 * of the last two frames), all inside the page so no test-driver round trip can
 * let the scroll end first. Fails when no scroll is seen moving within five seconds.
 */
export const duringSmoothScroll = (page: Page, start: string, then: string) =>
  page.evaluate(`new Promise((done, fail) => {
    const until = performance.now() + 5000;
    let before = window.scrollY, last = before;
    ${start};
    const frame = () => {
      const y = window.scrollY;
      if (last !== before && y !== last) { ${then}; done(); return; }
      before = last; last = y;
      if (performance.now() > until) fail(new Error("no smooth scroll seen moving within 5s, at " + y));
      else requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  })`);

/**
 * In-page helpers injected into `page.evaluate`:
 * - `waitJumpSettled()` waits until `jump()`'s two-frame retry clears inline
 *   `scrollBehavior`, within a 5 s deadline, so a subsequent `window.scrollTo`
 *   cannot be reverted before `popstate` runs.
 * - `settleAt(target)` re-applies an instant scroll offset until it holds for
 *   two frames, within a 5 s deadline, so a fragment link's residual smooth
 *   scroll delta cannot shift the committed offset.
 */
export const SCROLL_WAIT_HELPERS = `
  const waitJumpSettled = () =>
    new Promise((done, fail) => {
      const until = performance.now() + 5000;
      const tick = () => {
        if (document.documentElement.style.scrollBehavior === '') done();
        else if (performance.now() > until)
          fail(new Error('jump did not settle within 5s'));
        else requestAnimationFrame(tick);
      };
      tick();
    });
  const settleAt = (target) =>
    new Promise((done, fail) => {
      const until = performance.now() + 5000;
      let same = 0;
      const tick = () => {
        if (window.scrollY !== target) {
          same = 0;
          window.scrollTo({ top: target, left: 0, behavior: 'instant' });
        } else {
          same++;
        }
        if (same >= 2) done();
        else if (performance.now() > until)
          fail(new Error('scroll did not settle at ' + target + ' within 5s (at ' + window.scrollY + ')'));
        else requestAnimationFrame(tick);
      };
      tick();
    });
`;
