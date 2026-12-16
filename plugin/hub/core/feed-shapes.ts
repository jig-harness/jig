/**
 * What a value must look like to leave the hub for a viewer whose grant lists
 * repositories (`feed-scope.ts`): one allow-list for every reference and
 * every text, whatever record carries it.
 *
 * A record is described as a table of its public fields, each with the shape
 * its value must have. A field the table does not name stays behind, at any
 * depth, and so does a value that is not in its shape: a sentence that can
 * name a path, an address or another repository is not a word, a link that
 * does not name a granted repository is not a link this viewer may read. A
 * record this release does not know how to judge is therefore withheld, never
 * passed on.
 */
import { NEED_ACTS } from "../../shared/acts.ts";
import { grantAllows, type ViewerGrant } from "./feed-grants.ts";
import { asObject } from "./host-wire.ts";

/** What stands in a required text field the viewer may not read. */
export const WITHHELD = "not shown to this viewer";

/** Reads one value as the viewer may read it. `undefined` leaves its field out. */
export type Shape = (value: unknown, grant: ViewerGrant) => unknown;

/** A record's public fields. A required field must be listed; an optional one that is not stays private. */
export type Shapes<T> = { readonly [K in keyof T]: Shape };

/** A shape for a value that is there: a missing or unknown one stays as it is. */
const known =
  (read: Shape): Shape =>
  (value, grant) =>
    value == null ? value : read(value, grant);

const matching = (form: RegExp): Shape =>
  known((value) =>
    typeof value === "string" && form.test(value) ? value : WITHHELD,
  );

/** Text that is already on the forge or the tracker, where anyone who reads the repository reads it: a title, a comment, a framed question. */
export const posted: Shape = known((value) =>
  typeof value === "string" ? value : WITHHELD,
);

/** A word, an identifier or a plain sentence: nothing that can hold a path, a link, a mail address or `owner/name`. */
export const plain: Shape = matching(/^[\p{L}\p{N} .,;:'"()#+_=?!%-]{0,300}$/u);

/** A moment in time. */
export const time: Shape = matching(
  /^\d{4}-\d\d-\d\dT[\d:.]{5,18}(?:Z|[+-]\d\d:\d\d)$/,
);

export const flag: Shape = known((value) =>
  typeof value === "boolean" ? value : null,
);

export const count: Shape = known((value) =>
  typeof value === "number" && Number.isFinite(value) ? value : null,
);

/** A text of which only its presence is public. */
export const hidden: Shape = known(() => WITHHELD);

/** A field the viewer never reads, given `value` so that the record still reads. */
export const always =
  (value: unknown): Shape =>
  () =>
    value;

/** `shape`, for a required text: what does not pass it is named as withheld. */
export const orWithheld =
  (shape: Shape): Shape =>
  (value, grant) =>
    shape(value, grant) ?? WITHHELD;

/** The entries of a list that pass `shape`. */
export const listOf = (shape: Shape): Shape =>
  known((value, grant) =>
    Array.isArray(value)
      ? value.flatMap((entry) => {
          const read = shape(entry, grant);
          return read == null ? [] : [read];
        })
      : [],
  );

/** A nested record, rebuilt from its public fields; `null` for what is no record. */
export const record = <T>(shapes: Shapes<T>): Shape =>
  known((value, grant) => {
    const raw = asObject(value);
    return raw === null ? null : shaped(shapes, raw, grant);
  });

/** `shape`, for a record that says nothing without `fields`: `null` when the viewer may not read one of them. */
export const needing = (shape: Shape, ...fields: readonly string[]): Shape =>
  known((value, grant) => {
    const read = asObject(shape(value, grant));
    return read === null || fields.some((field) => read[field] == null)
      ? null
      : read;
  });

/** The public fields of `value`, each in its shape. */
export function shaped<T>(
  shapes: Shapes<T>,
  value: object,
  grant: ViewerGrant,
): T {
  const raw = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [field, shape] of Object.entries<Shape>(shapes)) {
    const read = shape(raw[field], grant);
    if (read !== undefined) out[field] = read;
  }
  return out as T;
}

const NAME = "[\\w.-]+/[\\w.-]+";
const PULL = /^PR #\d+$/;
/** `#3`, `owner/name#3`, or a tracker's `ENG-4`. */
const ITEM = new RegExp(`^(?:(${NAME})?#\\d+|[A-Z][A-Z0-9_]*-\\d+)$`);
/** `station@owner/name`, with the piece of work it holds. */
const ADDRESS = new RegExp(
  `^[a-z]+@(${NAME})(?:#(?:\\d+|[A-Z][A-Z0-9_]*-\\d+))?$`,
);
/** The forge a repository page is served from. */
const FORGE_HOST = "github.com";
/** Where a tracker that keeps its own site shows an item, under its repository owner's workspace. Only the item page is a publishable link: its workspace, route and key, with nothing after the key but an optional closing slash. */
const TRACKER_HOST = "linear.app";
const TRACKER_PAGE =
  /^\/[^/]+\/(?:browse|issue)\/[A-Za-z][A-Za-z0-9_]*-\d+\/?$/;
/** A comment's anchor on a forge page; any other query or fragment is not allowed. */
const COMMENT_FRAGMENT =
  /^#(?:issuecomment-|discussion_r|comment-)[A-Za-z0-9_-]+$/;

/** Whether `value` has the form `form` and names no repository outside the grant. */
function names(form: RegExp, value: unknown, grant: ViewerGrant): boolean {
  const found = typeof value === "string" ? form.exec(value) : null;
  return (
    found !== null && (found[1] === undefined || grantAllows(grant, found[1]))
  );
}

const isPull = (target: unknown): boolean =>
  typeof target === "string" && PULL.test(target);

/** Whether `key` is an item's key in a granted repository, or one that names none. */
export const readsItem = (grant: ViewerGrant, key: unknown): boolean =>
  names(ITEM, key, grant);

/** Whether `target` is a pull request's number or a readable item's key: the only targets that are public facts of a repository. */
export const readsTarget = (grant: ViewerGrant, target: unknown): boolean =>
  isPull(target) || readsItem(grant, target);

/** Whether the grant covers a repository owned by `owner`, for a tracker workspace the owner runs. */
function grantAllowsOwner(grant: ViewerGrant, owner: string): boolean {
  if (grant.repositories === "all") return true;
  return grant.repositories.some((repo) => repo.split("/")[0] === owner);
}

/** The repository a forge page path names, lower-cased; `null` when it names none. */
function repoFromPath(pathname: string): string | null {
  const [owner, name] = pathname.split("/").slice(1);
  return owner !== undefined &&
    owner !== "" &&
    name !== undefined &&
    name !== ""
    ? `${owner}/${name}`.toLowerCase()
    : null;
}

/** The workspace owner a tracker page path is under, lower-cased: its first segment, whatever its route; `null` when it names none. */
function trackerOwnerFromPath(pathname: string): string | null {
  const [owner] = pathname.split("/").slice(1);
  return owner !== undefined && owner !== "" ? owner.toLowerCase() : null;
}

/** A URL with only the components a forge or tracker page uses: no credentials, query or foreign port. */
function pageUrl(url: unknown): URL | null {
  if (typeof url !== "string" || !URL.canParse(url)) return null;
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.port !== "" && parsed.port !== "443") return null;
  if (parsed.search !== "") return null;
  if (parsed.hash !== "" && !COMMENT_FRAGMENT.test(parsed.hash)) return null;
  return parsed;
}

/** Whether `url` is a page of a granted repository on its forge, or of an item on its tracker's own site. Any other address may belong to anything, so it is not readable. */
export function readsLink(grant: ViewerGrant, url: unknown): boolean {
  const parsed = pageUrl(url);
  if (parsed === null) return false;
  if (parsed.hostname === FORGE_HOST) {
    const repo = repoFromPath(parsed.pathname);
    return repo !== null && grantAllows(grant, repo);
  }
  if (parsed.hostname === TRACKER_HOST) {
    const owner = trackerOwnerFromPath(parsed.pathname);
    return (
      TRACKER_PAGE.test(parsed.pathname) &&
      owner !== null &&
      grantAllowsOwner(grant, owner)
    );
  }
  return false;
}

/** The repository an item key names, lower-cased; `null` when it names none. */
function repoOfItem(key: unknown): string | null {
  const found = typeof key === "string" ? ITEM.exec(key) : null;
  return found?.[1]?.toLowerCase() ?? null;
}

/** The repository a forge page names, lower-cased; `null` for another destination. */
function repoOfUrl(url: unknown): string | null {
  const parsed = pageUrl(url);
  if (parsed === null || parsed.hostname !== FORGE_HOST) return null;
  return repoFromPath(parsed.pathname);
}

/** Whether `url` is a comment page of pull request `pr` in `repository`: its own forge page, not another repository's. */
export function readsCommentLink(
  grant: ViewerGrant,
  url: unknown,
  repository: string,
  pr: number,
): boolean {
  if (!readsLink(grant, url)) return false;
  const parsed = pageUrl(url);
  if (parsed === null || parsed.hostname !== FORGE_HOST) return false;
  const [owner, name, kind, number] = parsed.pathname.split("/").slice(1);
  return (
    owner !== undefined &&
    name !== undefined &&
    kind === "pull" &&
    number === String(pr) &&
    `${owner}/${name}`.toLowerCase() === repository.trim().toLowerCase()
  );
}

/** The repository or tracker owner a URL names even when its other components are not allowed. The owner comes from the path alone, so a longer or invalid route still names it. */
function destinationOf(url: unknown): {
  repo: string | null;
  owner: string | null;
} {
  if (typeof url !== "string" || !URL.canParse(url))
    return { repo: null, owner: null };
  const parsed = new URL(url);
  if (parsed.hostname === FORGE_HOST)
    return { repo: repoFromPath(parsed.pathname), owner: null };
  if (parsed.hostname === TRACKER_HOST)
    return { repo: null, owner: trackerOwnerFromPath(parsed.pathname) };
  return { repo: null, owner: null };
}

/**
 * Whether a row about one target may go out at all. An item's row carries the
 * item's title, and a pull request's row its link, so a link the row carries
 * must be readable and must not name another repository than the row's own;
 * a link that names a repository outside the grant rejects the whole row.
 */
export function readsRow(
  grant: ViewerGrant,
  row: { target?: unknown; url?: unknown; repo?: unknown },
): boolean {
  if (!isPull(row.target) && !readsItem(grant, row.target)) return false;
  const envelope =
    typeof row.repo === "string" && row.repo.trim() !== ""
      ? row.repo.trim().toLowerCase()
      : null;
  const targetRepo = repoOfItem(row.target);
  if (envelope !== null && targetRepo !== null && targetRepo !== envelope)
    return false;
  if (row.url == null || row.url === "") return true;
  if (readsLink(grant, row.url)) {
    const urlRepo = repoOfUrl(row.url);
    return urlRepo === null || envelope === null || urlRepo === envelope;
  }
  const destination = destinationOf(row.url);
  if (destination.repo !== null)
    return (
      grantAllows(grant, destination.repo) &&
      (envelope === null || destination.repo === envelope)
    );
  if (destination.owner !== null)
    return grantAllowsOwner(grant, destination.owner);
  return true;
}

const passing = (
  reads: (grant: ViewerGrant, value: unknown) => boolean,
): Shape => known((value, grant) => (reads(grant, value) ? value : null));

export const item: Shape = passing(readsItem);
export const target: Shape = passing(readsTarget);
export const link: Shape = passing(readsLink);
export const address: Shape = passing((grant, value) =>
  names(ADDRESS, value, grant),
);

/** The row's own repository. */
export const ownRepository: Shape = known((value, grant) =>
  typeof value === "string" && grantAllows(grant, value) ? value : WITHHELD,
);

/** A link and what follows it in words, as an answer's occurrence is kept; `null` when either part may not be read. */
export const linkAndWords: Shape = known((value, grant) =>
  typeof value === "string" &&
  value
    .split(" ")
    .every((part) => readsLink(grant, part) || plain(part, grant) === part)
    ? value
    : null,
);

/** The act a person is asked for, without the words that follow it: those can quote a run's question. */
export const actWord: Shape = known((value) => {
  const word =
    typeof value === "string" ? /^[a-z]+/i.exec(value)?.[0].toLowerCase() : "";
  return NEED_ACTS.find((act) => act.toLowerCase() === word) ?? WITHHELD;
});
