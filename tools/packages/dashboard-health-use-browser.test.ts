import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { buildPackage } from "./build-package.ts";
import { openHealth } from "./dashboard-browser-fixture.ts";
import {
  enrollmentScratch,
  openHost,
  ORIGIN,
  signedBy,
} from "./hub-enrollment-fixture.ts";
import { frame, terms } from "./hub-viewer-requests.ts";
import {
  ISSUE,
  openWork,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

const ROOT = join(import.meta.dirname, "../..");
const HOUR = 3_600_000;

test("Health opens with slot use at desktop and phone widths, in both themes", async () => {
  using scratch = enrollmentScratch({ realTime: true });
  const dir = join(scratch.directory, "relay");
  const { digest } = await buildPackage(ROOT, "packages/app", dir);
  await using hub = await openWork(scratch, {
    relay: loadRelay(dir, digest),
    dashboardOrigin: ORIGIN,
  });
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
    // The counts cover all work, so only a viewer of every repository reads them.
    repositories: [WIDGETS.repoId, SECRETS.repoId],
    fleetScope: "all",
  });
  const host = await openHost(scratch, hub).join();
  const nowMs = scratch.clock.now();
  storeWork(hub, (db) => {
    db.run(
      "INSERT INTO work_order(p,work_id,target,evidence_rev,evaluation,remaining,eligibility) VALUES ('work',?,?,1,1,1,'{}')",
      [ISSUE, ISSUE],
    );
    db.run(
      `INSERT INTO attempt(p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,granted_ms)
      VALUES ('work',?,1,?,?,1,'lease-1',?,?)`,
      [ISSUE, host.hostId, host.incarnation, nowMs + HOUR, nowMs - HOUR],
    );
    db.run(
      `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
      VALUES ('work','launch-1',?,1,?,'launch',?,'digest',?,'running',?,?)`,
      [
        ISSUE,
        "7".repeat(32),
        JSON.stringify({ model: "selected-model" }),
        nowMs + HOUR,
        JSON.stringify({ startedAtMs: nowMs - HOUR }),
        nowMs - HOUR,
      ],
    );
    db.run(
      `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
      VALUES ('work','older-launch',?,1,?,'launch','{}','digest',?,'running','{}',?)`,
      [ISSUE, "8".repeat(32), nowMs + HOUR, nowMs - 2 * HOUR],
    );
  });
  const tell = (hostSampleSeq: number) =>
    signedBy(
      host,
      hub.pin,
      scratch.clock,
      "/v1/status",
      frame("host.status", {
        hostSampleSeq,
        sampledAtMs: nowMs,
        totalSlots: 4,
        usableSlots: 2,
        limitedBy: "accounts",
        availableSlots: 1,
        activeAttempts: 1,
        degraded: false,
      }),
    )();
  expect((await tell(1)).status).toBe(200);
  storeWork(hub, (db) => {
    db.run(
      "UPDATE observation SET observed_ms=observed_ms-60000 WHERE source='host-status'",
    );
    db.run(
      "UPDATE event_record SET occurred_ms=occurred_ms-60000 WHERE family='enrollment'",
    );
  });
  expect((await tell(2)).status).toBe(200);
  await using health = await openHealth(hub);
  const { page } = health;
  const section = page.locator(".health-use");
  for (const [width, theme] of [
    [1280, "dark"],
    [1280, "light"],
    [360, "dark"],
    [360, "light"],
    [390, "dark"],
    [390, "light"],
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page
      .locator("html")
      .evaluate((node, name) => node.setAttribute("data-theme", name), theme);
    try {
      await section.locator("h2").waitFor({ timeout: 8_000 });
    } catch {
      throw new Error(
        `Health at ${width} px: ${await page.locator("body").textContent()}`,
      );
    }
    expect(await section.locator("h2").textContent()).toBe(
      "1 of 4 slots busy now",
    );
    // Without account readings, slot use is the first visible card.
    expect(
      await page
        .locator(".fleet-health .health-card:visible")
        .first()
        .evaluate((node) => node.classList.contains("health-use")),
    ).toBe(true);
    const words = await section.textContent();
    expect(words).toContain("held back by account limits");
    expect(words).toContain("1 slot free: no work is waiting");
    expect(
      await section.evaluate(
        (node) => node.scrollWidth <= node.clientWidth + 1,
      ),
    ).toBe(true);
    const row = section.locator("details summary").first();
    expect(await row.textContent()).toContain("selected-model");
    expect(await section.locator("details").count()).toBe(1);
    expect(words).toContain("Older runs without a recorded model: 1");
    const accessible = await section.ariaSnapshot();
    expect(accessible).toContain('heading "1 of 4 slots busy now"');
    expect(accessible).toContain(
      'meter "Share of observed slot time busy in the last 24 hours"',
    );
    await row.focus();
    await page.keyboard.press("Enter");
    expect(
      await section
        .getByText("Results: 1 running.", { exact: true })
        .isVisible(),
    ).toBe(true);
    if (process.env.JIG_HEALTH_USE_SCREENSHOTS) {
      const output = process.env.JIG_HEALTH_USE_SCREENSHOTS;
      mkdirSync(output, { recursive: true });
      await section.screenshot({
        path: join(output, `${width}-${theme}.png`),
        timeout: 8_000,
      });
    }
    await page.keyboard.press("Enter");
  }
}, 40_000);
