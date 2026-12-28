/**
 * The forge read behind trusted automation (`trusted-automation.ts`): a
 * listed bot's pull request's commits and files, and, where the bot's entry
 * sets `update_types`, each changed manifest's base and head documents at the
 * verified base and head commits, pinned to those commits. Every request,
 * including the cold-path manifest blob reads, goes through `ghApiJson` under
 * one shared read deadline (ADR-0021); the blobs are bounded in number and
 * size, fail closed when they cannot be read or parsed, and are kept with the
 * read in `AutomationCache` so subsequent ticks reuse them while the head and
 * base commit are unchanged.
 */
import { isUtf8 } from "node:buffer";
import { isRecord } from "../../../../../../plugin/shared/guards.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../../plugin/shared/outcome.ts";
import { currentMs } from "../../../../../../plugin/shared/time.ts";
import { ghApiJson } from "./merge-facts.ts";
import {
  authorSatisfied,
  type ForgeFacts,
  type ReadyRules,
} from "./merge-ready.ts";
import {
  type AutomationFacts,
  type AutomationFile,
  LISTING_PAGE,
  type TrustedAuthor,
  checkCommitPage,
  checkFilePage,
  parseListings,
  trustedEntryFor,
} from "../../../shared/drive/trusted-automation.ts";
import {
  MANIFEST,
  parseManifestDocument,
} from "../../../shared/drive/trusted-manifest.ts";

type BoundedGet = (
  path: string,
  label: string,
) => Promise<Outcome<unknown, "unreadable">>;

function validateReadInput(
  number: number,
  head: string,
  baseOid: string,
): Outcome<void, "unreadable"> {
  if (!/^[0-9a-f]{40}$/.test(head) || !/^[0-9a-f]{40}$/.test(baseOid))
    return failed("unreadable", "the head or the base is not a commit id");
  if (!Number.isSafeInteger(number) || number <= 0)
    return failed(
      "unreadable",
      "the pull request's number does not pass its form",
    );
  return ok(undefined);
}

/** One deadline covers every request: each gets what is left, and none starts after it or `ended()`. */
function boundedGet(
  slug: string | null,
  deadline: number,
  ended: () => boolean,
): BoundedGet {
  return (path, label) => {
    const left = Math.floor((deadline - currentMs()) / 1000);
    if (ended())
      return Promise.resolve(
        failed<"unreadable">(
          "unreadable",
          `the enclosing bound ended before ${label}`,
        ),
      );
    return left <= 0
      ? Promise.resolve(
          failed<"unreadable">(
            "unreadable",
            `the read's deadline ended before ${label}`,
          ),
        )
      : ghApiJson([path], slug, left, label, label);
  };
}

async function readPinnedPull(
  get: BoundedGet,
  repo: string,
  number: number,
  head: string,
  baseOid: string,
): Promise<Outcome<Record<string, unknown>, "unreadable">> {
  const read = await get(`repos/${repo}/pulls/${number}`, "pull request");
  if (!read.ok) return read;
  const pull = isRecord(read.value) ? read.value : {};
  const headSha = isRecord(pull.head) ? pull.head.sha : undefined;
  const baseSha = isRecord(pull.base) ? pull.base.sha : undefined;
  if (typeof headSha !== "string" || typeof baseSha !== "string")
    return failed(
      "unreadable",
      "the pull request's response carries no usable head or base commit id",
    );
  if (headSha !== head || baseSha !== baseOid)
    return failed(
      "unreadable",
      "the pull request's head or base moved while its commits and files were read",
    );
  return ok(pull);
}

/** A count no listing page can match refuses before any listing is requested. */
function checkListingBounds(
  pull: Record<string, unknown>,
): Outcome<void, "unreadable"> {
  for (const [count, what] of [
    [pull.changed_files, "files"],
    [pull.commits, "commits"],
  ] as const)
    if (
      typeof count !== "number" ||
      !Number.isInteger(count) ||
      count < 1 ||
      count >= LISTING_PAGE
    )
      return failed(
        "unreadable",
        `the pull request's ${what} count is not one a single listing page holds`,
      );
  return ok(undefined);
}

async function readCheckedFiles(
  get: BoundedGet,
  repo: string,
  number: number,
  expectedCount: unknown,
): Promise<Outcome<{ value: unknown; count: number }, "unreadable">> {
  const files = await get(
    `repos/${repo}/pulls/${number}/files?per_page=${LISTING_PAGE}`,
    "pull request files",
  );
  if (!files.ok) return files;
  const filesOk = checkFilePage(files.value);
  if (!filesOk.ok) return filesOk;
  if (expectedCount !== filesOk.value)
    return failed(
      "unreadable",
      "the file listing does not match the pull request's count at the start",
    );
  return ok({ value: files.value, count: filesOk.value });
}

async function readCheckedCommits(
  get: BoundedGet,
  repo: string,
  number: number,
  head: string,
  expectedCount: unknown,
): Promise<Outcome<{ value: unknown; count: number }, "unreadable">> {
  const commits = await get(
    `repos/${repo}/pulls/${number}/commits?per_page=${LISTING_PAGE}`,
    "pull request commits",
  );
  if (!commits.ok) return commits;
  const commitsOk = checkCommitPage(commits.value, head);
  if (!commitsOk.ok) return commitsOk;
  if (expectedCount !== commitsOk.value)
    return failed(
      "unreadable",
      "the commit listing does not match the pull request's count at the start",
    );
  return ok({ value: commits.value, count: commitsOk.value });
}

/** The listings must match the counts the closing read reports; the opening counts were checked as each page arrived. */
function checkSnapshotCounts(
  after: Record<string, unknown>,
  filesCount: number,
  commitsCount: number,
): Outcome<void, "unreadable"> {
  if (after.changed_files !== filesCount || after.commits !== commitsCount)
    return failed(
      "unreadable",
      "the listings do not match the pull request's counts after they were read",
    );
  return ok(undefined);
}

/** The most manifest blobs one read fetches: the base and head document of each changed manifest. */
export const MAX_MANIFEST_BLOBS = 40;

/** The largest manifest blob read, in bytes. */
export const MAX_MANIFEST_BYTES = 1024 * 1024;

/** A repository-relative path, each part encoded for a URL path. */
const pathPart = (path: string) =>
  path.split("/").map(encodeURIComponent).join("/");

/** Whether a changed file is a manifest whose base and head documents the policy compares. */
function isManifest(file: AutomationFile): boolean {
  return (file.path.split("/").at(-1) ?? "") === MANIFEST;
}

/** One manifest blob's text, decoded from the forge's base64 answer within the size bound and parsed strictly. */
async function readManifestBlob(
  get: BoundedGet,
  repo: string,
  path: string,
  ref: string,
  label: string,
): Promise<Outcome<string, "unreadable">> {
  const read = await get(
    `repos/${repo}/contents/${pathPart(path)}?ref=${ref}`,
    label,
  );
  if (!read.ok) return read;
  const file = read.value;
  if (
    !isRecord(file) ||
    file.type !== "file" ||
    file.encoding !== "base64" ||
    typeof file.content !== "string"
  )
    return failed("unreadable", `the ${label} answer carries no file content`);
  const size = file.size;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0)
    return failed("unreadable", `the ${label} answer carries no usable size`);
  if (size > MAX_MANIFEST_BYTES)
    return failed(
      "unreadable",
      `the ${label} blob is ${size} bytes, over the ${MAX_MANIFEST_BYTES}-byte bound`,
    );
  const compact = file.content.replace(/\s/g, "");
  // Base64 writes four characters for every three bytes, so an answer whose
  // text passes that bound holds more bytes than the size bound allows.
  if (compact.length > Math.ceil(MAX_MANIFEST_BYTES / 3) * 4)
    return failed(
      "unreadable",
      `the ${label} content is over the ${MAX_MANIFEST_BYTES}-byte bound`,
    );
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact))
    return failed("unreadable", `the ${label} answer is not base64`);
  const bytes = Buffer.from(compact, "base64");
  if (bytes.length > MAX_MANIFEST_BYTES)
    return failed(
      "unreadable",
      `the ${label} blob is ${bytes.length} bytes, over the ${MAX_MANIFEST_BYTES}-byte bound`,
    );
  if (bytes.length !== size)
    return failed(
      "unreadable",
      `the ${label} blob is ${bytes.length} bytes, not the ${size} it reports`,
    );
  // Decoding replaces malformed bytes, so two different documents could read alike.
  if (!isUtf8(bytes))
    return failed("unreadable", `the ${label} blob is not UTF-8 text`);
  const text = bytes.toString("utf8");
  const parsed = parseManifestDocument(text);
  if (!parsed.ok)
    return failed("unreadable", `the ${label} blob ${parsed.failure.reason}`);
  return ok(text);
}

/** Read the base and head documents of every changed manifest, within the blob count bound. */
async function withManifestBlobs(
  files: readonly AutomationFile[],
  get: BoundedGet,
  repo: string,
  head: string,
  baseOid: string,
): Promise<Outcome<AutomationFile[], "unreadable">> {
  const manifests = files.filter(isManifest);
  if (manifests.length * 2 > MAX_MANIFEST_BLOBS)
    return failed(
      "unreadable",
      `the pull request changes ${manifests.length} manifests, over the ${MAX_MANIFEST_BLOBS / 2}-manifest bound`,
    );
  const out: AutomationFile[] = [];
  for (const file of files) {
    if (!isManifest(file)) {
      out.push(file);
      continue;
    }
    const before = await readManifestBlob(
      get,
      repo,
      file.previous ?? file.path,
      baseOid,
      `${file.path} at the base`,
    );
    if (!before.ok) return before;
    const after = await readManifestBlob(
      get,
      repo,
      file.path,
      head,
      `${file.path} at the head`,
    );
    if (!after.ok) return after;
    out.push({ ...file, before: before.value, after: after.value });
  }
  return ok(out);
}

/**
 * A pull request's commits and files at `head`, from the forge's listings of
 * the pull request itself, so they describe the pull request's own diff and
 * commits and not a comparison the forge may compute from another merge
 * base. The commit listing ends at the head, which pins what it read; a
 * listing that fills its page does not read whole. With `manifests`, each
 * changed manifest's base and head documents are read at the verified base
 * and head commits through the same deadline. With `slug` `null` the
 * repository is the one the forge client's own view of the working directory
 * names.
 */
async function readAutomationFacts(
  slug: string | null,
  number: number,
  head: string,
  baseOid: string,
  manifests: boolean,
  timeoutSec: number,
  ended: () => boolean = () => false,
): Promise<Outcome<AutomationFacts, "unreadable">> {
  const valid = validateReadInput(number, head, baseOid);
  if (!valid.ok) return valid;
  const repo = slug ?? "{owner}/{repo}";
  const get = boundedGet(slug, currentMs() + timeoutSec * 1000, ended);
  // The pull request's head and base are confirmed before and after the
  // listings, and its counts must match what the listings hold, so a listing
  // from another revision or a partial one does not pass.
  const before = await readPinnedPull(get, repo, number, head, baseOid);
  if (!before.ok) return before;
  const bounded = checkListingBounds(before.value);
  if (!bounded.ok) return bounded;
  // Each page is held to the first snapshot as it arrives, so a mismatch
  // refuses without the requests that cannot change the answer.
  const files = await readCheckedFiles(
    get,
    repo,
    number,
    before.value.changed_files,
  );
  if (!files.ok) return files;
  const commits = await readCheckedCommits(
    get,
    repo,
    number,
    head,
    before.value.commits,
  );
  if (!commits.ok) return commits;
  const after = await readPinnedPull(get, repo, number, head, baseOid);
  if (!after.ok) return after;
  const matched = checkSnapshotCounts(
    after.value,
    files.value.count,
    commits.value.count,
  );
  if (!matched.ok) return matched;
  const listings = parseListings(commits.value.value, files.value.value, head);
  if (!listings.ok || !manifests) return listings;
  const blobs = await withManifestBlobs(
    listings.value.files,
    get,
    repo,
    head,
    baseOid,
  );
  return blobs.ok ? ok({ ...listings.value, files: blobs.value }) : blobs;
}

/** The key prefix of a kept read; the repository's slug and the pull request's number follow. */
export const AUTOMATION_CACHE_PREFIX = "forge:trusted-automation:";

/** Where a caller keeps a read for the next one: the tick's reads between ticks. */
export interface AutomationCache {
  get<T>(key: string): T | null;
  set(key: string, value: unknown): void;
}

/** A kept read: the head and the base commit it was read at, whether it holds the manifests' documents, and what it read. */
interface Kept {
  head: string;
  baseOid: string;
  manifests: boolean;
  facts: AutomationFacts;
}

/** The kept read for this head and base commit; `null` where `manifests` are needed and it holds none. */
function keptOf(
  value: unknown,
  head: string,
  baseOid: string,
  manifests: boolean,
): Kept | null {
  if (!isRecord(value) || value.head !== head || value.baseOid !== baseOid)
    return null;
  if (manifests && value.manifests !== true) return null;
  const facts = value.facts;
  if (
    !isRecord(facts) ||
    facts.head !== head ||
    !Array.isArray(facts.commits) ||
    !Array.isArray(facts.files)
  )
    return null;
  return value as unknown as Kept;
}

/**
 * The listed entry whose rules need a pull request's commits and files, or
 * `null` where the Ready predicate needs none of them. It needs them when its
 * author is a bot the list names, and its head is known to be in the
 * repository (a fork, or a head not known to be in the repository, already
 * fails the rule), and condition 8 does not already hold through verified
 * repository write access or a qualifying approval.
 */
function entryNeedingRead(
  facts: ForgeFacts,
  rules: ReadyRules,
): TrustedAuthor | null {
  const list = rules.trustedAutomation;
  // With no reviewer app a person's approval is the review witness, so the
  // exception cannot change the lane and the reads are not made.
  return rules.reviewerApp !== null &&
    list?.ok === true &&
    facts.crossRepository === false &&
    !authorSatisfied(facts)
    ? trustedEntryFor(facts.author, list.value)
    : null;
}

/**
 * The commits and files the Ready predicate needs for a pull request by a
 * listed bot, read at its head; `undefined` when it needs none
 * (`entryNeedingRead`). The manifests' documents are read only where the
 * bot's entry sets `update_types`, the one rule that compares them. A head's
 * commits and files never change, so a read kept in `cache` for the same head
 * and base commit is reused, unless it lacks documents the entry now needs.
 */
export async function automationFor(
  slug: string | null,
  facts: ForgeFacts,
  rules: ReadyRules,
  timeoutSec: number,
  cache?: AutomationCache,
  ended?: () => boolean,
): Promise<Outcome<AutomationFacts, "unreadable"> | undefined> {
  const entry = entryNeedingRead(facts, rules);
  if (entry === null) return undefined;
  const manifests = entry.updateTypes !== null;
  const baseOid = facts.baseOid ?? "";
  if (!/^[0-9a-f]{40}$/.test(baseOid))
    return failed("unreadable", "its base commit was not read");
  // With no slug the repository is the working directory's: one per process.
  const key = `${AUTOMATION_CACHE_PREFIX}${slug ?? "."}:${facts.number}`;
  const kept =
    cache === undefined
      ? null
      : keptOf(cache.get<unknown>(key), facts.head, baseOid, manifests);
  if (kept !== null) return ok(kept.facts);
  const read = await readAutomationFacts(
    slug,
    facts.number,
    facts.head,
    baseOid,
    manifests,
    timeoutSec,
    ended,
  );
  // A read that finished after the enclosing bound ended is not kept.
  if (read.ok && cache !== undefined && ended?.() !== true)
    cache.set(key, {
      head: facts.head,
      baseOid,
      manifests,
      facts: read.value,
    } satisfies Kept);
  return read;
}
