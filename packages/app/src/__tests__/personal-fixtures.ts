// Scope: a Hub view, a GitHub and a device unlock held in memory, for tests of
// the writes a person sends from the browser.
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import { CredentialVault, type VaultHost } from "../credential-vault.ts";
import type { GitHubFetch } from "../github.ts";
import { type LiveState, LiveViewer } from "../live-viewer.ts";
import {
  type LocalUnlock,
  toBase64Url,
  UnlockError,
  type UnlockKey,
} from "../local-unlock.ts";
import { type PageConditions, PersonalWrites } from "../personal-write.ts";
import { ViewerProtocol } from "../protocol.ts";
import { utcText } from "../wall-time.ts";
import { browser } from "./binding.ts";
import { hello, NOW, snapshot } from "./fixtures.ts";

export const TOKEN = `github_pat_${"A1".repeat(20)}`;
export const REPO = "example/app";
const DIGEST = `sha256:16b74bb8ddf6${"0".repeat(52)}`;

export const question: ViewerInboxItem = {
  inboxId: "inb-8",
  workId: "w8",
  repoId: REPO,
  category: "needs-decision",
  summary: "Include the draft?",
  createdAtMs: NOW - 60_000,
  occurrenceId: "park8",
  questionDigest: DIGEST,
  decision: {
    occurrenceId: "park8",
    questionDigest: DIGEST,
    receiver: `drive@${REPO}#8`,
    destination: {
      kind: "pull",
      forgeId: "forge",
      repoId: REPO,
      pullId: "PR_8",
      prNumber: 8,
    },
    key: "scope",
    framingDigest: "16b74bb8ddf6",
    framing: {
      schema: "parked-decision/v1",
      class: "scope",
      call: {
        id: "a",
        question: "Include the draft?",
        options: [
          {
            id: "yes",
            name: "Include",
            summary: "Add **it**",
            pay: ["Review"],
          },
          { id: "no", name: "Wait", summary: "Defer it", pay: ["Delay"] },
        ],
        recommended: "no",
        why: "Review is pending",
      },
      steps: [],
      alreadyDone: "Prepared the draft",
    },
  },
};

const tracker = { trackerInstanceId: "tracker", namespace: REPO };
export const done: ViewerRowUpdate = {
  workId: "w4",
  repoId: REPO,
  issueKey: "4",
  issueRef: { ...tracker, issueId: "I_4", issueKey: "4" },
  state: "closed",
  workflowState: "done",
  evidenceRevision: 3,
  updatedAtMs: NOW,
};
export const issue: ViewerRowUpdate = {
  workId: "w5",
  repoId: REPO,
  issueKey: "5",
  issueRef: { ...tracker, issueId: "I_5", issueKey: "5" },
  title: "Add the export",
  state: "queued",
  workflowState: "queued",
  assignee: null,
  blockedBy: [{ ...tracker, issueId: "I_4", issueKey: "4" }],
  evidenceRevision: 12,
  updatedAtMs: NOW,
};

interface Comment {
  user: { login: string } | null;
  body: string;
  html_url?: string;
  /** When it was last edited; the fixture's present when left out. */
  updated_at?: string;
}
/** GitHub writes times to the second. */
export const second = (ms: number) => `${utcText(ms).slice(0, 19)}Z`;

/** GitHub as Relay sees it, with every request kept for the test to read. */
export class FakeGitHub {
  user = { id: 41, login: "Person" };
  balance = { limit: 5_000, remaining: 4_000 };
  pull = { id: 800, node_id: "PR_8", state: "open", repo: REPO };
  issue: { id: number; node_id: string; state: string; assignees: string[] } = {
    id: 500,
    node_id: "I_5",
    state: "open",
    assignees: [],
  };
  blockers: string[] = [];
  labels: string[] = [];
  issueRepo = REPO;
  /** Whether no request gets through. */
  down = false;
  comments: Comment[] = [];
  /** What a write does instead of answering normally. */
  onWrite: (() => Promise<Response> | Response) | undefined;
  readonly calls: { method: string; url: string; init: RequestInit }[] = [];

  get writes() {
    return this.calls.filter(({ method }) => method !== "GET");
  }

  readonly fetch: GitHubFetch = async (url, init) => {
    const method = init.method ?? "GET";
    this.calls.push({ method, url, init });
    if (this.down) throw new TypeError("connection lost");
    const { pathname, searchParams } = new URL(url);
    if (method === "GET")
      return Response.json(this.#read(pathname, searchParams));
    const body = JSON.parse(String(init.body));
    const comments = pathname.endsWith("/comments");
    if (comments)
      this.comments.push({ user: this.user, body: String(body.body) });
    else if (pathname.endsWith("/labels")) this.labels.push(...body.labels);
    else this.issue.assignees.push(...body.assignees);
    if (this.onWrite) return this.onWrite();
    return Response.json(
      comments
        ? { html_url: `https://github.com/${REPO}/pull/8#issuecomment-1` }
        : pathname.endsWith("/labels")
          ? this.labels.map((name) => ({ name }))
          : { assignees: this.#assignees() },
      { status: 201 },
    );
  };

  #assignees() {
    return this.issue.assignees.map((login) => ({ login }));
  }

  #read(path: string, query: URLSearchParams): unknown {
    if (path === "/user") return this.user;
    if (path === "/rate_limit")
      return {
        resources: { core: { ...this.balance, reset: NOW / 1_000 + 3_600 } },
      };
    if (path.endsWith("/comments"))
      return this.comments
        .map((comment) => ({ updated_at: second(NOW), ...comment }))
        .filter(({ updated_at }) => updated_at >= (query.get("since") ?? ""));
    if (path.endsWith("/dependencies/blocked_by"))
      return this.blockers.map((state) => ({ state }));
    const { repo, ...pull } = this.pull;
    return path.includes("/pulls/")
      ? {
          ...pull,
          number: 8,
          assignees: [],
          base: { repo: { full_name: repo } },
        }
      : {
          ...this.issue,
          number: 5,
          assignees: this.#assignees(),
          labels: this.labels.map((name) => ({ name })),
          repository_url: `https://api.github.com/repos/${this.issueRepo}`,
        };
  }
}

/** A device unlock with real encryption and a key only its handle recovers. */
class FakeUnlock implements LocalUnlock {
  readonly #keys = new Map<string, UnlockKey>();
  fails = false;
  prompts = 0;

  async enroll() {
    this.prompts += 1;
    if (this.fails) throw new UnlockError("unavailable");
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const secret = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
      "encrypt",
      "decrypt",
    ]);
    const algorithm = (iv: Uint8Array<ArrayBuffer>, context: string) => ({
      name: "AES-GCM",
      iv,
      additionalData: new TextEncoder().encode(context),
    });
    const key: UnlockKey = {
      async seal(plain, context) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const data = await crypto.subtle.encrypt(
          algorithm(iv, context),
          secret,
          new TextEncoder().encode(plain),
        );
        return {
          iv: toBase64Url(iv),
          data: toBase64Url(new Uint8Array(data)),
        };
      },
      async open({ iv, data }, context) {
        const bytes = (text: string) =>
          Uint8Array.fromBase64(text, { alphabet: "base64url" });
        return new TextDecoder().decode(
          await crypto.subtle.decrypt(
            algorithm(bytes(iv), context),
            secret,
            bytes(data),
          ),
        );
      },
    };
    const handle = { id: `device-${this.#keys.size}`, salt: "salt" };
    this.#keys.set(handle.id, key);
    return { handle, key };
  }

  async open(handle: { id: string }) {
    this.prompts += 1;
    const key = this.#keys.get(handle.id);
    if (!key || this.fails) throw new UnlockError("unavailable");
    return key;
  }
}

class MemoryStorage {
  readonly entries = new Map<string, string>();
  getItem = (key: string) => this.entries.get(key) ?? null;
  setItem = (key: string, value: string) => {
    this.entries.set(key, value);
  };
  removeItem = (key: string) => {
    this.entries.delete(key);
  };
  get text() {
    return JSON.stringify([...this.entries]);
  }
}

export function vaultFixture(host: Partial<VaultHost> = {}) {
  const github = new FakeGitHub();
  const unlock = new FakeUnlock();
  const storage = new MemoryStorage();
  const time = { wall: NOW, elapsed: 0 };
  const vault = new CredentialVault({
    storage,
    unlock,
    phone: () => true,
    address: () => ({ protocol: "https:", hostname: "relay.example" }),
    transport: github.fetch,
    wall: () => time.wall,
    elapsed: () => time.elapsed,
    ...host,
  });
  return { github, unlock, storage, time, vault };
}

export const newCredential = {
  token: TOKEN,
  owners: "",
  dispatchTo: "factory",
  cannotMerge: true,
};

/** Grants every lock at once, as a browser with one tab does. */
export function locks(free = true): LockManager {
  return {
    request: async (
      _name: string,
      optionsOrWork: LockOptions | ((lock: Lock | null) => Promise<unknown>),
      maybeWork?: (lock: Lock | null) => Promise<unknown>,
    ) => {
      const work =
        typeof optionsOrWork === "function" ? optionsOrWork : maybeWork;
      return await work?.(free ? ({ name: "lock" } as Lock) : null);
    },
  } as unknown as LockManager;
}

/** An open account, a live view and the writes that join them. */
export async function writesFixture(page: Partial<PageConditions> = {}) {
  const fixture = vaultFixture();
  const viewer = new LiveViewer(new ViewerProtocol(browser));
  const view = {
    cursor: snapshot.cursor,
    streamSeq: snapshot.streamSeq,
    health: snapshot.health,
    rows: new Map([done, issue].map((row) => [row.workId, row])),
    inbox: new Map([[question.inboxId, question]]),
  };
  let state: LiveState = {
    authority: hello,
    view,
    phase: "live",
    confirmedAtMs: NOW,
    current: true,
    problem: undefined,
    diagnostic: undefined,
    dataVersion: 1,
    scopeEpoch: 0,
    now: NOW,
  };
  Object.defineProperty(viewer, "state", { get: () => state });
  const hub: {
    item: ViewerInboxItem | undefined;
    row: ViewerRowUpdate;
  } = { item: question, row: issue };
  viewer.inboxItem = async () => hub.item;
  Object.defineProperty(viewer, "show", {
    value: async () => ({ row: hub.row }),
    writable: true,
  });
  const writes = new PersonalWrites(viewer, fixture.vault, {
    address: () => ({ protocol: "https:", hostname: "relay.example" }),
    phone: () => true,
    present: () => true,
    locks: locks(),
    storage: fixture.storage,
    ...page,
  });
  writes.bind(hello);
  if (!(await fixture.vault.add(newCredential)))
    throw new Error(fixture.vault.state.problem);
  fixture.github.calls.length = 0;
  return {
    ...fixture,
    viewer,
    hub,
    writes,
    get state() {
      return state;
    },
    set(next: Partial<LiveState>) {
      state = { ...state, ...next, dataVersion: state.dataVersion + 1 };
      return state;
    },
    rows(...rows: ViewerRowUpdate[]) {
      return this.set({
        view: { ...view, rows: new Map(rows.map((row) => [row.workId, row])) },
      });
    },
  };
}
