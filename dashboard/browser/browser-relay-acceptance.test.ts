/**
 * Automated Relay step 4 acceptance checks across Work, Merge, Inbox, and Health:
 * 1. Full keyboard navigation and visible focus indicators across all four
 *    Relay views, including controls, dialogs/palette, and theme/host selectors.
 * 2. WCAG 2.1 AA text (>= 4.5:1 normal, >= 3:1 large) and interactive control
 *    (>= 3:1) contrast compliance in BOTH Light and Dark themes across all four
 *    Relay views.
 * 3. End-to-end viewer-grant enforcement in BOTH the real `serveDashboard`
 *    server (over a private Unix socket + front proxy) and the live browser UI
 *    across Work, Merge, Inbox, and Health — verifying ungranted repositories
 *    and unowned fleet/machine metrics never leak into server payloads or DOM.
 */
import { describe, expect } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { serveDashboard } from "../../plugin/dispatch/dashboard.ts";
import { ancestorProblem } from "../../plugin/dispatch/dashboard-socket.ts";
import type {
  LineSnapshot,
  StateAnswer,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import type { DashboardSource } from "../../plugin/dispatch/lib/dashboard-source.ts";
import {
  filterLineSnapshotForViewer,
  findViewerScope,
  type ViewerScope,
} from "../../plugin/dispatch/lib/dashboard-viewer-scope.ts";
import { writeLine } from "../../plugin/dispatch/lib/line-store.ts";
import { closeStateDb, stateDb } from "../../plugin/dispatch/lib/state.ts";
import { failed, ok } from "../../plugin/shared/outcome.ts";
import {
  auditPageContrast,
  inspectFocusedElement,
} from "./browser-contrast.ts";
import { shows, until } from "./browser-page.ts";
import { browserSuite, LAPTOP, openView, TIMEOUT } from "./browser-suite.ts";
import { capacityReport } from "../fixture-capacity.ts";
import {
  INBOX_QUESTION_ID,
  relayInboxHealthLine,
} from "../fixture-relay-inbox-health.ts";

const { browserIt, requireBrowser, served } = await browserSuite();

const SECRET_REPO = "example-org/secret";
const SECRET_TITLE = "Secret payroll encryption rotation";
const SECRET_QUESTION = "Should secret vault keys rotate on Friday?";
const SECRET_ACCOUNT = "acct-owner-private";

const RELAY_VIEWS = [
  { tab: "Work", view: "work", selector: ".relayWork" },
  { tab: "Merge", view: "merge", selector: ".pMerge" },
  { tab: "Inbox", view: "needs", selector: ".pNeeds" },
  { tab: "Health", view: "capacity", selector: ".relayHealth" },
] as const;

async function openFixtureRelay(
  view: "work" | "merge" | "needs" | "capacity",
  theme: "light" | "dark",
) {
  const server = await served("merge");
  const context = await requireBrowser().newContext({
    viewport: LAPTOP,
    colorScheme: theme,
  });
  const page = await context.newPage();
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));

  const line = relayInboxHealthLine();
  await page.route("**/state?*", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { ok: true; value: StateAnswer };
    await route.fulfill({
      response,
      json: { ...body, value: { ...body.value, line } },
    });
  });

  await page.goto(`${server.url}&view=${view}&theme=${theme}`);
  return { page, context, problems };
}

/** Builds a rich snapshot with BOTH a granted repo (`example-org/web`) and an ungranted repo (`example-org/secret`). */
function multiTenantLine(): LineSnapshot {
  const base = relayInboxHealthLine({ fleetResourcesVisible: true });
  const firstReady = base.ready?.[0];
  const firstNeed = base.needs[0];
  const firstSession = base.sessions[0];
  if (!firstReady || !firstNeed || !firstSession) {
    throw new Error("Missing base records for multiTenantLine");
  }
  const secretNeed = {
    ...firstNeed,
    repo: SECRET_REPO,
    target: "PR #999",
    pr: 999,
    title: SECRET_TITLE,
    url: `https://github.com/${SECRET_REPO}/pull/999`,
    question: SECRET_QUESTION,
    decisions: firstNeed.decisions.map((d) => ({
      ...d,
      key: "PRRT_secret_999",
      question: SECRET_QUESTION,
      ...(d.inbox === undefined
        ? {}
        : {
            inbox: {
              ...d.inbox,
              questionId: "q_secret_999",
              receiver: {
                ...d.inbox.receiver,
                address: `drive@${SECRET_REPO}#999`,
              },
              evidence: ["Secret internal audit note"],
            },
          }),
    })),
  };
  const secretReady = {
    ...firstReady,
    repo: SECRET_REPO,
    pr: 998,
    title: `${SECRET_TITLE} (merge ready)`,
    url: `https://github.com/${SECRET_REPO}/pull/998`,
    command: `gh pr merge 998 --repo ${SECRET_REPO} --match-head-commit ${firstReady.head} --squash`,
  };
  const secretSession = {
    ...firstSession,
    record: "sess-secret-997",
    repo: SECRET_REPO,
    target: "PR #997",
    pr: 997,
    title: `${SECRET_TITLE} (running)`,
    url: `https://github.com/${SECRET_REPO}/pull/997`,
    account: SECRET_ACCOUNT,
  };
  const ownerAccount = {
    name: SECRET_ACCOUNT,
    vendor: "claude" as const,
    cap: 4,
    held: 2,
    wall: null,
    wallUnrecorded: false,
    notAdmitted: null,
  };
  return {
    ...base,
    accounts: [ownerAccount, ...base.accounts],
    lastAccount: SECRET_ACCOUNT,
    ready: [...(base.ready ?? []), secretReady],
    sessions: [...base.sessions, secretSession],
    needs: [...base.needs, secretNeed],
    repos: [
      ...base.repos,
      {
        ...(base.repos[0] as NonNullable<(typeof base.repos)[0]>),
        path: "/srv/secret",
        slug: SECRET_REPO,
        tracker: { adapter: "github", repository: SECRET_REPO },
        refused: null,
      },
    ],
    hosts: (base.hosts ?? []).map((h) =>
      h.host === "host-pine"
        ? { ...h, repositories: [SECRET_REPO] }
        : h.host === "host-cedar"
          ? { ...h, repositories: [...h.repositories, SECRET_REPO] }
          : h,
    ),
    ...(base.health === undefined
      ? {}
      : {
          health: {
            ...base.health,
            hosts: base.health.hosts.map((h) =>
              h.host === "host-pine"
                ? { ...h, repositories: [SECRET_REPO] }
                : h.host === "host-cedar"
                  ? { ...h, repositories: [...h.repositories, SECRET_REPO] }
                  : h,
            ),
          },
        }),
  };
}

/**
 * Starts a real `serveDashboard` on a private Unix socket with viewer grants,
 * fronted by a loopback HTTP proxy that injects `tailscale-user-login` just
 * like a production Tailscale/Caddy front.
 */
async function startViewerGrantHarness(mode: "hub" | "local") {
  const uid = process.getuid?.();
  const baseTmp =
    ancestorProblem(join(tmpdir(), "probe"), uid) === null ? tmpdir() : "/tmp";
  const dir = mkdtempSync(join(baseTmp, "relay-viewer-e2e-"));
  chmodSync(dir, 0o700);
  const root = join(dir, "state");
  const socket = join(dir, "dash.sock");
  const nowIso = "2026-11-03T16:45:00.000Z";
  const nowMs = Date.parse(nowIso);
  const fullLine = multiTenantLine();

  const grants: ViewerScope[] = [
    { viewer: "owner@example.com", repositories: "all" },
    { viewer: "guest@example.com", repositories: ["example-org/web"] },
  ];

  // Prepare local state DB so both modes have valid backing files.
  stateDb(root);
  writeLine(fullLine, JSON.stringify({ runId: fullLine.runId }), root);

  let source: DashboardSource | undefined;
  if (mode === "hub") {
    source = {
      state(now: number, viewer: string | null) {
        if (viewer === null)
          return failed("viewer-required", "viewer header required");
        const scope = findViewerScope(grants, viewer);
        if (scope === null)
          return failed("viewer-refused", "viewer has no grant");
        const filtered = filterLineSnapshotForViewer(fullLine, scope, {
          healthScoped: true,
        });
        return ok({
          now: new Date(now).toISOString(),
          timeZone: "UTC",
          schema: 1,
          plugin: "0.435.0",
          line: filtered,
          local: null,
        });
      },
      rows() {
        return ok({
          window: "today",
          from: nowIso,
          to: nowIso,
          rows: [],
          recurring: [],
          counts: {},
          total: 0,
          truncated: false,
          logHasRows: false,
          options: {
            repo: [],
            stage: [],
            account: [],
            class: [],
            cause: [],
            by: [],
          },
        });
      },
      scoreboard() {
        return failed("scoreboard-unavailable", "not configured");
      },
      health() {
        return failed("health-unavailable", "not configured");
      },
      receipt() {
        return failed("receipt-unavailable", "not configured");
      },
      async readPr() {
        return null;
      },
    };
  }

  const dash = serveDashboard({
    listen: { host: "127.0.0.1", port: null },
    port: 0,
    root,
    socket,
    liveWorkers: false,
    now: () => nowMs,
    readPr: async () => null,
    readCapacity: () => ok(capacityReport(nowIso)),
    ...(source === undefined ? { viewerGrants: grants } : { source }),
  });

  let activeViewer = "guest@example.com";
  const front = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const headers = new Headers(request.headers);
      headers.set("tailscale-user-login", activeViewer);
      headers.set("accept-encoding", "identity");
      headers.delete("host");
      const upstream = await fetch(
        `http://dashboard${url.pathname}${url.search}`,
        {
          method: request.method,
          headers,
          unix: socket,
        } as RequestInit,
      );
      const resHeaders = new Headers(upstream.headers);
      resHeaders.delete("content-encoding");
      resHeaders.delete("content-length");
      return new Response(await upstream.arrayBuffer(), {
        status: upstream.status,
        headers: resHeaders,
      });
    },
  });

  return {
    origin: `http://127.0.0.1:${front.port}`,
    setViewer(viewer: string) {
      activeViewer = viewer;
    },
    stop() {
      front.stop(true);
      dash.stop();
      closeStateDb(root);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("Relay step 4 acceptance: WCAG AA contrast (Light & Dark)", () => {
  for (const theme of ["light", "dark"] as const) {
    browserIt(
      `passes WCAG 2.1 AA text and interactive control contrast across Work, Merge, Inbox, and Health in ${theme} theme`,
      async () => {
        const { page, context, problems } = await openFixtureRelay(
          "work",
          theme,
        );
        try {
          for (const entry of RELAY_VIEWS) {
            await openView(page, entry.tab);
            await shows(page, entry.selector);
            const report = await auditPageContrast(page);
            expect(report.checkedText).toBeGreaterThan(10);
            expect(report.checkedControls).toBeGreaterThan(2);
            expect(report.violations).toEqual([]);
          }
          expect(problems).toEqual([]);
        } finally {
          await context.close();
        }
      },
      TIMEOUT,
    );
  }
});

describe("Relay step 4 acceptance: keyboard navigation & focus visibility", () => {
  browserIt(
    "supports keyboard navigation with visible focus across Work, Merge, Inbox, Health, and the command palette",
    async () => {
      const { page, context, problems } = await openFixtureRelay(
        "work",
        "light",
      );
      try {
        await shows(page, ".relayWork");

        const expectVisibleFocus = async (label: string) => {
          const check = await inspectFocusedElement(page);
          expect({ label, check }).toMatchObject({
            label,
            check: { visible: true },
          });
        };

        // 1. Navigate primary top-bar Relay tabs using keyboard Tab + Enter.
        await page.locator('.relayTab[data-relay-tab="work"]').focus();
        await expectVisibleFocus("Work tab");

        await page.keyboard.press("Tab");
        await expectVisibleFocus("Merge tab");
        await page.keyboard.press("Enter");
        await shows(page, ".pMerge");

        await page.locator('.relayTab[data-relay-tab="inbox"]').focus();
        await expectVisibleFocus("Inbox tab");
        await page.keyboard.press("Enter");
        await shows(page, ".pNeeds");

        // 2. Keyboard pick + Escape/focus inside Inbox decision card.
        const firstOpt = page
          .locator(`[data-question-id="${INBOX_QUESTION_ID}"]`)
          .locator("xpath=ancestor::article | ancestor::div[@data-card]")
          .first()
          .locator("button.opt")
          .first();
        await firstOpt.focus();
        await expectVisibleFocus("Inbox option button");
        await page.keyboard.press("Space");
        expect(await firstOpt.getAttribute("aria-pressed")).toBe("true");

        // 3. Open and dismiss the command palette with keyboard shortcuts (Ctrl+K / Escape).
        await page.keyboard.press("Control+k");
        const palette = page.locator(".paletteField");
        await palette.waitFor({ state: "visible" });
        await expectVisibleFocus("Palette search input");
        await page.keyboard.press("Escape");
        await until(
          "palette closes on Escape",
          async () => (await palette.count()) === 0,
        );

        // 4. Navigate to Health via keyboard and operate range selector, daily bar chart, host row, and theme control.
        await page.locator('.relayTab[data-relay-tab="health"]').focus();
        await expectVisibleFocus("Health tab");
        await page.keyboard.press("Enter");
        await shows(page, ".relayHealth");

        const range7 = page.locator('[data-health-range="7"]');
        await range7.focus();
        await expectVisibleFocus("Health 7d range button");
        await page.keyboard.press("Enter");
        expect(await range7.getAttribute("aria-pressed")).toBe("true");

        const dayBtn = page.locator(".healthDayBtn").first();
        await dayBtn.focus();
        await expectVisibleFocus("Health daily bar button");
        await page.keyboard.press("Enter");
        expect(await dayBtn.getAttribute("aria-pressed")).toBe("true");

        const hostBtn = page.locator('[data-health-host="host-cedar"]');
        await hostBtn.focus();
        await expectVisibleFocus("Health dispatch host button");
        await page.keyboard.press("Enter");
        expect(await hostBtn.getAttribute("aria-pressed")).toBe("true");

        const hostSelect = page.locator("[data-host-filter]");
        await hostSelect.focus();
        await expectVisibleFocus("Top-bar host filter select");

        const themeSelect = page.locator(".relayTheme select");
        await themeSelect.focus();
        // `.relayTheme:has(:focus-visible)` draws the visible outline on the wrapper label.
        const themeRingVisible = await page
          .locator(".relayTheme")
          .evaluate((el) => {
            const cs = getComputedStyle(el);
            return (
              cs.outlineStyle !== "none" &&
              (Number.parseFloat(cs.outlineWidth) || 0) >= 1
            );
          });
        expect(themeRingVisible).toBe(true);

        expect(problems).toEqual([]);
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );
});

describe("Relay step 4 acceptance: end-to-end viewer-grant enforcement", () => {
  async function assertNoSecretLeakage(page: Page) {
    const text = (await page.locator("body").textContent()) ?? "";
    expect(text).not.toContain(SECRET_REPO);
    expect(text).not.toContain(SECRET_TITLE);
    expect(text).not.toContain(SECRET_QUESTION);
    expect(text).not.toContain(SECRET_ACCOUNT);
    expect(text).not.toContain("q_secret_999");
    expect(text).not.toContain("4 / 6 slots");
    expect(text).not.toContain("6 / 10 slots");
  }

  browserIt(
    "enforces viewer grants in both server and browser UI across Work, Merge, Inbox, and Health (hub-scoped mode)",
    async () => {
      const harness = await startViewerGrantHarness("hub");
      const context = await requireBrowser().newContext({ viewport: LAPTOP });
      const page = await context.newPage();
      const problems: string[] = [];
      page.on("pageerror", (error) => problems.push(error.message));

      try {
        // 1. Server API enforcement: unknown viewer is refused; guest@example.com
        // receives a hub-scoped health snapshot with fleetResourcesVisible: false
        // and no ungranted repos or fleet capacity.
        harness.setViewer("intruder@example.com");
        const intruderRes = await fetch(`${harness.origin}/state`);
        expect(intruderRes.status).toBe(403);

        harness.setViewer("guest@example.com");
        const stateRes = await fetch(`${harness.origin}/state`);
        expect(stateRes.status).toBe(200);
        const stateRaw = await stateRes.text();
        expect(stateRaw).toContain('"fleetResourcesVisible":false');
        expect(stateRaw).not.toContain(SECRET_REPO);
        expect(stateRaw).not.toContain(SECRET_ACCOUNT);
        expect(stateRaw).not.toContain("busySlots");

        const capRes = await fetch(`${harness.origin}/capacity`);
        expect(capRes.status).toBe(503);
        const capBody = (await capRes.json()) as {
          ok: false;
          failure: { code: string };
        };
        expect(capBody.failure.code).toBe("capacity-unavailable");

        // 2. Browser UI across all 4 Relay views for guest@example.com.
        await page.goto(`${harness.origin}/?view=work`);
        await shows(page, ".relayWork");
        expect(await page.locator(".relayWork").textContent()).toContain(
          "example-org/web",
        );
        await assertNoSecretLeakage(page);

        await openView(page, "Merge");
        await shows(page, ".pMerge");
        expect(await page.locator(".pMerge").textContent()).toContain(
          "example-org/web",
        );
        await assertNoSecretLeakage(page);

        await openView(page, "Inbox");
        await shows(page, ".pNeeds");
        expect(await page.locator(".pNeeds").textContent()).toContain(
          INBOX_QUESTION_ID,
        );
        await assertNoSecretLeakage(page);

        await openView(page, "Health");
        await shows(page, ".relayHealth");
        expect(
          await page
            .locator(".relayHealth")
            .getAttribute("data-fleet-resources-visible"),
        ).toBe("false");
        expect(
          await page.locator('[data-health-metric="merges"]').count(),
        ).toBe(1);
        expect(await page.locator("[data-health-fleet-hidden]").count()).toBe(
          1,
        );
        expect(
          await page
            .locator(".pCapacity")
            .getAttribute("data-fleet-visibility"),
        ).toBe("restricted");
        expect(await page.locator(".capacityAccount").count()).toBe(0);
        await assertNoSecretLeakage(page);

        // 3. Owner viewer on the exact same server sees all repositories and full fleet capacity.
        harness.setViewer("owner@example.com");
        await page.goto(`${harness.origin}/?view=capacity`);
        await shows(page, ".relayHealth");
        expect(
          await page
            .locator(".relayHealth")
            .getAttribute("data-fleet-resources-visible"),
        ).toBe("true");
        expect(
          await page.locator("[data-health-capacity-label]").textContent(),
        ).toContain("6 / 10 slots");
        expect(await page.locator(".capacityAccount").count()).toBeGreaterThan(
          0,
        );
        expect((await page.locator("body").textContent()) ?? "").toContain(
          SECRET_ACCOUNT,
        );

        await openView(page, "Inbox");
        await shows(page, ".pNeeds");
        expect((await page.locator(".pNeeds").textContent()) ?? "").toContain(
          SECRET_REPO,
        );

        expect(problems).toEqual([]);
      } finally {
        await context.close();
        harness.stop();
      }
    },
    TIMEOUT,
  );

  browserIt(
    "enforces viewer grants on standalone local serveDashboard without triggering token-refused screen on Health",
    async () => {
      const harness = await startViewerGrantHarness("local");
      const context = await requireBrowser().newContext({ viewport: LAPTOP });
      const page = await context.newPage();
      const problems: string[] = [];
      page.on("pageerror", (error) => problems.push(error.message));

      try {
        harness.setViewer("guest@example.com");
        const stateRes = await fetch(`${harness.origin}/state`);
        expect(stateRes.status).toBe(200);
        const stateRaw = await stateRes.text();
        expect(stateRaw).not.toContain(SECRET_REPO);
        expect(stateRaw).not.toContain(SECRET_ACCOUNT);
        expect(stateRaw).not.toContain("busySlots");

        const capRes = await fetch(`${harness.origin}/capacity`);
        expect(capRes.status).toBe(403);
        const capBody = (await capRes.json()) as {
          ok: false;
          failure: { code: string };
        };
        expect(capBody.failure.code).toBe("viewer-refused");

        await page.goto(`${harness.origin}/?view=capacity`);
        await shows(page, ".pCapacity");
        // Must NOT bounce to full-page Refused screen on 403 viewer-refused from /capacity.
        expect(await page.locator(".relayNav").isVisible()).toBe(true);
        await until(
          "Health and Capacity views mark fleet visibility restricted after viewer-refused",
          async () =>
            (await page
              .locator(".relayHealth")
              .getAttribute("data-fleet-resources-visible")) === "false" &&
            (await page
              .locator(".pCapacity")
              .getAttribute("data-fleet-visibility")) === "restricted",
        );
        expect(await page.locator("[data-health-fleet-hidden]").count()).toBe(
          1,
        );
        expect(await page.locator(".capacityAccount").count()).toBe(0);
        await assertNoSecretLeakage(page);

        await openView(page, "Work");
        await shows(page, ".relayWork");
        expect(await page.locator(".relayWork").textContent()).toContain(
          "example-org/web",
        );
        await assertNoSecretLeakage(page);

        // Owner viewer on the same local server can read /capacity cleanly.
        harness.setViewer("owner@example.com");
        const ownerCapRes = await fetch(`${harness.origin}/capacity`);
        expect(ownerCapRes.status).toBe(200);

        expect(problems).toEqual([]);
      } finally {
        await context.close();
        harness.stop();
      }
    },
    TIMEOUT,
  );
});
