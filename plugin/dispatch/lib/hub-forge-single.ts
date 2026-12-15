/**
 * Single open pull requests read on their own on the forge (`readOpenPull`,
 * one GraphQL request each, through the tick's pool): for the few pull
 * requests the hub's copy does not serve (`readOnTheirOwn`), and for pull
 * requests named by a `jig send` wake when the forge part falls back to the
 * forge (`withWokenPulls`).
 *
 * A wake follows the write that asked for it, so neither a repository query's
 * pull node nor its seeded comments prove the write was observed. Reading each
 * wake-named pull request on its own and forgetting its seeded comments forces
 * `readForge` to read both the pull node and its comments fresh.
 */
import { log } from "../../shared/log.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { outboundOf } from "../../shared/outbound/failure.ts";
import { readOpenPull } from "./forge-batch.ts";
import {
  type LabelRead,
  listedOpen,
  type ListedPr,
  openPullRequests,
} from "./forge.ts";
import type { Held } from "./hub-forge-facts.ts";
import { heldRead } from "./sources/bounded.ts";
import type { ForgeReads } from "./tick-forge.ts";
import type { RepositoryOutcome, TickReads } from "./tick-reads.ts";

/**
 * Each of `pulls` read on its own on the forge (`readOpenPull`, one GraphQL
 * request each, through the tick's pool): its node where it is still open,
 * and in `overflow`, whose comments are listed on their own. One that does
 * not read fails the forge part, which the forge then reads whole.
 */
export async function readOnTheirOwn(
  slug: string,
  pulls: readonly number[],
  reads: TickReads,
): Promise<
  Held<{ nodes: Record<string, unknown>[]; overflow: number[]; cost: number }>
> {
  const answers = await Promise.all(
    pulls.map(async (pull) => ({
      pull,
      answer: await reads.pool.run(() => readOpenPull(slug, pull, reads.bound)),
    })),
  );
  let cost = 0;
  const nodes: Record<string, unknown>[] = [];
  const overflow: number[] = [];
  for (const { pull, answer } of answers) {
    if (!answer.ok) {
      log.warn("a pull request read on its own did not read on the forge", {
        repository: slug,
        pull,
        failure: outboundOf(answer.failure)?.code ?? answer.failure.code,
        reason: answer.failure.reason,
      });
      return failed("not-held", answer.failure.reason, answer.failure);
    }
    cost += answer.value.cost;
    if (answer.value.node !== null) {
      nodes.push(answer.value.node);
      overflow.push(pull);
    }
  }
  return ok({ nodes, overflow, cost });
}

/** The pull request's number a repository query's node names, or null when it does not read as one. */
function nodeNumber(node: unknown): number | null {
  if (typeof node !== "object" || node === null) return null;
  const number = (node as { number?: unknown }).number;
  return typeof number === "number" &&
    Number.isSafeInteger(number) &&
    number > 0
    ? number
    : null;
}

/**
 * Each of `pulls` read on its own on the forge (`readOpenPull`, one GraphQL
 * request each), listed or not: a wake follows the write that woke it, so a
 * listing that names the pull request may still carry the copy from before
 * that write, and its presence is no proof the write was observed.
 */
function readWokenPulls(
  reads: Pick<TickReads, "pool" | "bound">,
  slug: string,
  pulls: readonly number[],
): Promise<
  Array<{ pull: number; answer: Awaited<ReturnType<typeof readOpenPull>> }>
> {
  return Promise.all(
    pulls.map(async (pull) => ({
      pull,
      answer: await reads.pool.run(() => readOpenPull(slug, pull, reads.bound)),
    })),
  );
}

/** Note a wake-named pull request the forge did not answer; the listing it was to join is reported unreadable. */
function warnUnreadWoken(
  slug: string,
  pull: number,
  failure: { code: string; reason: string },
  outbound?: string,
): void {
  log.warn("a pull request named by a wake did not read on the forge", {
    repository: slug,
    pull,
    failure: outbound ?? failure.code,
    reason: failure.reason,
  });
}

/**
 * The nodes of `pulls` as the forge answers each read on its own: its node
 * where it still shows the pull request open, `null` where it does not. A
 * pull request the forge does not answer makes the listing unreadable rather
 * than silently absent: a listing that carries one it was asked to read from
 * a copy that may predate the wake is not a complete one, and no caller may
 * take it as one.
 */
async function wokenNodes(
  reads: TickReads,
  slug: string,
  pulls: readonly number[],
): Promise<Outcome<Map<number, Record<string, unknown> | null>, "unreadable">> {
  const answers = await readWokenPulls(reads, slug, pulls);
  const nodes = new Map<number, Record<string, unknown> | null>();
  for (const { pull, answer } of answers) {
    if (!answer.ok) {
      warnUnreadWoken(
        slug,
        pull,
        answer.failure,
        outboundOf(answer.failure)?.code,
      );
      return failed(
        "unreadable",
        `the pull request PR #${pull} named by a wake did not read on the forge: ${answer.failure.reason}`,
      );
    }
    nodes.set(pull, answer.value.node);
  }
  return ok(nodes);
}

/** Read a base forge listing and the fresh single-pull nodes for `pulls` together. */
async function readBaseAndWoken<T>(
  readBase: () => Promise<Outcome<T, "unreadable">>,
  reads: TickReads,
  slug: string,
  pulls: readonly number[],
): Promise<
  Outcome<
    { base: T; fresh: Map<number, Record<string, unknown> | null> },
    "unreadable"
  >
> {
  const base = await readBase();
  if (!base.ok) return base;
  const fresh = await wokenNodes(reads, slug, pulls);
  return fresh.ok ? ok({ base: base.value, fresh: fresh.value }) : fresh;
}

/**
 * The open listing read on the forge, with each of `pulls` read on its own
 * and taking the place of any copy the listing carries: a listed version may
 * predate the write the wake follows, and one the forge no longer shows open
 * is left out. Any cached comment listing for each wake-named pull is dropped
 * so `readForge` lists its comments fresh.
 */
async function listWokenPulls(
  reads: TickReads,
  slug: string,
  pulls: readonly number[],
  read: LabelRead,
): Promise<Outcome<ListedPr[], "unreadable">> {
  const both = await readBaseAndWoken(
    () =>
      reads.pool.run(() =>
        heldRead(reads.bound, "the pull requests were listed", () =>
          openPullRequests(slug, read),
        ),
      ),
    reads,
    slug,
    pulls,
  );
  if (!both.ok) return both;
  const { base, fresh } = both.value;
  const open = base.filter((listed) => !fresh.has(listed.number));
  for (const [pull, node] of fresh) {
    reads.comments.forget(slug, pull);
    if (node === null) continue;
    const parsed = listedOpen([node], read);
    if (!parsed.ok) {
      warnUnreadWoken(slug, pull, parsed.failure);
      return failed(
        "unreadable",
        `the pull request PR #${pull} named by a wake did not read on the forge: ${parsed.failure.reason}`,
      );
    }
    open.push(...parsed.value);
  }
  return ok(open);
}

/**
 * `reads` with each of `pulls` read on the forge on its own and taking the
 * place of a listed copy in the repository query's listing and in the listing
 * read on its own when that query failed: a wake follows the write that woke
 * it, and a listing that names the pull request may still predate that write.
 * Seeded comment listings for wake-named pull requests are invalidated so
 * `readForge` reads their comments fresh too (`readOpenPull` carries no
 * comments). A pull request the forge no longer shows open is left out, and
 * one it does not answer makes that listing unreadable, so no caller acts on
 * a listing that silently lost a wake.
 */
export function withWokenPulls(
  reads: TickReads,
  slug: string,
  pulls: readonly number[],
): TickReads & Pick<ForgeReads, "openPulls"> {
  if (pulls.length === 0) return reads;
  let merged: Promise<RepositoryOutcome> | null = null;
  const merge = async (path: string): Promise<RepositoryOutcome> => {
    const both = await readBaseAndWoken(
      () => reads.repository(path),
      reads,
      slug,
      pulls,
    );
    if (!both.ok) return both;
    const { base, fresh } = both.value;
    const open = base.open.filter((node) => {
      const number = nodeNumber(node);
      return number === null || !fresh.has(number);
    });
    const comments = new Map(base.comments);
    const overflow = new Set(base.overflow);
    const targetSlug = base.target.slug;
    for (const [pull, node] of fresh) {
      reads.comments.forget(slug, pull);
      if (targetSlug !== slug) reads.comments.forget(targetSlug, pull);
      comments.delete(pull);
      if (node !== null) {
        open.push(node);
        overflow.add(pull);
      }
    }
    return ok({
      ...base,
      open,
      comments,
      overflow: [...overflow],
    });
  };
  return {
    ...reads,
    repository: (path) => {
      merged ??= merge(path);
      return merged;
    },
    openPulls: (asked, read) => listWokenPulls(reads, asked, pulls, read),
  };
}
