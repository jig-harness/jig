/**
 * An enrolled tick's reads through its checkouts' clones (`clone-reads.ts`):
 * one listing a tick per repository answers every base branch tip and
 * release tag asked of it, sending no forge request, and a clone that does
 * not read, or a listing without the branch asked for, leaves the read to
 * the forge, which answers as without a hub.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ForgeRefs } from "../../shared/clone-refs.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  cloneReads,
  clonedBranchHead,
  clonedFile,
  clonedTags,
} from "../lib/clone-reads.ts";
import { baseHeads } from "../lib/sources/base-heads.ts";
import type { RepoTarget } from "../lib/types.ts";
import { currentMs } from "../../shared/time.ts";

const SLUG = "example-org/example-repo";
const MAIN = "a".repeat(40);
const NEXT = "b".repeat(40);
const TAGGED = "c".repeat(40);
const REPO: RepoTarget = {
  path: "/nonexistent",
  slug: SLUG,
  defaultBranch: "main",
};

const listing: ForgeRefs = {
  heads: new Map([
    ["main", MAIN],
    ["release/next", NEXT],
  ]),
  tags: new Map([["v1.0.0", TAGGED]]),
};

/** A reader of the clone's listing that counts its calls, answering `answer`. */
function lister(answer: Outcome<ForgeRefs, "unreadable">) {
  const calls: string[] = [];
  const list = async (root: string, repository: string, seconds: number) => {
    calls.push(`${root} ${repository} ${seconds}`);
    return answer;
  };
  return { calls, list };
}

/** A forge branch read that records every request it is sent. */
function forgeSpy(answer = "f".repeat(40)) {
  const requests: string[] = [];
  const read = async (
    slug: string,
    branch: string,
    _timeoutSec?: number,
  ): Promise<Outcome<string, "unreadable">> => {
    requests.push(`${slug}@${branch}`);
    return ok(answer);
  };
  return { requests, read };
}

describe("clonedBranchHead", () => {
  it("answers each base branch from one listing a tick, sending the forge nothing", async () => {
    const { calls, list } = lister(ok(listing));
    const forge = forgeSpy();
    const head = clonedBranchHead(
      cloneReads(undefined, list),
      "/checkout",
      forge.read,
    );
    const heads = baseHeads(SLUG, (read) => read(), undefined, head);
    expect(await heads("main")).toEqual({ oid: MAIN });
    expect(await heads("release/next")).toEqual({ oid: NEXT });
    expect(calls).toEqual([`/checkout ${SLUG} 10`]);
    expect(forge.requests).toEqual([]);
  });

  it("reads on the forge when the clone does not read, answering as the forge does", async () => {
    const { list } = lister(
      failed("unreadable", "the clone's remote names another host"),
    );
    const forge = forgeSpy(NEXT);
    const head = clonedBranchHead(
      cloneReads(undefined, list),
      "/checkout",
      forge.read,
    );
    expect(await head(SLUG, "main", 5)).toEqual(ok(NEXT));
    expect(forge.requests).toEqual([`${SLUG}@main`]);
  });

  it("reads on the forge a branch the listing does not name", async () => {
    const { list } = lister(ok(listing));
    const forge = forgeSpy();
    const head = clonedBranchHead(
      cloneReads(undefined, list),
      "/checkout",
      forge.read,
    );
    await head(SLUG, "gone", 5);
    expect(forge.requests).toEqual([`${SLUG}@gone`]);
  });

  it("is the forge's read on a tick without a hub", () => {
    const forge = forgeSpy();
    expect(clonedBranchHead(undefined, "/checkout", forge.read)).toBe(
      forge.read,
    );
  });

  it("leaves the read to the forge when the tick's bound leaves no time for the clone's", async () => {
    const { calls, list } = lister(ok(listing));
    const forge = forgeSpy();
    const bound = {
      deadline: currentMs() + 5_000,
      signal: new AbortController().signal,
    };
    const head = clonedBranchHead(
      cloneReads(bound, list),
      "/checkout",
      forge.read,
    );
    await head(SLUG, "main", 5);
    expect(calls).toEqual([]);
    expect(forge.requests).toEqual([`${SLUG}@main`]);
  });
});

describe("clonedTags", () => {
  it("says which tags the listing holds", async () => {
    const { list } = lister(ok(listing));
    const held = await clonedTags(cloneReads(undefined, list), REPO, [
      "v1.0.0",
      "v2.0.0",
    ]);
    expect(held).toEqual(new Set(["v1.0.0"]));
  });

  it("leaves the tags to the forge when the clone does not read, or the tick has no hub", async () => {
    const { list } = lister(failed("unreadable", "git ls-remote failed"));
    expect(
      await clonedTags(cloneReads(undefined, list), REPO, ["v1.0.0"]),
    ).toBeNull();
    expect(await clonedTags(undefined, REPO, ["v1.0.0"])).toBeNull();
  });
});

describe("clonedFile", () => {
  it("reads the catalog on the forge when the checkout is no clone it can trust", async () => {
    const root = mkdtempSync(join(tmpdir(), "jig-clone-reads-"));
    try {
      const requests: string[] = [];
      const forge = async (repo: RepoTarget, path: string) => {
        requests.push(`${repo.slug}:${path}`);
        return ok("areas: {}\n");
      };
      const read = await clonedFile(
        cloneReads(undefined, lister(ok(listing)).list),
        { ...REPO, path: root },
        ".config/change-areas.yaml",
        forge,
      );
      expect(read).toEqual(ok("areas: {}\n"));
      expect(requests).toEqual([`${SLUG}:.config/change-areas.yaml`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
