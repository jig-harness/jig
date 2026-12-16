import { afterEach, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { answered, verifiedLinks } from "../lib/runtime/branch-targets.ts";

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0))
    rmSync(path, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd },
  );
  expectSpawnExit(result, 0);
  return result.stdout.toString().trim();
}

function linkTo(headOid: string) {
  return {
    keys: null,
    branchPattern: "",
    pullRequests: [{ number: 7, head: "b", merged: { headOid } }],
  };
}

function emptyRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "verified-links-"));
  cleanup.push(dir);
  git(dir, "init", "-q");
  git(dir, "commit", "-q", "--allow-empty", "-m", "one");
  return dir;
}

it("keeps an explicit link to a merged pull request only while the checkout holds its commit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "verified-links-"));
  cleanup.push(dir);
  git(dir, "init", "-q");
  git(dir, "commit", "-q", "--allow-empty", "-m", "one");
  const older = git(dir, "rev-parse", "HEAD");
  git(dir, "commit", "-q", "--allow-empty", "-m", "two");
  const head = git(dir, "rev-parse", "HEAD");
  const join_ = {
    keys: null,
    branchPattern: "",
    pullRequests: [
      { number: 7, head: "b", merged: { headOid: head } },
      { number: 8, head: "c" },
    ],
  };
  const at = await verifiedLinks([7, 8, 9], join_, dir);
  expect(at.prs).toEqual([7, 8, 9]);
  git(dir, "reset", "-q", "--hard", older);
  const reset = await verifiedLinks([7, 8, 9], join_, dir);
  expect(reset.prs).toEqual([8, 9]);
  expect(reset.unverifiableReason).toBeUndefined();
});

it("keeps a link to a merged pull request with no usable commit, as unverifiable", async () => {
  const dir = emptyRepo();
  const join_ = linkTo("nope");
  const result = await verifiedLinks([7], join_, dir);
  expect(result.prs).toEqual([7]);
  expect(result.unverifiableReason).toContain("PR #7");
});

it("drops a link whose merged commit a whole clone does not hold, and keeps it unverifiable in a shallow one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "verified-links-"));
  cleanup.push(dir);
  const full = join(dir, "full");
  git(dir, "init", "-q", full);
  git(full, "commit", "-q", "--allow-empty", "-m", "one");
  git(full, "commit", "-q", "--allow-empty", "-m", "two");
  const join_ = linkTo("a".repeat(40));
  const whole = await verifiedLinks([7], join_, full);
  expect(whole.prs).toEqual([]);
  expect(whole.unverifiableReason).toBeUndefined();

  const shallow = join(dir, "shallow");
  git(dir, "clone", "-q", "--depth", "1", `file://${full}`, shallow);
  const cut = await verifiedLinks([7], join_, shallow);
  expect(cut.prs).toEqual([7]);
  expect(cut.unverifiableReason).toContain("PR #7");
  expect(cut.unverifiableReason).toContain("shallow");
});

it("keeps a link unverifiable when the clone's object store cannot be read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "verified-links-"));
  cleanup.push(dir);
  const source = join(dir, "source");
  git(dir, "init", "-q", source);
  git(source, "commit", "-q", "--allow-empty", "-m", "one");
  const head = git(source, "rev-parse", "HEAD");
  const borrowed = join(dir, "borrowed");
  git(dir, "clone", "-q", "--shared", source, borrowed);
  // The clone borrows every object from the source; without it, HEAD itself cannot be read.
  renameSync(join(source, ".git", "objects"), join(dir, "moved-objects"));
  const join_ = linkTo(head);
  const result = await verifiedLinks([7], join_, borrowed);
  expect(result.prs).toEqual([7]);
  // The redactor omits environment values, so `cat` is hidden where one is `cat`.
  expect(result.unverifiableReason).toMatch(/git (cat|\[omitted\])-file/);
});

it("keeps a link unverifiable when part of the history cannot be read without an error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "verified-links-"));
  cleanup.push(dir);
  git(dir, "init", "-q");
  git(dir, "commit", "-q", "--allow-empty", "-m", "one");
  const older = git(dir, "rev-parse", "HEAD");
  git(dir, "repack", "-q", "-a", "-d");
  const packs = join(dir, ".git", "objects", "pack");
  const index = readdirSync(packs).find((f) => f.endsWith(".idx"));
  expect(index).toBeDefined();
  git(dir, "commit", "-q", "--allow-empty", "-m", "two");
  git(dir, "repack", "-q", "-d");
  // The older pack has no index: git finds none of its objects and says nothing.
  rmSync(join(packs, index as string));
  const join_ = linkTo(older);
  const result = await verifiedLinks([7], join_, dir);
  expect(result.prs).toEqual([7]);
  expect(result.unverifiableReason).toContain("git rev-list");
});

it("keeps a link unverifiable when the read was cancelled", async () => {
  const dir = emptyRepo();
  const join_ = linkTo("d".repeat(40));
  const result = await verifiedLinks([7], join_, dir, AbortSignal.abort());
  expect(result.prs).toEqual([7]);
  expect(result.unverifiableReason).toContain("was cancelled");
});

it("keeps a link unverifiable when a promisor remote is enabled, and rules it out when disabled", async () => {
  const dir = emptyRepo();
  const join_ = linkTo("d".repeat(40));
  git(dir, "config", "remote.origin.promisor", "false");
  expect((await verifiedLinks([7], join_, dir)).prs).toEqual([]);
  git(dir, "config", "remote.origin.promisor", "true");
  const partial = await verifiedLinks([7], join_, dir);
  expect(partial.prs).toEqual([7]);
  expect(partial.unverifiableReason).toContain("partial");
});

it("reads a read as unanswered when any one of its failure marks is set", () => {
  const clean = {
    code: 0,
    stdout: "",
    stderr: "",
    stderrTail: "",
    timedOut: false,
    bufferExceeded: false,
    spawnFailed: false,
  };
  expect(answered(clean)).toBe(true);
  expect(answered({ ...clean, timedOut: true })).toBe(false);
  expect(answered({ ...clean, spawnFailed: true })).toBe(false);
  expect(answered({ ...clean, bufferExceeded: true })).toBe(false);
  // A child the runtime killed by signal (the listing's deadline settles as exit 1) is never an answer.
  expect(answered({ ...clean, code: 1, signal: "SIGTERM" })).toBe(false);
  expect(answered(clean, AbortSignal.abort())).toBe(false);
  expect(answered(clean, new AbortController().signal)).toBe(true);
});
