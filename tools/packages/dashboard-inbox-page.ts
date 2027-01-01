// Scope: the dashboard's page in a browser over a stand-in for the Hub's live
// view, whose Inbox a test fills and changes.
import { strict as assert } from "node:assert";
import { basename, join } from "node:path";
import type { Window } from "happy-dom";
import type { Browser, BrowserContextOptions, Page } from "playwright-core";
import type {
  ViewerInboxItem,
  ViewerRowUpdate,
} from "../../packages/protocol/src/contract/entry.ts";
import type { InboxMessage } from "../../packages/protocol/src/inbox-post.ts";

const ORIGIN = "https://inbox.example";
const SOURCE = join(import.meta.dirname, "../../packages/app/src");

/** What the Hub sends. The clock of the page stands at `NOW`. */
export interface Shown {
  readonly items: readonly ViewerInboxItem[];
  /** The live rows, which are also what the Hub lists. */
  readonly rows?: readonly ViewerRowUpdate[];
  /** What the person may do, unless it is to read, operate and merge. */
  readonly capabilities?: readonly string[];
  /** The logins of the person at GitHub. */
  readonly logins?: readonly string[];
  /** The login of the person at each owner, as a newer Hub tells it. */
  readonly reviewLogins?: readonly {
    readonly source: string;
    readonly id: string;
    readonly owners: readonly string[];
  }[];
  /** The readable scope from hello, including repositories with no live rows. */
  readonly repositories?: readonly string[];
  readonly degraded?: readonly string[];
  readonly messages?: readonly InboxMessage[];
  /** How many messages and questions the Hub left out of `messages`. */
  readonly more?: number;
  readonly now?: number;
  readonly pageLimit?: number;
}
export const NOW = Date.UTC(2026, 11, 28, 9);

const entryText = (source: string) => `
import { mountRelay } from "${source}/relay.ts";
import { ViewerRefusal } from "${source}/protocol.ts";
const listeners = new Set();
let messages = [];
let more = 0;
let state = {
  authority: {
    grantRevision: 1, grantExpiresAtMs: ${NOW} + 3600000,
    scopeDigest: "sha256:" + "a".repeat(64), serverTimeMs: ${NOW},
    instanceId: "hub", principalId: "viewer", principalKind: "human",
    fleetScope: "none", capabilities: ["work.read", "work.operate", "work.merge"],
  },
  kept: false, current: true, confirmedAtMs: ${NOW}, phase: "live",
  now: ${NOW}, scopeEpoch: 1, dataVersion: 1,
};
let answer, pageLimit;
const viewer = {
  get state() { return state; },
  capacityFrom: 0,
  subscribe(listener) {
    listeners.add(listener);
    listener(state);
    return () => listeners.delete(listener);
  },
  setActive() {},
  dispose() { listeners.clear(); },
  forgetDevice: async () => undefined,
  openWork: { confirmed: () => false, set() {} },
  list: async ({ pageCursor }) => {
    const rows = [...state.view.rows.values()];
    const start = pageCursor ? Number(pageCursor) : 0;
    const items = rows.slice(start, pageLimit ? start + pageLimit : rows.length);
    const end = start + items.length;
    return {
      ...state.authority, items,
      page: { hasMore: end < rows.length, nextCursor: end < rows.length ? String(end) : null,
        limit: pageLimit ?? 200, watermarkRevision: 1, totalEstimate: rows.length },
    };
  },
  show: async (workId) => {
    const row = state.view.rows.get(workId);
    return row ? { row } : new Promise(() => {});
  },
  merge: async (workId) => {
    const row = state.view.rows.get(workId);
    if (!row) return new Promise(() => {});
    const isReady = row.mergeReadiness === "ready";
    const item = {
      workId, repoId: row.repoId, prNumber: row.prNumber, title: row.title,
      evidenceRevision: row.evidenceRevision, headSha: "a".repeat(40),
      baseRef: "main", whenReady: "unavailable",
      comparison: { baseSha: "b".repeat(40), files: [], checks: [] },
      button: isReady ? "merge" : "none", waitsFor: isReady ? [] : ["checks"],
    };
    return { ...state.authority, items: [item] };
  },
  publication: () => new Promise(() => {}),
  status: async (kind) => {
    if (kind !== "inbox.list") return new Promise(() => {});
    return { serverTimeMs: ${NOW}, messages, more };
  },
  change: async (kind) => {
    // A Hub without topics.
    if (kind === "decision.list" || kind === "task.list")
      throw new ViewerRefusal("not-found");
    const fate = await answer;
    if (fate === "refused") throw new ViewerRefusal("hub-busy");
    if (fate === "lost") throw new Error("reply lost");
    return { requestId: "req-1", state: "recorded", recordedAtMs: ${NOW} };
  },
};
window.holdAnswer = () => { answer = new Promise((resolve) => {
  window.replyToAnswer = resolve;
}); };
window.showInbox = (shown) => {
  messages = shown.messages ?? messages;
  more = shown.more ?? more;
  pageLimit = shown.pageLimit;
  state = {
    ...state,
    authority: {
      ...state.authority,
      capabilities: shown.capabilities ?? state.authority.capabilities,
      repositories: shown.repositories ?? [...new Set((shown.rows ?? []).map(({ repoId }) => repoId))],
      workIdentities: (shown.logins ?? []).map((id) => ({
        source: "github.com", id,
      })),
      reviewLogins: shown.reviewLogins,
    },
    dataVersion: state.dataVersion + 1,
    now: shown.now ?? state.now,
    confirmedAtMs: shown.now ?? state.confirmedAtMs,
    view: {
      cursor: "c", streamSeq: state.dataVersion, serverTimeMs: ${NOW},
      health: {
        quarantineActive: false, activeHosts: 0, escalatedEffects: 0,
        degradedSources: shown.degraded ?? [],
      },
      rows: new Map((shown.rows ?? []).map((row) => [row.workId, row])),
      inbox: new Map(shown.items.map((item) => [item.inboxId, item])),
    },
  };
  for (const listener of listeners) listener(state);
};
window.showInbox(window.firstInbox);
mountRelay(document.getElementById("page"), viewer);
`;

async function bundle(directory: string, source: string) {
  const entry = join(directory, "inbox-page.js");
  await Bun.write(entry, entryText(source));
  const built = await Bun.build({
    entrypoints: [entry, join(source, "styles.css")],
  });
  const textOf = (kind: string) =>
    built.outputs.find(({ path }) => path.endsWith(kind))?.text();
  const [script, style] = await Promise.all([textOf(".js"), textOf(".css")]);
  const font = built.outputs.find(({ path }) => path.endsWith(".ttf"));
  assert(script && style && font, "the page builds");
  return {
    script,
    style,
    fontPath: `/${basename(font.path)}`,
    font: Buffer.from(await font.arrayBuffer()),
  };
}

/** Builds the page once in `directory`. Each `open` is a visit of its own. */
export async function inboxPages(
  browser: Browser,
  directory: string,
  source = SOURCE,
) {
  const { script, style, fontPath, font } = await bundle(directory, source);
  const open = async (
    hash: string,
    shown: Shown,
    options: BrowserContextOptions = {},
  ): Promise<Page> => {
    const page = await browser.newPage({
      serviceWorkers: "block",
      ...options,
    });
    const files: Record<string, readonly [string, string | Buffer]> = {
      "/": [
        "text/html",
        `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Jig</title><link rel="stylesheet" href="/page.css"><div id="page"></div><script>window.firstInbox = ${JSON.stringify(shown).replaceAll("<", "\\u003c")}</script><script type="module" src="/page.js"></script></html>`,
      ],
      "/page.js": ["text/javascript", script],
      "/page.css": ["text/css", style],
      [fontPath]: ["font/ttf", font],
    };
    await page.route(`${ORIGIN}/**`, async (route) => {
      const file = files[new URL(route.request().url()).pathname];
      await route.fulfill(
        file ? { contentType: file[0], body: file[1] } : { status: 404 },
      );
    });
    await page.goto(`${ORIGIN}/${hash}`);
    await page
      .locator(".inbox-list")
      .waitFor({ state: "attached", timeout: 8_000 });
    // Until the page's own font is here, widths are those of the host's fonts.
    const fonts = await page.evaluate(async () => {
      const { document } = globalThis as unknown as {
        document: { fonts: { load(font: string): Promise<unknown[]> } };
      };
      return (await document.fonts.load("15px Manrope")).length;
    });
    assert(fonts > 0, "the page has its font");
    return page;
  };
  return { open };
}

/** The Hub sends another state of the Inbox to an open page. */
export const change = (page: Page, shown: Shown): Promise<void> =>
  page.evaluate((next) => {
    (globalThis as unknown as { showInbox(shown: unknown): void }).showInbox(
      next,
    );
  }, shown);

/** Defers the next answer so a test can inspect the pending card. */
export async function holdAnswer(page: Page) {
  await page.evaluate(() => {
    (globalThis as unknown as { holdAnswer(): void }).holdAnswer();
  });
  return (fate: "refused" | "lost" | "recorded") =>
    page.evaluate((fate) => {
      (
        globalThis as unknown as { replyToAnswer(fate: string): void }
      ).replyToAnswer(fate);
    }, fate);
}

const targets = [
  ".app-bar, .app-bar :is(a, button, .app-controls, .tab-label)",
  ".relay-nav",
  ".page-heading, .page-heading :is(a, button, h1)",
  ".inbox-tab-bar, .inbox-tabs, .inbox-tabs :is(a, .tab-label)",
  ".inbox-count-scope, .inbox-coverage",
  ".inbox-tab-bar + section .inbox-message",
  ".inbox-row, .inbox-row a",
  ".inbox-list section a",
  ".work-detail :is(a, button, input, label)",
].join(", ");

/** Where the page is scrolled to and where everything a finger can hit stands. */
export async function geometry(page: Page) {
  // One call, so that every place is of the same layout.
  return await page.locator(targets).evaluateAll((nodes) => {
    const { scrollX, scrollY, document } = globalThis as unknown as Window;
    const scroll = [
      scrollY,
      document.querySelector(".work-detail")?.scrollTop,
      scrollX,
      document.querySelector(".relay-nav")?.scrollLeft,
    ] as const;
    const controls = nodes
      .filter((node) => node.getClientRects().length)
      .map((node) => {
        const { x, y, width, height } = node.getBoundingClientRect();
        const hit = document.elementFromPoint(x + width / 2, y + height / 2);
        const part = node.matches(".inbox-tabs")
          ? "tabs"
          : node.matches(".relay-nav")
            ? "menu"
            : node.matches(".inbox-row a")
              ? "row"
              : undefined;
        return { x, y, width, height, hit: !!hit && node.contains(hit), part };
      });
    return { scroll, controls };
  });
}
