/**
 * The change probe's GitHub reads: one call holds both searches and each
 * repository's lookup; a repository the account cannot see is named, not
 * read as quiet; any other error the forge returns fails the read; a search
 * with more than one page is paged in further calls holding only the
 * searches that still have pages; nodes that are not pull requests are
 * dropped. Through the governed `gh` path, each request is the probe's in
 * the cost ledger, and one that would pass the probe share is refused with
 * nothing sent.
 */
import { describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import {
  changedPr,
  openPr,
  probeQuery,
  probeSearches,
  readPage,
} from "../lib/change-probe-github.ts";

const SEARCHES = ["changed", "open"] as const;

const answer = (data: Record<string, unknown>, errors?: unknown[]) =>
  JSON.stringify({ data, ...(errors === undefined ? {} : { errors }) });

const page = (
  nodes: unknown[],
  next: string | null = null,
  issueCount = nodes.length,
) => ({
  issueCount,
  pageInfo: { hasNextPage: next !== null, endCursor: next },
  nodes,
});

describe("the probe's GitHub call", () => {
  it("holds both searches over every repository, and looks each one up", () => {
    const query = probeQuery([...SEARCHES, "issues"], ["acme/web", "acme/api"]);
    expect(query).toContain(
      "changed: search(type: ISSUE, query: $changed, first: 100, after: $changedAfter)",
    );
    expect(query).toContain(
      "open: search(type: ISSUE, query: $open, first: 100, after: $openAfter)",
    );
    expect(query).toContain(
      'r1: repository(owner: "acme", name: "api") { nameWithOwner }',
    );
    expect(query).toContain("... on Issue { number updatedAt");
    expect(query).toContain("checkRunCountsByState { state count }");
    expect(query).not.toContain("contexts(first: 100)");
    expect(query).not.toContain("... on CheckRun");
    expect(
      probeSearches(["acme/web", "acme/api"], "2026-11-07T10:00:00Z", [
        "acme/web",
      ]),
    ).toEqual({
      changed:
        "is:pr repo:acme/web repo:acme/api updated:>=2026-11-07T10:00:00Z",
      open: "is:pr is:open repo:acme/web repo:acme/api",
      issues: "is:issue repo:acme/web updated:>=2026-11-07T10:00:00Z",
    });
  });

  it("names a repository the account cannot see, and fails on any other error", () => {
    const data = {
      rateLimit: { cost: 1, remaining: 4321 },
      changed: page([]),
      open: page([]),
      r0: { nameWithOwner: "acme/web" },
      r1: null,
    };
    const missing = {
      type: "NOT_FOUND",
      path: ["r1"],
      message: "Could not resolve to a Repository",
    };
    const read = readPage(answer(data, [missing]), SEARCHES, [
      "acme/web",
      "acme/private",
    ]);
    expect(
      read.ok && [read.value.unseen, read.value.cost, read.value.remaining],
    ).toEqual([["acme/private"], 1, 4321]);
    const limited = readPage(
      answer(data, [
        { type: "RATE_LIMITED", message: "API rate limit exceeded" },
      ]),
      SEARCHES,
      ["acme/web"],
    );
    expect(limited.ok).toBe(false);
    if (!limited.ok)
      expect(limited.failure.reason).toContain("API rate limit exceeded");
    expect(readPage("<html>", SEARCHES, []).ok).toBe(false);
    expect(readPage(answer({ changed: page([]) }), SEARCHES, []).ok).toBe(
      false,
    );
  });

  it("refuses a search GitHub matched more of than it returns, and one that does not say", () => {
    const read = (changed: unknown) =>
      readPage(answer({ changed, open: page([]) }), SEARCHES, []);
    // At the ceiling GitHub reports no next page, so only the count tells.
    expect(read(page([], null, 1000)).ok).toBe(true);
    const over = read(page([], null, 1001));
    expect(over.ok).toBe(false);
    expect(JSON.stringify(over)).toContain("1001");
    const { issueCount: _omitted, ...silent } = page([]);
    expect(read(silent).ok).toBe(false);
  });

  it("reads pull requests, a head without checks as NONE, and drops what is not one", () => {
    const repository = { nameWithOwner: "acme/web" };
    expect(
      changedPr({ number: 12, updatedAt: "2026-11-07T10:00:00Z", repository }),
    ).toEqual({
      slug: "acme/web",
      number: 12,
      updatedAt: "2026-11-07T10:00:00Z",
    });
    expect(changedPr({})).toBeNull();
    expect(changedPr({ number: 12, updatedAt: "soon", repository })).toBeNull();
    expect(
      openPr({
        number: 12,
        repository,
        commits: {
          nodes: [{ commit: { oid: "abc", statusCheckRollup: null } }],
        },
      }),
    ).toEqual({
      slug: "acme/web",
      number: 12,
      head: "abc",
      checks: "NONE",
      detail: "-",
    });
    expect(
      openPr({ number: 12, repository: { nameWithOwner: "not a slug" } }),
    ).toBeNull();
  });

  it("detects a completed check from counts while the aggregate stays PENDING", () => {
    const at = (running: number, success: number) =>
      openPr({
        number: 12,
        repository: { nameWithOwner: "acme/web" },
        commits: {
          nodes: [
            {
              commit: {
                oid: "abc",
                statusCheckRollup: {
                  state: "PENDING",
                  contexts: {
                    totalCount: running + success,
                    checkRunCountsByState: [
                      { state: "IN_PROGRESS", count: running },
                      { state: "SUCCESS", count: success },
                    ],
                    statusContextCountsByState: [],
                  },
                },
              },
            },
          ],
        },
      });
    expect(at(2, 0)?.checks).toBe("PENDING");
    expect(at(1, 1)?.checks).toBe("PENDING");
    expect(at(1, 1)?.detail).not.toBe(at(2, 0)?.detail);
    expect(at(0, 2)?.detail).not.toBe(at(1, 1)?.detail);
  });
});

describe("the probe's GitHub search", () => {
  it("aggregates the search's reported cost for 1 and 13 repos, with a second call only for the paged search", () => {
    const root = mkdtempSync(join(tmpdir(), "change-probe-github-"));
    try {
      const bin = join(root, "bin");
      mkdirSync(bin);
      const calls = join(root, "calls.jsonl");
      writeFileSync(calls, "");
      // The open search has a second page; the updated search does not.
      writeFakeProgram(
        join(bin, "gh"),
        `#!/usr/bin/env bun
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
const has = (name) => args.some((a) => a.startsWith(name + "="));
const pr = (n) => ({ number: n, updatedAt: "2026-11-07T10:00:00Z", repository: { nameWithOwner: "acme/web" }, commits: { nodes: [{ commit: { oid: "h" + n, statusCheckRollup: { state: "SUCCESS" } } }] } });
const query = args.find((arg) => arg.startsWith("issues=")) ?? "";
const cost = (query.match(/repo:/g) ?? []).length || 1;
const data = { rateLimit: { cost, remaining: 5000 - cost } };
if (has("changed")) data.changed = { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [pr(1)] };
if (has("issues")) data.issues = { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [pr(7)] };
if (has("openAfter")) data.open = { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [pr(3)] };
else if (has("open")) data.open = { issueCount: 3, pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [pr(1), pr(2)] };
if (args.some((a) => a.includes("r0: repository"))) data.r0 = { nameWithOwner: "acme/web" };
process.stdout.write(JSON.stringify({ data }));
`,
      );
      const source = [
        `const { githubProbeForge } = await import(${JSON.stringify(resolve(import.meta.dir, "../lib/change-probe-github.ts"))});`,
        `const repos = Array.from({length: Number(process.argv[1])}, (_, i) => i === 0 ? "acme/web" : "acme/repo-" + i);`,
        `console.log(JSON.stringify(await githubProbeForge.search(repos, "2026-11-07T09:50:00Z", repos)));`,
      ].join("\n");
      const env: Record<string, string> = {
        ...(process.env as Record<string, string>),
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        HOME: root,
      };
      for (const count of [1, 13]) {
        writeFileSync(calls, "");
        const r = Bun.spawnSync(
          [process.execPath, "-e", source, String(count)],
          {
            env,
            timeout: 30_000,
          },
        );
        expectSpawnExit(r, 0);
        const read = JSON.parse(r.stdout.toString());
        expect(read.ok).toBe(true);
        expect(
          read.value.changed.map((p: { number: number }) => p.number),
        ).toEqual([1, 7]);
        expect(
          read.value.open.map((p: { number: number }) => p.number),
        ).toEqual([1, 2, 3]);
        expect([read.value.calls, read.value.cost, read.value.unseen]).toEqual([
          2,
          count + 1,
          Array.from({ length: count - 1 }, (_, i) => `acme/repo-${i + 1}`),
        ]);
        const made = readFileSync(calls, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as string[]);
        expect(made).toHaveLength(2);
        expect(
          made[0]?.find((arg) => arg.startsWith("issues="))?.match(/repo:/g),
        ).toHaveLength(count);
        expect(made[1]?.some((a) => a.startsWith("issues="))).toBe(false);
        expect(made[1]?.some((a) => a.startsWith("changed="))).toBe(false);
        expect(made[1]).toContain("openAfter=c1");
        expect(made[1]?.some((a) => a.includes("r0: repository"))).toBe(false);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the probe's GitHub search in the budget", () => {
  it("records each request under the caller probe as ChangeProbe, and refuses the one over the probe share with nothing sent", () => {
    const root = mkdtempSync(join(tmpdir(), "change-probe-budget-"));
    try {
      const bin = join(root, "bin");
      mkdirSync(bin);
      const calls = join(root, "calls.jsonl");
      writeFileSync(calls, "");
      // Each search costs 300 points: the second would pass the 500 of a 0.1 share.
      writeFakeProgram(
        join(bin, "gh"),
        `#!/usr/bin/env bun
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
const head = args.includes("--include") ? "HTTP/2.0 200 OK\\nX-Ratelimit-Resource: graphql\\nX-Ratelimit-Limit: 5000\\nX-Ratelimit-Remaining: 4000\\n\\n" : "";
if (args.includes("user")) { process.stdout.write(head + JSON.stringify({ login: "prober", id: 7 })); process.exit(0); }
const empty = { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
const data = { rateLimit: { cost: 300, remaining: 4000 }, changed: empty, open: empty, r0: { nameWithOwner: "acme/web" } };
process.stdout.write(head + JSON.stringify({ data }));
`,
      );
      const source = [
        `const { githubProbeForge } = await import(${JSON.stringify(resolve(import.meta.dir, "../lib/change-probe-github.ts"))});`,
        `const { inProbe } = await import(${JSON.stringify(resolve(import.meta.dir, "../../shared/outbound/probe-share.ts"))});`,
        `const { ledgerReport } = await import(${JSON.stringify(resolve(import.meta.dir, "../../shared/outbound/ledger.ts"))});`,
        'const search = () => inProbe(() => githubProbeForge.search(["acme/web"], "2026-11-07T09:50:00Z"));',
        "const first = await search();",
        "const second = await search();",
        "console.log(JSON.stringify({ first, second, rows: ledgerReport().rows }));",
      ].join("\n");
      const { JIG_FORGE_BUDGET: _off, ...outer } = process.env;
      const env: Record<string, string> = {
        ...(outer as Record<string, string>),
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        HOME: root,
        USERPROFILE: root,
        GH_TOKEN: "probe-budget-token",
      };
      const r = Bun.spawnSync([process.execPath, "-e", source], {
        env,
        timeout: 30_000,
      });
      expectSpawnExit(r, 0);
      const out = JSON.parse(r.stdout.toString());
      expect(out.first.ok).toBe(true);
      expect(out.second.ok).toBe(false);
      expect(out.second.failure.outbound.code).toBe("rate-limited");
      expect(out.second.failure.reason).toContain(
        "the change probes' share of GitHub's GraphQL points is spent",
      );
      const searches = readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .filter((line) => line.includes("graphql"));
      expect(searches).toHaveLength(1);
      const probe = out.rows.filter(
        (row: { caller: string; operation: string }) =>
          row.caller === "probe" && row.operation === "ChangeProbe",
      );
      expect(
        probe.map((row: { requests: number; cost: number }) => [
          row.requests,
          row.cost,
        ]),
      ).toEqual([[1, 300]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the probe's GitHub search per credential", () => {
  it("names the run's scope in GH_REPO, so the client picks its account, and names none for the signed-in account's run", () => {
    const root = mkdtempSync(join(tmpdir(), "change-probe-scope-"));
    try {
      const bin = join(root, "bin");
      mkdirSync(bin);
      const calls = join(root, "calls.jsonl");
      writeFileSync(calls, "");
      writeFakeProgram(
        join(bin, "gh"),
        `#!/usr/bin/env bun
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.env.GH_REPO ?? null) + "\\n");
const empty = { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
process.stdout.write(JSON.stringify({ data: { rateLimit: { cost: 1, remaining: 4999 }, changed: empty, open: empty, r0: { nameWithOwner: "acme/web" } } }));
`,
      );
      const source = [
        `const { githubProbeForge } = await import(${JSON.stringify(resolve(import.meta.dir, "../lib/change-probe-github.ts"))});`,
        'const scoped = await githubProbeForge.search(["acme/web"], "2026-11-07T09:50:00Z", [], "acme/web");',
        'const signedIn = await githubProbeForge.search(["acme/web"], "2026-11-07T09:50:00Z", []);',
        "console.log(JSON.stringify([scoped.ok, signedIn.ok]));",
      ].join("\n");
      const r = Bun.spawnSync([process.execPath, "-e", source], {
        env: {
          ...(process.env as Record<string, string>),
          PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
          HOME: root,
          // An inherited repository never picks the account of a run.
          GH_REPO: "acme/elsewhere",
        },
        timeout: 30_000,
      });
      expectSpawnExit(r, 0);
      expect(JSON.parse(r.stdout.toString())).toEqual([true, true]);
      expect(
        readFileSync(calls, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toEqual(["acme/web", null]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads each account's repositories in its own run, admitted and recorded under that account's quota owner as the probe's", () => {
    const root = mkdtempSync(join(tmpdir(), "change-probe-owners-"));
    try {
      const bin = join(root, "bin");
      mkdirSync(bin);
      const calls = join(root, "calls.jsonl");
      writeFileSync(calls, "");
      // The client picks alice's account for acme/a and bob's for acme/b, by GH_REPO.
      writeFakeProgram(
        join(bin, "gh"),
        `#!/usr/bin/env bun
const fs = require("node:fs");
const args = process.argv.slice(2);
const repo = process.env.GH_REPO ?? null;
const who = repo === "acme/a" ? { login: "alice", id: 11 } : repo === "acme/b" ? { login: "bob", id: 22 } : { login: "default", id: 33 };
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ repo, user: args.includes("user") }) + "\\n");
const head = args.includes("--include") ? "HTTP/2.0 200 OK\\nX-Ratelimit-Resource: graphql\\nX-Ratelimit-Limit: 5000\\nX-Ratelimit-Remaining: 4000\\n\\n" : "";
if (args.includes("user")) { process.stdout.write(head.replace("graphql", "core") + JSON.stringify(who)); process.exit(0); }
const empty = { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
const cost = who.login === "alice" ? 3 : 5;
process.stdout.write(head + JSON.stringify({ data: { rateLimit: { cost, remaining: 4000 }, changed: empty, open: empty, r0: { nameWithOwner: repo } } }));
`,
      );
      const source = [
        `const { githubProbeForge } = await import(${JSON.stringify(resolve(import.meta.dir, "../lib/change-probe-github.ts"))});`,
        `const { probeGroups, readGroups } = await import(${JSON.stringify(resolve(import.meta.dir, "../lib/change-probe-credentials.ts"))});`,
        `const { inProbe } = await import(${JSON.stringify(resolve(import.meta.dir, "../../shared/outbound/probe-share.ts"))});`,
        `const { ledgerReport } = await import(${JSON.stringify(resolve(import.meta.dir, "../../shared/outbound/ledger.ts"))});`,
        'const groups = await inProbe(() => probeGroups(["acme/a", "acme/b"], githubProbeForge));',
        'const runs = await readGroups(groups, () => "2026-11-07T09:50:00Z", [], githubProbeForge);',
        "console.log(JSON.stringify({ groups, runs, rows: ledgerReport().rows }));",
      ].join("\n");
      const {
        JIG_FORGE_BUDGET: _off,
        GH_TOKEN,
        GITHUB_TOKEN,
        ...outer
      } = process.env;
      const r = Bun.spawnSync([process.execPath, "-e", source], {
        env: {
          ...(outer as Record<string, string>),
          PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
          HOME: root,
          USERPROFILE: root,
          XDG_CONFIG_HOME: join(root, ".config"),
        },
        timeout: 30_000,
      });
      expectSpawnExit(r, 0);
      const out = JSON.parse(r.stdout.toString());
      expect(
        out.groups.map((g: { account: string; scope: string | null }) => [
          g.account,
          g.scope,
        ]),
      ).toEqual([
        ["GitHub account alice", "acme/a"],
        ["GitHub account bob", "acme/b"],
      ]);
      const owners = out.groups.map((g: { owner: string }) => g.owner);
      expect(new Set(owners).size).toBe(2);
      expect(out.runs.ok).toBe(true);
      expect(
        out.runs.value.map((run: { read: { cost: number } }) => run.read.cost),
      ).toEqual([3, 5]);
      const searches = readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { repo: string; user: boolean })
        .filter((call) => !call.user)
        .map((call) => call.repo);
      expect(searches).toEqual(["acme/a", "acme/b"]);
      const probeRows = out.rows.filter(
        (row: { caller: string; operation: string }) =>
          row.caller === "probe" && row.operation === "ChangeProbe",
      );
      expect(
        probeRows
          .map((row: { owner: string; cost: number }) => [row.owner, row.cost])
          .sort((a: [string, number], b: [string, number]) => a[1] - b[1]),
      ).toEqual([
        [owners[0], 3],
        [owners[1], 5],
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads a repository whose owner lookup failed as the signed-in account, saying why", () => {
    const root = mkdtempSync(join(tmpdir(), "change-probe-lookup-"));
    try {
      const bin = join(root, "bin");
      mkdirSync(bin);
      // GitHub answers the identity lookup with a server error.
      writeFakeProgram(
        join(bin, "gh"),
        `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args.includes("user")) { process.stderr.write("HTTP 502: Bad Gateway (https://api.github.com/user)\\n"); process.exit(1); }
process.exit(1);
`,
      );
      const source = [
        `const { githubProbeForge } = await import(${JSON.stringify(resolve(import.meta.dir, "../lib/change-probe-github.ts"))});`,
        `const { probeGroups } = await import(${JSON.stringify(resolve(import.meta.dir, "../lib/change-probe-credentials.ts"))});`,
        `const { inProbe } = await import(${JSON.stringify(resolve(import.meta.dir, "../../shared/outbound/probe-share.ts"))});`,
        'console.log(JSON.stringify(await inProbe(() => probeGroups(["acme/c"], githubProbeForge))));',
      ].join("\n");
      const {
        JIG_FORGE_BUDGET: _off,
        GH_TOKEN,
        GITHUB_TOKEN,
        ...outer
      } = process.env;
      const r = Bun.spawnSync([process.execPath, "-e", source], {
        env: {
          ...(outer as Record<string, string>),
          PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
          HOME: root,
          USERPROFILE: root,
          XDG_CONFIG_HOME: join(root, ".config"),
        },
        timeout: 30_000,
      });
      expectSpawnExit(r, 0);
      const [group] = JSON.parse(r.stdout.toString());
      expect([group.account, group.scope, group.slugs]).toEqual([
        "the signed-in account",
        null,
        ["acme/c"],
      ]);
      expect(group.lookupFailed).toHaveLength(1);
      expect(group.lookupFailed[0].slug).toBe("acme/c");
      expect(group.lookupFailed[0].reason).not.toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
