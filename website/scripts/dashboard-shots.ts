/** From the repository root: bun website/scripts/dashboard-shots.ts
 * Needs the root Bun install, Chromium (JIG_CHROMIUM or Chrome on PATH), and cwebp.
 * All browser requests are intercepted. No server, hub, or credentials are needed.
 */
import { mkdtemp, mkdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { chromium, type BrowserContext } from "playwright-core";
import type { ViewerCalls } from "../../packages/app/src/protocol.ts";
import { buildPackage } from "../../tools/packages/build-package.ts";
import {
  sampleDeliveries,
  sampleMergeShow,
  sampleReplies,
  sampleRounds,
  sampleTotals,
  sampleTime,
  sampleWorkList,
  sampleWorkShow,
} from "../src/lib/dashboard-sample.ts";
import { dashboardViews } from "../src/lib/dashboard-views.ts";

class CaptureError extends Error {
  override name = "CaptureError";
}

const origin = "https://jig-dashboard.example";
const root = join(import.meta.dirname, "../..");
const out = join(root, "website/public/dashboard");
const devices = {
  desktop: { width: 1240, height: 900, scale: 1.5 },
  phone: { width: 390, height: 900, scale: 2 },
};
const themes = ["light", "dark"] as const;
type View = (typeof dashboardViews)[number]["id"];
const content: Record<View, string> = {
  work: "Keep a pass valid across midnight",
  merge: "Put the room name in reminders",
  inbox: "How long should someone have to claim a free spot?",
  queue: "Keep consecutive slots together",
  health: "loom-spare",
};

type Read =
  | ViewerCalls[
      | "work.list"
      | "work.show"
      | "merge.show"
      | "work.rounds"
      | "health.totals"
      | "health.deliveries"]["request"]
  | { kind: keyof typeof sampleReplies; id: string };

const replyNames: Partial<Record<Read["kind"], string>> = {
  "viewer.changes": "viewer.batch",
  "merge.show": "merge.status",
};

function sampleAnswer(call: Read) {
  switch (call.kind) {
    case "work.list":
      return sampleWorkList(call.payload);
    case "work.show":
      return sampleWorkShow(call.payload.workId);
    case "merge.show":
      return sampleMergeShow(call.payload.workIds);
    case "work.rounds":
      return sampleRounds(call.payload.workId);
    case "health.totals":
      return sampleTotals(call.payload.days);
    case "health.deliveries":
      return sampleDeliveries(call.payload.days);
    default:
      return Object.hasOwn(sampleReplies, call.kind)
        ? sampleReplies[call.kind]
        : undefined;
  }
}

async function standIn(context: BrowserContext, assets: string) {
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (request.method() === "GET") {
      const file = join(
        assets,
        url.pathname === "/" ? "relay.html" : basename(url.pathname),
      );
      return (await Bun.file(file).exists())
        ? route.fulfill({ path: file })
        : route.fulfill({ status: 404 });
    }
    if (request.method() !== "POST") return route.abort();
    const call = request.postDataJSON() as Read;
    const payload = sampleAnswer(call);
    const kind = replyNames[call.kind] ?? call.kind;
    if (!payload) console.warn(`No sample reply for ${kind}`);
    // The change poll waits for a new batch. A heartbeat suffices for a still.
    if (kind === "viewer.batch") await Bun.sleep(500);
    await route.fulfill({
      status: payload ? 200 : 404,
      json: {
        kind: payload ? kind : "error",
        id: "sample-reply",
        v: 1,
        replyTo: call.id,
        payload: payload ?? {
          code: "not-found",
          reason: "Unavailable in the sample",
        },
      },
    });
  });
}

const scratch = await mkdtemp(join(tmpdir(), "jig-dashboard-shots-"));
try {
  if (!Bun.which("cwebp"))
    throw new CaptureError("Install cwebp to encode the dashboard pictures");
  const protocol = Bun.spawnSync([process.execPath, "scripts/generate.ts"], {
    cwd: join(root, "packages/protocol"),
  });
  if (protocol.exitCode !== 0)
    throw new CaptureError(protocol.stderr.toString());
  const assets = join(scratch, "app");
  await buildPackage(root, "packages/app", assets);
  const browser = await chromium.launch({
    executablePath:
      process.env.JIG_CHROMIUM ??
      Bun.which("google-chrome") ??
      Bun.which("chromium") ??
      chromium.executablePath(),
  });
  const files: string[] = [];
  try {
    for (const [device, { width, height, scale }] of Object.entries(devices)) {
      for (const theme of themes) {
        const context = await browser.newContext({
          viewport: { width, height },
          deviceScaleFactor: scale,
          colorScheme: theme,
          isMobile: device === "phone",
          hasTouch: device === "phone",
          reducedMotion: "reduce",
          serviceWorkers: "block",
          locale: "en-US",
          timezoneId: "UTC",
        });
        await standIn(context, assets);
        await context.addInitScript(() =>
          localStorage.setItem("jig-work-scope", "everyone"),
        );
        for (const { id } of dashboardViews) {
          const page = await context.newPage();
          page.setDefaultTimeout(10_000);
          // Install also controls the performance clock used for grants and readiness.
          await page.clock.install({ time: sampleTime });
          await page.clock.pauseAt(sampleTime + 1_000);
          await page.goto(`${origin}/#${id}`);
          const view = page.locator(`main[data-section="${id}"]`);
          await view.waitFor();
          await page
            .getByText("Live", { exact: true })
            .waitFor()
            .catch(async (error) => {
              console.error(await page.locator("body").textContent());
              throw error;
            });
          await view.getByText(content[id], { exact: true }).first().waitFor();
          if (id === "merge") {
            await view
              .getByRole("heading", { name: "Ready to merge 1" })
              .waitFor();
            if (device === "desktop")
              await view
                .getByRole("switch", { name: "Merge when ready" })
                .waitFor();
          }
          if (id === "health")
            await view
              .getByText("3 of 7 slots busy now", { exact: true })
              .waitFor();
          await page.evaluate(() => document.fonts.ready);
          const png = join(scratch, "capture.png");
          await page.screenshot({ path: png, animations: "disabled" });
          const filename = `${id}-${device}-${theme}.webp`;
          const encoded = Bun.spawnSync([
            "cwebp",
            "-quiet",
            "-q",
            "86",
            "-sharp_yuv",
            png,
            "-o",
            join(scratch, filename),
          ]);
          if (encoded.exitCode !== 0)
            throw new CaptureError(encoded.stderr.toString());
          files.push(filename);
          console.log(`Captured ${filename}`);
          await page.close();
        }
        await context.unrouteAll({ behavior: "ignoreErrors" });
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  await mkdir(out, { recursive: true });
  for (const file of files) {
    // Copy from scratch because the repository and temporary directory can be on different volumes.
    const pending = join(out, `${file}.tmp`);
    await Bun.write(pending, Bun.file(join(scratch, file)));
    await rename(pending, join(out, file));
  }
  const captureDate = new Date().toISOString().slice(0, 10);
  await Bun.write(
    join(out, "capture.json"),
    `${JSON.stringify({ captureDate, devices }, null, 2)}\n`,
  );
} finally {
  await rm(scratch, { recursive: true, force: true });
}
