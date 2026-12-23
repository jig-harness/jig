import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { HTMLElement, Window } from "happy-dom";
import { chromium, webkit } from "playwright-core";
import { launchOptions } from "./dashboard-browser-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";

test("dashboard counts stay on one line and inside their controls", async () => {
  using scratch = enrollmentScratch();
  const entry = join(scratch.directory, "counts.ts");
  const source = join(import.meta.dirname, "../../packages/app/src");
  await Bun.write(
    entry,
    `
    import { Frame, QuickLinks } from "${source}/frame.ts";
    const frame = new Frame(document.createElement("span"), "/");
    const quick = new QuickLinks();
    const main = document.createElement("main");
    main.className = "app-main";
    main.dataset.section = "work";
    const heading = document.createElement("div");
    heading.className = "page-heading";
    heading.innerHTML = '<div><h1><span>Work</span> <span class="heading-count" hidden></span></h1><p class="view-hint">What is open and what is moving</p></div><div class="page-action"></div>';
    heading.insertBefore(quick.root, heading.lastElementChild);
    main.append(heading);
    document.body.append(frame.root, main);
    window.showCounts = (count, partial, section = "work") => {
      frame.update({ section, listed: false, ready: count,
        decisions: count, decisionsPartial: partial,
        connection: { text: "Live", mark: "live" } });
      quick.update(count, count, "#inbox", partial);
    };`,
  );
  const built = await Bun.build({
    entrypoints: [entry, join(source, "styles.css")],
  });
  const script = await built.outputs
    .find((file) => file.path.endsWith(".js"))
    ?.text();
  const style = await built.outputs
    .find((file) => file.path.endsWith(".css"))
    ?.text();
  if (!script || !style) throw new Error("Missing frame script or stylesheet");
  const webkitPath = process.env.JIG_WORK_GROUP_WEBKIT;
  await using browser = webkitPath
    ? await webkit.launch({ executablePath: webkitPath })
    : await chromium.launch({
        ...launchOptions(),
        args: ["--renderer-process-limit=1", "--no-zygote", "--disable-gpu"],
      });
  const page = await browser.newPage({ viewport: { width: 320, height: 900 } });
  if (!webkitPath) {
    const session = await page.context().newCDPSession(page);
    await session.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  }
  await page.setContent(
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
  );
  await page.addStyleTag({ content: style });
  await page.addScriptTag({ content: script });
  const evidence = process.env.JIG_WORK_GROUP_EVIDENCE;
  if (evidence) await mkdir(evidence, { recursive: true });
  const failures: string[] = [];
  for (const width of [320, 360, 390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const headingScales = await page
      .locator(".page-heading h1")
      .evaluate((heading) => {
        const view = globalThis as unknown as Window;
        const root = view.document.documentElement;
        root.style.fontSize = "100%";
        const base = Number.parseFloat(
          view.getComputedStyle(heading as never).fontSize,
        );
        root.style.fontSize = "200%";
        return (
          Number.parseFloat(
            view.getComputedStyle(heading as never).fontSize,
          ) ===
          2 * base
        );
      });
    if (!headingScales)
      failures.push(`${width}px: 200% text did not double the heading size`);
    for (const theme of ["light", "dark"])
      for (const scale of [100, 200])
        for (const [count, partial] of [
          [0, false],
          [7, false],
          [12, false],
          [128, false],
          [128, true],
        ] as const) {
          const problems = await page.evaluate(
            ({ theme, scale, count, partial }) => {
              const demo = globalThis as unknown as Window & {
                showCounts(n: number, p: boolean): void;
              };
              const { document, innerWidth } = demo;
              document.documentElement.dataset.theme = theme;
              document.documentElement.style.fontSize = `${scale}%`;
              demo.showCounts(count, partial);
              const errors: string[] = [];
              for (const element of document.querySelectorAll<HTMLElement>(
                ".count:not(.health), .quick-link b",
              )) {
                const control = element.closest("a");
                if (!control) continue;
                const quick = control.classList.contains("quick-link");
                const label = control.textContent ?? "";
                if (!quick && !count) {
                  if (!element.hidden)
                    errors.push(`${label}: zero badge visible`);
                  continue;
                }
                const first = element.firstChild;
                if (!first) continue;
                const range = document.createRange();
                range.selectNode(first);
                const rects = range.getClientRects();
                const text = range.getBoundingClientRect();
                const box = control.getBoundingClientRect();
                const badge = element.getBoundingClientRect();
                const wanted = `${count}${partial && (element.matches(".inbox") || control.matches(".decide")) ? "+" : ""}`;
                if (first.textContent !== wanted)
                  errors.push(`${label}: expected ${wanted}`);
                if (
                  rects.length !== 1 ||
                  text.left < box.left - 1 ||
                  text.right > box.right + 1 ||
                  text.left < 0 ||
                  text.right > innerWidth ||
                  text.top < box.top - 1 ||
                  text.bottom > box.bottom + 1
                )
                  errors.push(`${label}: count exceeds its control`);
                if (
                  !quick &&
                  (badge.right > box.right + 1 || badge.left < box.left - 1)
                )
                  errors.push(`${label}: badge exceeds its tab`);
                if (
                  !quick &&
                  count === 7 &&
                  Math.abs(badge.width - badge.height) > 1
                )
                  errors.push(`${label}: single-digit badge is not round`);
                const icon = control
                  .querySelector(".icon")
                  ?.getBoundingClientRect();
                if (
                  icon &&
                  text.right > icon.left &&
                  text.left < icon.right &&
                  text.bottom > icon.top &&
                  text.top < icon.bottom
                )
                  errors.push(`${label}: number overlaps icon`);
              }
              for (const element of document.querySelectorAll<HTMLElement>(
                ".page-heading h1, .relay-nav .tab-label, .quick-link",
              )) {
                const control = element.closest("a") ?? element;
                const box = control.getBoundingClientRect();
                const scrolls = element.closest(".relay-nav") !== null;
                const text = element.textContent?.trim() ?? "";
                const check = (node: unknown) => {
                  const child = node as {
                    nodeType: number;
                    textContent: string | null;
                    parentElement: HTMLElement | null;
                    childNodes: Iterable<unknown>;
                  };
                  if (child.nodeType === 3) {
                    if (child.parentElement?.classList.contains("sr-only"))
                      return;
                    const source = child.textContent ?? "";
                    for (const match of source.matchAll(/\S+/g)) {
                      const start = match.index ?? 0;
                      const range = document.createRange();
                      range.setStart(child as never, start);
                      range.setEnd(child as never, start + match[0].length);
                      const rects = Array.from(range.getClientRects());
                      const lines = new Set(
                        rects.map(({ top }) => Math.round(top)),
                      );
                      if (rects.length === 0)
                        errors.push(`${text}: "${match[0]}" is hidden`);
                      if (lines.size > 1)
                        errors.push(
                          `${text}: "${match[0]}" breaks inside the word`,
                        );
                      for (const rect of rects)
                        if (
                          rect.left < box.left - 1 ||
                          rect.right > box.right + 1 ||
                          (!scrolls &&
                            (rect.left < 0 || rect.right > innerWidth))
                        )
                          errors.push(
                            `${text}: "${match[0]}" exceeds its control`,
                          );
                    }
                    return;
                  }
                  if (child.nodeType === 1)
                    for (const nested of child.childNodes) check(nested);
                };
                check(element);
              }
              return errors;
            },
            { theme, scale, count, partial },
          );
          if (problems.length)
            failures.push(
              `${width}px ${theme} ${scale}% ${count}${partial ? "+" : ""}: ${problems.join(", ")}`,
            );
          if (evidence && (count === 12 || partial))
            await page.screenshot({
              path: join(
                evidence,
                `${webkitPath ? "webkit" : "chromium"}-${width}-${theme}-${scale}-${count}${partial ? "-partial" : ""}.png`,
              ),
            });
        }
  }
  await page.setViewportSize({ width: 320, height: 900 });
  await page.evaluate(() => {
    const demo = globalThis as unknown as Window & {
      showCounts(n: number, p: boolean, section: "health"): void;
    };
    demo.showCounts(0, false, "health");
  });
  const selected = page.locator('.relay-nav a[aria-current="page"]');
  expect(await selected.textContent()).toBe("Health");
  const tab = await selected.boundingBox();
  const bar = await page.locator(".relay-nav").boundingBox();
  if (
    !tab ||
    !bar ||
    tab.x < bar.x - 1 ||
    tab.x + tab.width > bar.x + bar.width + 1
  )
    failures.push(
      "320px 200%: selected Health tab exceeds the visible navigation",
    );
  expect(failures).toEqual([]);
}, 75_000);
