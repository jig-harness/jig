/**
 * Trusted automation's cold-path manifest blob reads: the base and head
 * package.json documents read through `ghApiJson` under the shared read
 * deadline, bounded in number and size, failing closed, and kept with the
 * automation read for the same `(slug, pr, head, baseOid)`.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as proc from "../../../plugin/shared/drive/proc.ts";
import type { RunResult } from "../../../plugin/shared/drive/proc.ts";
import { ok } from "../../../plugin/shared/outcome.ts";
import {
  DEFAULT_TRUSTED_PATHS,
  type TrustedAuthor,
  trustVerdict,
} from "../../../packages/harness/src/shared/drive/trusted-automation.ts";
import type {
  ForgeFacts,
  ReadyRules,
} from "../../../packages/harness/src/skills/drive-pr/lib/merge-ready.ts";
import {
  AUTOMATION_CACHE_PREFIX,
  type AutomationCache,
  MAX_MANIFEST_BLOBS,
  MAX_MANIFEST_BYTES,
  automationFor,
} from "../../../packages/harness/src/skills/drive-pr/lib/trusted-automation-read.ts";
import * as time from "../../../plugin/shared/time.ts";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const NEXT_BASE = "c".repeat(40);
const SLUG = "o/r";
const PR = 7;

const unrestricted: TrustedAuthor = {
  login: "renovate[bot]",
  paths: DEFAULT_TRUSTED_PATHS,
  defaultPaths: true,
  updateTypes: null,
  signed: true,
  committers: ["host-person"],
};

const rulesFor = (entry: TrustedAuthor) =>
  ({
    reviewerApp: "reviewer",
    trustedAutomation: ok([entry]),
  }) as unknown as ReadyRules;

/** An entry that sets `update_types`, so the manifests are compared. */
const rules = rulesFor({ ...unrestricted, updateTypes: ["patch"] });
const unrestrictedRules = rulesFor(unrestricted);

const forgeFacts = (baseOid: string, head = HEAD) =>
  ({
    number: PR,
    head,
    author: "renovate[bot]",
    authorAssociation: "NONE",
    crossRepository: false,
    reviews: [],
    baseOid,
  }) as unknown as ForgeFacts;

const memoryCache = () => {
  const rows = new Map<string, unknown>();
  const cache: AutomationCache & { keys: string[] } = {
    keys: [],
    get: <T>(key: string) => (rows.get(key) ?? null) as T | null,
    set: (key, value) => {
      cache.keys.push(key);
      rows.set(key, value);
    },
  };
  return cache;
};

const manifest = (
  dependencies: Record<string, string> = { "left-pad": "^1.2.3" },
) => JSON.stringify({ name: "left-pad", dependencies });

const blob = (text: string, over: Record<string, unknown> = {}) => ({
  type: "file",
  encoding: "base64",
  size: Buffer.byteLength(text),
  content: Buffer.from(text).toString("base64"),
  ...over,
});

const success = (value: unknown): RunResult => ({
  code: 0,
  stdout: JSON.stringify(value),
  stderr: "",
  stderrTail: "",
  timedOut: false,
  bufferExceeded: false,
  spawnFailed: false,
});

const failure = (stderr = "gh: boom"): RunResult => ({
  code: 1,
  stdout: "",
  stderr,
  stderrTail: stderr,
  timedOut: false,
  bufferExceeded: false,
  spawnFailed: false,
});

const fileList = (count = 1) => [
  ...Array.from({ length: count }, (_, i) => ({
    filename: count === 1 ? "package.json" : `dir${i}/package.json`,
    status: "modified",
  })),
  { filename: "pnpm-lock.yaml", status: "modified" },
];

let calls: Array<{ path: string; timeoutSec: number | undefined }>;
let answer: (path: string) => RunResult;
let restoreCall: () => void;
let restoreClock: (() => void) | null = null;

beforeEach(() => {
  calls = [];
  const spy = spyOn(proc, "ghCall");
  spy.mockImplementation(
    async (args: string[], opts?: { timeoutSec?: number }) => {
      const path = args.at(-1) ?? "";
      calls.push({ path, timeoutSec: opts?.timeoutSec });
      return answer(path);
    },
  );
  restoreCall = () => spy.mockRestore();
});

afterEach(() => {
  restoreCall();
  restoreClock?.();
  restoreClock = null;
});

const standardAnswer =
  (
    over: {
      base?: string;
      head?: string;
      before?: string;
      after?: string;
      files?: unknown[];
      content?: (ref: string, path: string) => RunResult;
    } = {},
  ) =>
  (path: string): RunResult => {
    const base = over.base ?? BASE;
    const head = over.head ?? HEAD;
    if (path === `repos/${SLUG}/pulls/${PR}`)
      return success({
        head: { sha: head },
        base: { sha: base },
        changed_files: (over.files ?? fileList()).length,
        commits: 1,
      });
    if (path.startsWith(`repos/${SLUG}/pulls/${PR}/files`))
      return success(over.files ?? fileList());
    if (path.startsWith(`repos/${SLUG}/pulls/${PR}/commits`))
      return success([
        {
          sha: head,
          author: { login: "renovate[bot]" },
          committer: { login: "renovate[bot]" },
          commit: { verification: { verified: true } },
        },
      ]);
    if (path.startsWith(`repos/${SLUG}/contents/`)) {
      const [route, query] = path.split("?ref=");
      const ref = query ?? "";
      if (over.content !== undefined) return over.content(ref, route ?? "");
      const text =
        ref === base ? (over.before ?? manifest()) : (over.after ?? manifest());
      return success(blob(text));
    }
    return failure(`unexpected path ${path}`);
  };

const contentsCalls = () =>
  calls.filter((call) => call.path.includes("/contents/"));

describe("manifest blob reads", () => {
  it("reads the base and head package.json blobs and reuses them from the cache", async () => {
    answer = standardAnswer({
      before: manifest({ "left-pad": "^1.2.3" }),
      after: manifest({ "left-pad": "^1.2.4" }),
    });
    const cache = memoryCache();
    const facts = forgeFacts(BASE);
    const first = await automationFor(SLUG, facts, rules, 5, cache);
    expect(first?.ok).toBe(true);
    if (first?.ok) {
      const file = first.value.files[0];
      expect(file?.path).toBe("package.json");
      expect(file?.before).toBe(manifest({ "left-pad": "^1.2.3" }));
      expect(file?.after).toBe(manifest({ "left-pad": "^1.2.4" }));
    }
    expect(contentsCalls().map((c) => c.path)).toEqual([
      `repos/${SLUG}/contents/package.json?ref=${BASE}`,
      `repos/${SLUG}/contents/package.json?ref=${HEAD}`,
    ]);
    expect(cache.keys).toEqual([`${AUTOMATION_CACHE_PREFIX}${SLUG}:${PR}`]);
    const sent = calls.length;

    const second = await automationFor(SLUG, facts, rules, 5, cache);
    expect(second).toEqual(first);
    expect(calls.length).toBe(sent);
  });

  it("rereads the blobs when the base commit moves", async () => {
    answer = standardAnswer({ before: manifest({ "left-pad": "^1.2.2" }) });
    const cache = memoryCache();
    const first = await automationFor(SLUG, forgeFacts(BASE), rules, 5, cache);
    expect(first?.ok).toBe(true);
    expect(cache.keys.length).toBe(1);
    calls = [];

    const moved = manifest({ "left-pad": "^1.2.1" });
    answer = standardAnswer({ base: NEXT_BASE, before: moved });
    const read = await automationFor(
      SLUG,
      forgeFacts(NEXT_BASE),
      rules,
      5,
      cache,
    );
    expect(read?.ok).toBe(true);
    if (read?.ok) expect(read.value.files[0]?.before).toBe(moved);
    expect(contentsCalls().map((c) => c.path)).toEqual([
      `repos/${SLUG}/contents/package.json?ref=${NEXT_BASE}`,
      `repos/${SLUG}/contents/package.json?ref=${HEAD}`,
    ]);
  });

  it("reads no manifest blob for an entry without update types", async () => {
    answer = standardAnswer({
      files: [{ filename: "package.json", status: "added" }],
      content: () => failure("gh: Not Found"),
    });
    const facts = forgeFacts(BASE);
    const read = await automationFor(SLUG, facts, unrestrictedRules, 5);
    expect(read?.ok).toBe(true);
    if (read?.ok)
      expect(
        trustVerdict(
          {
            head: HEAD,
            author: "renovate[bot]",
            crossRepository: false,
            automation: read,
          },
          unrestricted,
        ).met,
      ).toBe(true);
    expect(contentsCalls()).toEqual([]);
  });

  it("does not reuse a read kept without manifest blobs once the entry sets update types", async () => {
    answer = standardAnswer();
    const cache = memoryCache();
    const facts = forgeFacts(BASE);
    await automationFor(SLUG, facts, unrestrictedRules, 5, cache);
    expect(cache.keys.length).toBe(1);
    expect(contentsCalls()).toEqual([]);

    const read = await automationFor(SLUG, facts, rules, 5, cache);
    expect(read?.ok).toBe(true);
    if (read?.ok) expect(read.value.files[0]?.before).toBe(manifest());
    const sent = calls.length;
    await automationFor(SLUG, facts, unrestrictedRules, 5, cache);
    expect(calls.length).toBe(sent);
  });

  it("fails closed when a manifest blob is not UTF-8 text", async () => {
    const bytes = Buffer.from('{"name":"\xff"}', "latin1");
    answer = standardAnswer({
      content: () =>
        success(
          blob("", { size: bytes.length, content: bytes.toString("base64") }),
        ),
    });
    const read = await automationFor(SLUG, forgeFacts(BASE), rules, 5);
    expect(read?.ok).toBe(false);
    if (read && !read.ok) expect(read.failure.reason).toContain("not UTF-8");
  });

  it("fails closed when a manifest blob cannot be read", async () => {
    answer = standardAnswer({
      content: (ref) =>
        ref === HEAD ? failure("gh: Server Error") : success(blob(manifest())),
    });
    const cache = memoryCache();
    const read = await automationFor(SLUG, forgeFacts(BASE), rules, 5, cache);
    expect(read?.ok).toBe(false);
    if (read && !read.ok) expect(read.failure.reason).toContain("exited 1");
    expect(cache.keys).toEqual([]);
  });

  it("fails closed when a manifest blob is over the size bound", async () => {
    answer = standardAnswer({
      content: (ref) =>
        ref === HEAD
          ? success(blob(manifest(), { size: MAX_MANIFEST_BYTES + 1 }))
          : success(blob(manifest())),
    });
    const read = await automationFor(SLUG, forgeFacts(BASE), rules, 5);
    expect(read?.ok).toBe(false);
    if (read && !read.ok) expect(read.failure.reason).toContain("byte bound");
  });

  it("fails closed when a manifest blob's content is over the size bound", async () => {
    const tooLong = `{"a":"${"x".repeat(MAX_MANIFEST_BYTES)}"}`;
    answer = standardAnswer({
      content: (ref) =>
        ref === HEAD
          ? success(
              blob(manifest(), {
                size: 2,
                content: Buffer.from(tooLong).toString("base64"),
              }),
            )
          : success(blob(manifest())),
    });
    const read = await automationFor(SLUG, forgeFacts(BASE), rules, 5);
    expect(read?.ok).toBe(false);
    if (read && !read.ok) expect(read.failure.reason).toContain("byte bound");
  });

  it("fails closed when a manifest blob is not JSON or repeats a key", async () => {
    answer = standardAnswer({
      content: (ref) =>
        ref === HEAD ? success(blob("not JSON")) : success(blob(manifest())),
    });
    const invalid = await automationFor(SLUG, forgeFacts(BASE), rules, 5);
    expect(invalid?.ok).toBe(false);
    if (invalid && !invalid.ok)
      expect(invalid.failure.reason).toContain("not JSON");

    answer = standardAnswer({
      content: (ref) =>
        ref === HEAD
          ? success(blob('{"dependencies":{"a":"^1.0.0","a":"^1.0.1"}}'))
          : success(blob(manifest())),
    });
    const ambiguous = await automationFor(SLUG, forgeFacts(BASE), rules, 5);
    expect(ambiguous?.ok).toBe(false);
    if (ambiguous && !ambiguous.ok)
      expect(ambiguous.failure.reason).toContain("repeats the key");
  });

  it("fails closed when a manifest blob has no usable file answer", async () => {
    answer = standardAnswer({
      content: (ref) =>
        ref === HEAD
          ? success({ type: "file", encoding: "none", content: "" })
          : success(blob(manifest())),
    });
    const read = await automationFor(SLUG, forgeFacts(BASE), rules, 5);
    expect(read?.ok).toBe(false);
    if (read && !read.ok)
      expect(read.failure.reason).toContain("no file content");
  });

  it("refuses more manifest blobs than the count bound before reading any", async () => {
    const tooMany = Array.from(
      { length: MAX_MANIFEST_BLOBS / 2 + 1 },
      (_, i) => ({
        filename: `dir${i}/package.json`,
        status: "modified",
      }),
    );
    answer = standardAnswer({ files: tooMany });
    const read = await automationFor(SLUG, forgeFacts(BASE), rules, 5);
    expect(read?.ok).toBe(false);
    if (read && !read.ok)
      expect(read.failure.reason).toContain("manifest bound");
    expect(contentsCalls().length).toBe(0);
  });

  it("keeps every manifest blob read inside the read's shared deadline", async () => {
    let now = 1_000_000;
    const clock = spyOn(time, "currentMs").mockImplementation(() => now);
    restoreClock = () => clock.mockRestore();
    const standard = standardAnswer();
    let pulls = 0;
    answer = (path: string): RunResult => {
      if (path === `repos/${SLUG}/pulls/${PR}`) {
        pulls++;
        // The closing pull read spends three of the five seconds.
        if (pulls === 2) now += 3_000;
      }
      if (path === `repos/${SLUG}/contents/package.json?ref=${BASE}`)
        now += 2_000;
      return standard(path);
    };
    const read = await automationFor(SLUG, forgeFacts(BASE), rules, 5);
    expect(read?.ok).toBe(false);
    if (read && !read.ok)
      expect(read.failure.reason).toContain(
        "deadline ended before package.json at the head",
      );
    const contents = contentsCalls();
    expect(contents.map((c) => c.path)).toEqual([
      `repos/${SLUG}/contents/package.json?ref=${BASE}`,
    ]);
    expect(contents[0]?.timeoutSec).toBe(2);
  });
});
