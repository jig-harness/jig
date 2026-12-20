/**
 * fleet-health-reads.test.ts — fleet-health's REST fallbacks across runs.
 *
 * A run reads each candidate pull request's reviews, conversation comments,
 * changed files and document from GitHub when the hub holds no usable copy.
 * Those reads are conditional: a second run over an overlapping window sends
 * each page with the ETag the first run kept, and GitHub answers an unchanged
 * page `304 Not Modified`, which costs no primary rate limit. Only a pull
 * request new to the window, or one whose pages changed, is charged.
 *
 * No network: a fake `gh` plays GitHub, answering `304` exactly when the
 * request carries the page's current ETag.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as trusted from "../../../packages/harness/src/shared/trusted-authors.ts";
import { forgeRearmReader } from "../../../packages/harness/src/skills/drive-pr/lib/fleet-health-rearms.ts";
import { restGet } from "../../../packages/harness/src/skills/drive-pr/lib/fleet-health-reads.ts";
import {
  fetchPrBody,
  fetchPrFiles,
  fetchReviewedHeads,
  type Gh,
} from "../../../packages/harness/src/skills/drive-pr/lib/fleet-health-sources.ts";

const REPO = { owner: "o", name: "r" };

interface Page {
  etag: string;
  body: unknown;
}

/** GitHub's pages for pull request `pr`; `version` stands for its content. */
function pagesOf(pr: number, version = 1): Record<string, Page> {
  const etag = `"${pr}-${version}"`;
  return {
    [`repos/o/r/pulls/${pr}/reviews?per_page=100&page=1`]: {
      etag,
      body: Array.from({ length: version }, (_, i) => ({
        id: i + 1,
        commit_id: `c${pr}-${i}`,
      })),
    },
    [`repos/o/r/issues/${pr}/comments?per_page=100&page=1`]: {
      etag,
      body: [
        {
          id: 1,
          body: "looks good",
          updated_at: "2026-09-05T00:00:00Z",
          author_association: "NONE",
          user: { login: "someone" },
        },
      ],
    },
    [`repos/o/r/pulls/${pr}/files?per_page=100&page=1`]: {
      etag,
      body: [{ filename: `f${pr}.ts`, additions: 2, deletions: 1 }],
    },
    [`repos/o/r/pulls/${pr}`]: { etag, body: { body: `Closes #${pr}` } },
  };
}

/** A fake GitHub over `pages`, recording which requests it charged. */
function fakeGitHub(pages: Map<string, Page>) {
  const charged: string[] = [];
  const free: string[] = [];
  const gh = (async (args: string[]) => {
    const path = args[args.length - 1] ?? "";
    const page = pages.get(path);
    const validator = args
      .find((a) => a.startsWith("If-None-Match: "))
      ?.slice("If-None-Match: ".length);
    const answer = (code: number, stdout: string) => ({
      code,
      stdout,
      stderr: "",
      timedOut: false,
      bufferExceeded: false,
      spawnFailed: false,
      stderrTail: "",
    });
    if (page === undefined) {
      charged.push(path);
      return answer(1, "HTTP/2.0 404 Not Found\r\n\r\n{}");
    }
    if (validator === page.etag) {
      free.push(path);
      // `gh api` exits 1 on a 304; the status line decides.
      return answer(
        1,
        `HTTP/2.0 304 Not Modified\r\nEtag: ${page.etag}\r\n\r\n`,
      );
    }
    charged.push(path);
    return answer(
      0,
      `HTTP/2.0 200 OK\r\nEtag: ${page.etag}\r\n\r\n${JSON.stringify(page.body)}`,
    );
  }) as unknown as Gh;
  return { gh, charged, free };
}

let dir = "";
let login: ReturnType<typeof spyOn>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fleet-health-reads-"));
  login = spyOn(trusted, "readGitHubRepositoryLogin").mockResolvedValue("me");
});

afterEach(() => {
  login.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

/** One run's GitHub fallback reads of `prs`, as a fresh process makes them. */
async function run(gh: Gh, prs: readonly number[]) {
  const get = restGet(gh, () => dir);
  const rearms = forgeRearmReader("o/r", get);
  const out: unknown[] = [];
  for (const pr of prs) {
    out.push(
      await fetchReviewedHeads(REPO, pr, gh, undefined, get),
      await rearms(pr),
      await fetchPrFiles(REPO, pr, gh, undefined, get),
      await fetchPrBody(REPO, pr, gh, undefined, get),
    );
  }
  return out;
}

test("a second run over an overlapping window is charged only for the pull requests new or changed since the first", async () => {
  const pages = new Map([1, 2, 3].flatMap((pr) => Object.entries(pagesOf(pr))));
  const first = fakeGitHub(pages);
  const firstRead = await run(first.gh, [1, 2, 3]);
  expect(first.charged).toHaveLength(12);
  expect(first.free).toEqual([]);
  expect(firstRead.slice(0, 4)).toEqual([
    1,
    [],
    [{ path: "f1.ts", additions: 2, deletions: 1 }],
    "Closes #1",
  ]);

  // The same population again, nothing changed: every request is a 304.
  const again = fakeGitHub(pages);
  expect(await run(again.gh, [1, 2, 3])).toEqual(firstRead);
  expect(again.charged).toEqual([]);
  expect(again.free).toHaveLength(12);

  // The window moves on: #1 leaves it, #4 joins, and #3 took a new review.
  for (const [path, page] of Object.entries(pagesOf(3, 2)))
    if (path.includes("/reviews?")) pages.set(path, page);
  for (const [path, page] of Object.entries(pagesOf(4))) pages.set(path, page);
  const moved = fakeGitHub(pages);
  const movedRead = await run(moved.gh, [2, 3, 4]);
  expect(moved.charged.sort()).toEqual(
    [
      "repos/o/r/pulls/3/reviews?per_page=100&page=1",
      ...Object.keys(pagesOf(4)),
    ].sort(),
  );
  expect(moved.free).toHaveLength(7);
  // #3's changed reviews are read fresh, not taken from the kept page.
  expect(movedRead[4]).toBe(2);
});

test("with no cache kept, every read is a plain one", async () => {
  const pages = new Map(Object.entries(pagesOf(1)));
  for (let i = 0; i < 2; i++) {
    const github = fakeGitHub(pages);
    const get = restGet(github.gh, () => null);
    expect(await fetchReviewedHeads(REPO, 1, github.gh, undefined, get)).toBe(
      1,
    );
    expect(github.charged).toHaveLength(1);
    expect(github.free).toEqual([]);
  }
});
