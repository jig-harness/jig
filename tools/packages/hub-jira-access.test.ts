// Scope: when a Jira site counts as readable, whatever the order in which its
// answers come in: a refusal stays until a later answer that the reader could
// use takes it back. The reader runs over a stand-in for `fetch`.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GOOD,
  ISSUE,
  ISSUE_KEY,
  openJiraReader,
  pathOf,
  PROFILE,
  PROJECT,
  SEARCH,
} from "./hub-jira-access-fixture.ts";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const refuse = (code: number) => () => Response.json({}, { status: code });

function openSite() {
  const cwd = mkdtempSync(join(tmpdir(), "jig-jira-access-"));
  directories.push(cwd);
  const state: { token: string | undefined } = { token: "token-1" };
  const answers = new Map<string, () => Response | Promise<Response>>();
  const asked: string[] = [];
  const site = openJiraReader(
    cwd,
    async (url) => {
      const path = pathOf(url);
      asked.push(path);
      return await (answers.get(path)?.() ?? Response.json(GOOD[path]?.()));
    },
    () => state.token,
  );
  return {
    ...site,
    asked,
    state,
    answers,
    /** The read of one issue, which Jira answers, and what may follow it. */
    async offersAfterOneIssue() {
      expect(await site.issue()).toBe("ready");
      return site.isReadable();
    },
    /** Hold the next answer of `path` until `release`. */
    async hold(
      path: string,
      read: () => Promise<unknown>,
      answer = () => Response.json(GOOD[path]?.()),
    ) {
      const gate = Promise.withResolvers<void>();
      const before = asked.filter((one) => one === path).length;
      answers.set(path, async () => {
        await gate.promise;
        return answer();
      });
      const done = read();
      while (asked.filter((one) => one === path).length === before)
        await Bun.sleep(1);
      answers.delete(path);
      return async () => {
        gate.resolve();
        await done;
      };
    },
  };
}

type Site = ReturnType<typeof openSite>;

/** A site that Jira answers in full. */
async function openReadable() {
  const site = openSite();
  expect(await site.changes()).toBe(true);
  expect(await site.offersAfterOneIssue()).toBe(true);
  return site;
}

/** Jira refuses `path` for one pass over the changes. */
async function refusedOnce(site: Site, path: string, code = 403) {
  site.answers.set(path, refuse(code));
  expect(await site.changes()).toBe(false);
  site.answers.delete(path);
}

for (const path of [PROFILE, SEARCH])
  test(`a read of ${path} from before a refusal does not take it back, a later one does`, async () => {
    const site = await openReadable();
    const release = await site.hold(path, site.changes);
    await refusedOnce(site, path);
    await release();
    expect(await site.offersAfterOneIssue()).toBe(false);
    expect(await site.changes()).toBe(true);
    expect(await site.offersAfterOneIssue()).toBe(true);
  });

test("an answer to a replaced token does not take a refusal back", async () => {
  const site = await openReadable();
  await refusedOnce(site, SEARCH);
  const release = await site.hold(SEARCH, site.sweep);
  site.state.token = "token-2";
  await release();
  expect(await site.offersAfterOneIssue()).toBe(false);
  expect(await site.changes()).toBe(true);
  expect(await site.offersAfterOneIssue()).toBe(true);
});

test("a late answer to a replaced token does not undo that Jira took the new one", async () => {
  const site = await openReadable();
  const release = await site.hold(SEARCH, site.sweep);
  site.state.token = "token-2";
  expect(await site.offersAfterOneIssue()).toBe(false);
  expect(await site.changes()).toBe(true);
  await release();
  expect(site.isReadable()).toBe(true);
});

for (const between of ["token-2", undefined])
  test(`a refusal counts though the file holds ${between ?? "no token"} by then, and the old token again later`, async () => {
    const site = await openReadable();
    const release = await site.hold(ISSUE, site.issue, refuse(401));
    site.state.token = between;
    await release();
    site.state.token = "token-1";
    expect(site.isReadable()).toBe(false);
    expect(await site.changes()).toBe(true);
    expect(site.isReadable()).toBe(true);
  });

for (const [path, name, body] of [
  [PROFILE, "without a time zone", {}],
  [SEARCH, "without a list of issues", {}],
  [SEARCH, "with an issue it does not describe", { issues: [{}] }],
] as const)
  test(`an answer of ${path} ${name} does not take a refusal back`, async () => {
    const site = await openReadable();
    await refusedOnce(site, path);
    site.answers.set(path, () => Response.json(body));
    expect(await site.changes()).toBe(false);
    expect(await site.offersAfterOneIssue()).toBe(false);
    site.answers.delete(path);
    expect(await site.changes()).toBe(true);
    expect(await site.offersAfterOneIssue()).toBe(true);
  });

test("after a start, empty answers do not make the site readable", async () => {
  const site = openSite();
  for (const path of [PROFILE, SEARCH])
    site.answers.set(path, () => Response.json({}));
  expect(await site.changes()).toBe(false);
  expect(await site.sweep()).toBe(false);
  expect(await site.offersAfterOneIssue()).toBe(false);
});

test("an answer from before a refusal of the token does not take it back", async () => {
  const site = await openReadable();
  const release = await site.hold(SEARCH, site.sweep);
  site.answers.set(ISSUE, refuse(401));
  expect(await site.issue()).toBeUndefined();
  site.answers.delete(ISSUE);
  await release();
  expect(site.isReadable()).toBe(false);
  // Only a good answer to both reads of the site ends it: not an empty one,
  // and not one for the issue that the refusal was for.
  site.answers.set(SEARCH, () => Response.json({}));
  expect(await site.sweep()).toBe(false);
  site.answers.delete(SEARCH);
  expect(await site.offersAfterOneIssue()).toBe(false);
  expect(await site.sweep()).toBe(true);
  expect(site.isReadable()).toBe(false);
  expect(await site.changes()).toBe(true);
  expect(site.isReadable()).toBe(true);
});

test("a recovery check that Jira refuses counts as a refusal", async () => {
  const site = await openReadable();
  site.answers.set(PROFILE, refuse(403));
  await site.probe();
  expect(await site.offersAfterOneIssue()).toBe(false);
  site.answers.delete(PROFILE);
  // The check asks for the profile and does not look into the answer.
  await site.probe();
  expect(await site.offersAfterOneIssue()).toBe(false);
  expect(await site.changes()).toBe(true);
  expect(await site.offersAfterOneIssue()).toBe(true);
});

test("the list of every issue pays the search only when each issue has an ID", async () => {
  const site = await openReadable();
  await refusedOnce(site, SEARCH);
  site.answers.set(SEARCH, refuse(400));
  // The profile is answered, so only the search is owed.
  expect(await site.changes()).toBe(false);
  site.answers.set(SEARCH, () => Response.json({ issues: [{}], isLast: true }));
  expect(await site.inventory()).toBe(false);
  expect(site.isReadable()).toBe(false);
  site.answers.delete(SEARCH);
  expect(await site.inventory()).toBe(true);
  expect(site.isReadable()).toBe(true);
});

test("a 401 for one issue is never read as absent even when the project read works", async () => {
  const site = openSite();
  site.answers.set(ISSUE, refuse(401));
  site.answers.set(ISSUE_KEY, refuse(401));
  const read = await site.readIssue();
  expect(read.ok).toBe(false);
  if (!read.ok) expect(read.failure.code).toBe("access-missing");
  expect(await site.issueNumbered(42)).toBeUndefined();
  expect(site.asked.filter((path) => path === PROJECT)).toEqual([]);
});

test.each([403, 404])(
  "a %i for one issue with a good project read still means no such issue",
  async (statusCode) => {
    const site = openSite();
    site.answers.set(ISSUE, refuse(statusCode));
    site.answers.set(ISSUE_KEY, refuse(statusCode));
    expect(await site.readIssue()).toEqual({
      ok: true,
      value: { kind: "absent", authorityGeneration: 1 },
    });
    expect(await site.issueNumbered(42)).toEqual({ teamKey: "PROJ" });
  },
);

for (const [label, headers] of [
  ["Retry-After", { "retry-after": "30" }],
  ["X-RateLimit-Remaining: 0", { "x-ratelimit-remaining": "0" }],
] as const)
  test(`a 403 site answer with ${label} is a spent quota, not a refused token`, async () => {
    const site = await openReadable();
    site.answers.set(
      SEARCH,
      () => new Response("{}", { status: 403, headers }),
    );
    expect(await site.sweep()).toBe(false);
    expect(site.isReadable()).toBe(true);
  });
