import { object } from "../server/wire.ts";
import type { GithubRepository } from "./github-reader.ts";
import type { PageReader } from "./read.ts";
import { type Json, stableId } from "./values.ts";

export const PERMISSION_OPERATION = "JigReviewPermission";
// Enterprise managed users can have an underscore before their enterprise suffix.
export const GITHUB_LOGIN = /^[a-z0-9][a-z0-9_-]{0,38}$/i;

const TTL_MS = 120_000;
const MAX_ENTRIES = 4_096;
const MAX_PULL_CURSORS = 512;
const MAX_READS_PER_PULL = 4;

function userId(value: unknown): string | undefined {
  const id = stableId(value);
  return id && /^[1-9]\d*$/.test(id) ? id : undefined;
}

async function writerId(
  pages: PageReader,
  { owner, name }: GithubRepository,
  login: string,
): Promise<string | undefined> {
  const answer = await pages.page(
    {
      operation: PERMISSION_OPERATION,
      query: "",
      variables: { owner, name, login },
    },
    "background",
  );
  if (!answer.ok) return undefined;
  const data = object(answer.value.data);
  const user = object(data?.user);
  const permission = data?.permission;
  return (permission === "write" ||
    permission === "maintain" ||
    permission === "admin") &&
    user?.type === "User" &&
    typeof user.login === "string" &&
    user.login.toLowerCase() === login
    ? userId(user.id)
    : undefined;
}

interface KeptPermission {
  readonly startedAtMs: number;
  readonly expiresAtMs: number;
  readonly generation: number;
  readonly writerId: Promise<string | undefined>;
}

export interface ReviewPermission {
  startAt(count: number): number;
  read(actor: Json | undefined): Promise<number | undefined>;
}

/** Each reader keeps answers for its own repositories, including denials for
 * one window so an unreadable answer is retried by a later pull refresh. */
export function createReviewPermissionCache(now: () => number) {
  const entries = new Map<string, KeptPermission>();
  const cursors = new Map<string, number>();
  function expire(nowMs: number) {
    for (const [key, entry] of entries) {
      // Entries are inserted in expiry order on the Hub clock.
      if (entry.expiresAtMs > nowMs) break;
      entries.delete(key);
    }
  }

  return (
    repository: GithubRepository,
    pages: PageReader,
    repo: string,
    number: number,
  ): ReviewPermission => {
    let reads = 0;
    async function read(actor: Json | undefined): Promise<number | undefined> {
      const generation = pages.authorityGeneration;
      const id = userId(actor?.databaseId);
      const login =
        typeof actor?.login === "string" && GITHUB_LOGIN.test(actor.login)
          ? actor.login.toLowerCase()
          : undefined;
      if (
        actor?.__typename !== "User" ||
        !id ||
        !login ||
        generation === undefined ||
        repo !== `${repository.owner}/${repository.name}`.toLowerCase()
      )
        return undefined;

      const key = `${repository.repositoryId}:${login}`;
      const nowMs = now();
      expire(nowMs);
      let entry = entries.get(key);
      if (!entry || entry.expiresAtMs <= nowMs) {
        if (reads >= MAX_READS_PER_PULL || entries.size >= MAX_ENTRIES)
          return undefined;
        reads++;
        entry = {
          startedAtMs: nowMs,
          expiresAtMs: nowMs + TTL_MS,
          generation,
          writerId: writerId(pages, repository, login),
        };
        entries.set(key, entry);
      }
      if (entry.generation !== generation || entry.startedAtMs > nowMs)
        return undefined;
      const proven = await entry.writerId;
      return proven === id && now() < entry.expiresAtMs
        ? entry.expiresAtMs
        : undefined;
    }

    return {
      // Start farther along on the next refresh so that expired answers
      // near the start of a busy pull cannot crowd out its other authors.
      startAt(count) {
        const key = `${repository.repositoryId}:${number}`;
        const offset = cursors.get(key) ?? 0;
        cursors.delete(key);
        if (count <= MAX_READS_PER_PULL) return 0;
        if (cursors.size >= MAX_PULL_CURSORS) {
          const oldest = cursors.keys().next();
          if (!oldest.done) cursors.delete(oldest.value);
        }
        cursors.set(key, (offset + MAX_READS_PER_PULL) % count);
        return offset % count;
      },
      read,
    };
  };
}
