// The managed branch's changelog supplies the released versions. The forge
// supplies tag names and the state of the configured release pull request.
import { parseChangelogSection } from "../../../../plugin/shared/changelog/config.ts";
import {
  detectFormat,
  formatOf,
  releasedVersions,
} from "../../../../plugin/shared/changelog/formats.ts";
import { ok } from "../core/outcome.ts";
import type { TrustedRead } from "../storage/source-model.ts";
import { headChecks } from "../core/pull-readiness.ts";
import { object } from "../server/wire.ts";
import { visibleRepository } from "./github-base.ts";
import type { GithubRepository, ManagedBase } from "./github-reader-types.ts";
import { BLOB_OPERATION } from "./github-repo-icon.ts";
import { answerErrors, Gathered, missing } from "./graphql.ts";
import {
  type PageReader,
  type PageRequest,
  type ReadOutcome,
  type TargetAnswer,
  unread,
} from "./read.ts";
import { commitSha, itemNumber, stableId } from "./values.ts";

const IDENTITY = `databaseId owner {
  ... on User { databaseId }
  ... on Organization { databaseId }
}`;
const PAGE_INFO = "pageInfo { hasNextPage endCursor }";
const FILE_QUERY = (operation: "JigReleaseConfig" | "JigReleaseChangelog") =>
  `query ${operation}($owner: String!, $name: String!, $file: String!) {
    repository(owner: $owner, name: $name) {
      ${IDENTITY}
      file: object(expression: $file) {
        __typename
        ... on Blob { oid byteSize isBinary text isTruncated }
      }
    }
  }`;
const TAG_QUERY = `query JigReleaseTags($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    ${IDENTITY}
    refs(refPrefix: "refs/tags/", first: 100, after: $cursor) {
      nodes { name }
      ${PAGE_INFO}
    }
  }
}`;
const PULL_QUERY = `query JigReleasePulls(
  $owner: String!, $name: String!, $head: String!, $base: String!, $cursor: String
) {
  repository(owner: $owner, name: $name) {
    ${IDENTITY}
    pullRequests(states: [OPEN], headRefName: $head, baseRefName: $base, first: 100, after: $cursor) {
      nodes { number headRepository { databaseId } }
      ${PAGE_INFO}
    }
  }
}`;

async function pageOf(
  pages: PageReader,
  repository: GithubRepository,
  request: PageRequest,
  absentField?: string,
) {
  const { owner, name } = repository;
  const answer = await pages.page({
    ...request,
    variables: { owner, name, ...request.variables },
  });
  if (!answer.ok) return answer;
  const found = visibleRepository(answer.value, repository);
  if (!found) return unread("not-visible");
  const errors = answerErrors(answer.value);
  if (
    errors.some(
      (error) => !absentField || !missing(error, ["repository", absentField]),
    )
  )
    return unread("incomplete-read");
  return ok(found);
}

async function blobAt(
  pages: PageReader,
  repository: GithubRepository,
  operation: "JigReleaseConfig" | "JigReleaseChangelog",
  file: string,
): Promise<ReadOutcome<string | null>> {
  const page = await pageOf(
    pages,
    repository,
    { operation, query: FILE_QUERY(operation), variables: { file } },
    "file",
  );
  if (!page.ok) return page;
  if (page.value.file === null) return ok(null);
  const blob = object(page.value.file);
  if (blob?.__typename !== "Blob" || blob.isBinary === true)
    return unread("incomplete-read");
  if (blob.isTruncated === false && typeof blob.text === "string")
    return ok(blob.text);
  return readTruncatedBlob(pages, repository, blob);
}

// The forge truncates large GraphQL text fields. Use the immutable object
// selected at the managed tip over the existing governed Git blob route.
async function readTruncatedBlob(
  pages: PageReader,
  { owner, name }: GithubRepository,
  blob: { oid?: unknown; byteSize?: unknown },
): Promise<ReadOutcome<string>> {
  const oid = commitSha(blob.oid);
  const bytes = blob.byteSize;
  if (
    !oid ||
    typeof bytes !== "number" ||
    bytes > 8 * 1024 * 1024 ||
    bytes <= 0
  )
    return unread("incomplete-read");
  const answer = await pages.page({
    operation: BLOB_OPERATION,
    query: "",
    variables: { owner, name, oid },
  });
  if (!answer.ok) return answer;
  const body = object(answer.value.data);
  if (
    body?.sha !== oid ||
    body.encoding !== "base64" ||
    typeof body.content !== "string"
  )
    return unread("incomplete-read");
  const content = Buffer.from(body.content, "base64");
  if (content.byteLength !== bytes) return unread("incomplete-read");
  try {
    return ok(new TextDecoder("utf-8", { fatal: true }).decode(content));
  } catch {
    return unread("invalid-reply");
  }
}

async function readConnection(
  pages: PageReader,
  repository: GithubRepository,
  request: PageRequest,
  field: "refs" | "pullRequests",
): Promise<ReadOutcome<readonly unknown[]>> {
  const result = new Gathered();
  while (!result.done) {
    const page = await pageOf(pages, repository, {
      ...request,
      variables: { ...request.variables, cursor: result.cursor },
    });
    if (!page.ok) return page;
    if (!result.add(page.value[field])) return unread("incomplete-read");
  }
  return ok(result.nodes);
}

interface ReleasePull {
  readonly number: number;
  readonly url: string;
  readonly blockers: readonly string[];
}

export interface ReleaseInventory {
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly configured: boolean;
  readonly untagged: readonly { version: string; tag: string; next: string }[];
  readonly releasePull: ReleasePull | null;
}

type ReadPull = (number: number) => Promise<ReadOutcome<TargetAnswer>>;
const isForgeRead = (
  read: TrustedRead,
): read is Extract<TrustedRead, { kind: "forge" }> => read.kind === "forge";

function checkBlockers(
  answer: Extract<TargetAnswer, { kind: "found" }>,
): string[] {
  const checks = answer.pullReadiness && headChecks(answer.pullReadiness);
  if (!checks) return ["Required checks could not be read."];
  return [
    ...checks.required.flatMap(({ name, status }) =>
      status === "passed" ? [] : [`Required check ${name} is ${status}.`],
    ),
    ...checks.missing.map((name) => `Waiting for required check ${name}.`),
  ];
}

function reviewBlockers(
  answer: Extract<TargetAnswer, { kind: "found" }>,
): string[] {
  const blockers: string[] = [];
  if (!answer.reviewThreads) blockers.push("Review threads could not be read.");
  else {
    const open = answer.reviewThreads.filter(({ resolved }) => !resolved);
    if (open.length > 0)
      blockers.push(`Resolve ${open.length} open review thread(s).`);
  }
  const observation = answer.reads.find(isForgeRead)?.observation;
  const decision = observation?.approvalEvidence?.forgeDecision;
  if (decision === "review-required")
    blockers.push("Review approval is required.");
  if (decision === "changes-requested")
    blockers.push("A reviewer requested changes.");
  if (decision === undefined || decision === "unavailable")
    blockers.push("Review approval could not be checked.");
  return blockers;
}

function releaseBlockers(
  answer: Extract<TargetAnswer, { kind: "found" }>,
): string[] {
  const observation = answer.reads.find(isForgeRead)?.observation;
  const blockers = [...checkBlockers(answer), ...reviewBlockers(answer)];
  const readiness = answer.pullReadiness;
  if (observation?.isDraft)
    blockers.push("Mark the release pull request ready.");
  if (readiness?.mergeable === "CONFLICTING")
    blockers.push("Resolve the merge conflict.");
  else if (readiness?.mergeable !== "MERGEABLE")
    blockers.push("Mergeability could not be checked.");
  if (readiness?.mergeState === "BEHIND")
    blockers.push("Update the release branch.");
  if (blockers.length === 0 && readiness?.mergeState !== "CLEAN")
    blockers.push(
      `Check the pull request's merge status (${readiness?.mergeState ?? "unknown"}).`,
    );
  return blockers;
}

async function findReleasePull(
  pages: PageReader,
  repository: GithubRepository,
  base: string,
  head: string,
  readPull: ReadPull,
): Promise<ReadOutcome<ReleasePull | null>> {
  const pulls = await readConnection(
    pages,
    repository,
    {
      operation: "JigReleasePulls",
      query: PULL_QUERY,
      variables: { base, head },
    },
    "pullRequests",
  );
  if (!pulls.ok) return pulls;
  const candidates = pulls.value.map(object);
  const numberOf = (pull: ReturnType<typeof object>) =>
    itemNumber(pull?.number);
  if (candidates.some((pull) => !numberOf(pull)))
    return unread("incomplete-read");
  const own = candidates.filter(
    (pull) =>
      stableId(object(pull?.headRepository)?.databaseId) ===
      repository.repositoryId,
  );
  if (own.length > 1) return unread("incomplete-read");
  const number = numberOf(own[0]);
  if (number === undefined) return ok(null);
  const pulled = await readPull(number);
  const found =
    pulled.ok && pulled.value.kind === "found" ? pulled.value : undefined;
  const forge = found?.reads.find(isForgeRead)?.observation;
  const current =
    forge?.state === "open" &&
    forge.approvalEvidence?.baseRef === base &&
    found?.pullReadiness?.headBranch?.name === head &&
    found.pullReadiness.headBranch.repositoryId === repository.repositoryId;
  return ok({
    number,
    url: `https://github.com/${repository.owner}/${repository.name}/pull/${number}`,
    blockers:
      current && found
        ? releaseBlockers(found)
        : [
            "The pull request changed or its blockers could not be read. Refresh its status.",
          ],
  });
}

function owedTags(
  versions: readonly string[],
  prefix: string,
  tags: ReadonlySet<string>,
) {
  const canonical = new Set(versions.map((version) => `${prefix}${version}`));
  return versions.flatMap((version) => {
    const tag = `${prefix}${version}`;
    // A name that is another version's canonical tag must not also settle
    // this version as a bare tag when the configured prefix ends in a digit.
    return tags.has(tag) || (!canonical.has(version) && tags.has(version))
      ? []
      : [{ version, tag }];
  });
}

function settings(
  text: string | null,
): ReadOutcome<ReturnType<typeof parseChangelogSection>> {
  try {
    const parsed: unknown = text === null ? null : Bun.YAML.parse(text);
    const root = object(parsed);
    return parsed == null || root
      ? ok(parseChangelogSection(root?.changelog))
      : unread("invalid-reply");
  } catch {
    return unread("invalid-reply");
  }
}

export async function readReleaseInventory(
  pages: PageReader,
  repository: GithubRepository,
  { baseBranch, baseSha }: ManagedBase,
  readPull: ReadPull,
): Promise<ReadOutcome<ReleaseInventory>> {
  const position = { baseBranch, baseSha };
  const config = await blobAt(
    pages,
    repository,
    "JigReleaseConfig",
    `${baseSha}:.config/jig.yaml`,
  );
  if (!config.ok) return config;
  const parsed = settings(config.value);
  if (!parsed.ok) return parsed;
  const changelog = parsed.value;
  if (!changelog)
    return ok({
      ...position,
      configured: false,
      untagged: [],
      releasePull: null,
    });
  const doc = await blobAt(
    pages,
    repository,
    "JigReleaseChangelog",
    `${baseSha}:${changelog.file}`,
  );
  if (!doc.ok) return doc;
  const format = changelog.format
    ? formatOf(changelog.format)
    : detectFormat(doc.value ?? "");
  if (!format || doc.value === null) return unread("incomplete-read");
  const versions = [...new Set(releasedVersions(doc.value, format))];
  const tags = await readConnection(
    pages,
    repository,
    { operation: "JigReleaseTags", query: TAG_QUERY, variables: {} },
    "refs",
  );
  if (!tags.ok) return tags;
  const names = tags.value.map((node) => object(node)?.name);
  if (
    !names.every(
      (name): name is string => typeof name === "string" && name.length > 0,
    )
  )
    return unread("incomplete-read");
  const pull =
    changelog.release.push === "pull-request"
      ? await findReleasePull(
          pages,
          repository,
          baseBranch,
          changelog.release.branch,
          readPull,
        )
      : ok(null);
  if (!pull.ok) return pull;
  const next =
    changelog.release.taggedBy === "person"
      ? "A person creates the tag."
      : "Check the release workflow and the releasing commit's required checks.";
  return ok({
    ...position,
    configured: true,
    untagged: owedTags(versions, changelog.tagPrefix, new Set(names)).map(
      (release) => ({ ...release, next }),
    ),
    releasePull: pull.value,
  });
}
