/**
 * The hub for an enrolled tick's tests: a local server that signs its
 * answers as a real hub does (`signedHub`), and the copy a hub would hold of
 * a world's fake forge (`heldCopy`), built from the same files the world's
 * `gh` answers from (fixtures.ts): its open and merged pull requests as the
 * listing gives them (the merges with the closed-work retention's start
 * their listing covers), each one's comments as their listing gives them,
 * its unresolved review threads (`threads-<pr>`). The copy holds each as
 * GitHub's REST resources give it (`plugin/hub/core/world-facts.ts`), so a
 * tick through the hub takes apart the same facts as a direct one.
 */
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  checkFact,
  reviewCommentFact,
  reviewFact,
} from "../../hub/core/world-facts.ts";
import { packHostRead } from "../../hub/core/host-read-size.ts";
import { CLOSED_WORK_MS } from "../../shared/closed-work.ts";
import { currentMs, parseMs } from "../../shared/time.ts";
import {
  KEY_HEADER,
  NONCE_HEADER,
  SIGNATURE_HEADER,
  signedBody,
} from "../../hub/core/host-wire.ts";
import { writeHubCredentials } from "../../hub/host/credentials.ts";
import { SLUG, type World } from "./fixtures.ts";
import { dispatchState } from "./launch-fixtures.ts";

/**
 * Commit `yaml` as the checkout's `.config/jig.yaml` and push it to the
 * origin's default branch (the world's origin, `withOrigin`), so the clone's
 * fetched default branch holds what the forge's does; and name the forge's
 * repository the checkout is, as `gh repo set-default` records it (the
 * world's Git names its remote by the forge's URL, fixtures.ts).
 */
export function publishConfig(w: World, yaml: string): void {
  const git = (...args: string[]) =>
    expectSpawnExit(
      Bun.spawnSync(["git", "-C", w.repo, ...args], {
        env: w.env,
        stdout: "pipe",
        stderr: "pipe",
      }),
      0,
      `git ${args.join(" ")}`,
    );
  mkdirSync(join(w.repo, ".config"), { recursive: true });
  writeFileSync(join(w.repo, ".config", "jig.yaml"), yaml);
  git("add", ".config/jig.yaml");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.com",
    "commit",
    "-q",
    "-m",
    "configure dispatch",
  );
  git("push", "-q", "origin", "HEAD:main");
  git("config", "remote.origin.gh-resolved", SLUG);
}

/**
 * Hold the fixture host's hub credentials for the hub at `url`, where the
 * tick's dispatch state reads them, written as a host writes them
 * (`writeHubCredentials`). The machine file that names the hub is each
 * test's own: its accounts, stages and repositories are what the test
 * enrolls.
 */
export function holdHubCredentials(
  w: World,
  url: string,
  fingerprint: string,
): void {
  const held = writeHubCredentials(
    {
      host: "fictional-test-host",
      credential: "h".repeat(43),
      watchCredential: "w".repeat(43),
      expiresAt: currentMs() + 60_000,
      url,
      fingerprint,
    },
    join(dispatchState(w), "hub", "credentials.json"),
  );
  if (!held.ok) throw new Error(held.failure.reason);
}

/** One target of the copy as `read` answers it. */
export interface CopyTarget {
  target: string;
  kind: string;
  open: boolean;
  departed: false;
  copiedAt: number;
  confirmedAt: number;
  facts: Record<string, unknown>;
}

/** The copy's targets: the repository's (`repo`), each pull request's (`pull:<n>`), and each issue's (`issue:<n>`). */
export type Copy = Map<string, CopyTarget>;

/** A pull request as the fixture's listing gives it. */
interface Listed {
  number: number;
  url?: string;
  title?: string;
  body?: string;
  headRefName?: string;
  headRefOid?: string;
  baseRefName?: string;
  baseRefOid?: string;
  createdAt?: string;
  updatedAt?: string;
  mergedAt?: string;
  mergeCommit?: { oid: string };
  mergeable?: string;
  isDraft?: boolean;
  isCrossRepository?: boolean;
  author?: { login: string; is_bot?: boolean };
  assignees?: Array<{ login: string }>;
  labels?: Array<{ name: string }>;
  statusCheckRollup?: Array<Record<string, unknown>>;
  closingIssuesReferences?: {
    pageInfo: { hasNextPage: boolean };
    nodes: Array<{ number: number; repository: { nameWithOwner: string } }>;
  };
}

/** A comment as the fixture's listing gives it. */
interface Comment {
  id: number;
  body: string;
  user?: { login: string };
  author_association?: string;
  created_at?: string;
  updated_at?: string;
  html_url?: string;
}

const held = (value: unknown, at: number) => ({
  value,
  version: at,
  copiedAt: at,
  confirmedAt: at,
});

const MERGEABLE: Record<string, boolean | null> = {
  MERGEABLE: true,
  CONFLICTING: false,
  UNKNOWN: null,
};

/** A listed author's REST login: a bot's `app/name` as `name[bot]`. */
const restLogin = (author: Listed["author"]) =>
  author === undefined
    ? undefined
    : author.login.startsWith("app/")
      ? `${author.login.slice("app/".length)}[bot]`
      : author.login;

/** The closing references a listed pull request carries, and whether the list is whole. */
const closingFacts = (closing: Listed["closingIssuesReferences"]) => ({
  refs: (closing?.nodes ?? []).map((n) => ({
    number: n.number,
    repository: n.repository.nameWithOwner,
  })),
  complete: closing?.pageInfo.hasNextPage !== true,
});

/** The mergeability a listed pull request reports, keyed to the head it was read at. */
const mergeableFacts = (pr: Listed, head: string) =>
  pr.mergeable === undefined
    ? {}
    : { mergeable: MERGEABLE[pr.mergeable], mergeableHead: head };

/** A listed pull request's own facts as GitHub's REST resources give them. */
function headerFacts(pr: Listed, head: string): Record<string, unknown> {
  const merged = pr.mergedAt !== undefined;
  return {
    title: pr.title ?? "",
    state: merged ? "closed" : "open",
    head,
    draft: pr.isDraft ?? false,
    merged,
    url: pr.url ?? null,
    updatedAt: pr.updatedAt ?? null,
    created: pr.createdAt ?? null,
    body: pr.body ?? null,
    author: restLogin(pr.author) ?? null,
    baseRef: pr.baseRefName ?? null,
    baseHead: pr.baseRefOid ?? null,
    headRef: pr.headRefName ?? null,
    headRepo: pr.isCrossRepository === true ? "someone/fork" : SLUG,
    mergedAt: pr.mergedAt ?? null,
    // The hub writes a merged pull request's merge commit beside its merge time.
    ...(merged ? { mergeCommit: pr.mergeCommit?.oid ?? null } : {}),
    labels: (pr.labels ?? []).map((l) => l.name).sort(),
    assignees: (pr.assignees ?? []).map((a) => a.login).sort(),
    closing: closingFacts(pr.closingIssuesReferences),
    ...mergeableFacts(pr, head),
  };
}

/** A listed comment as the copy keeps it. */
const commentValue = (c: Comment) => ({
  author: c.user?.login ?? null,
  association: c.author_association ?? null,
  body: c.body,
  createdAt: c.created_at ?? null,
  updatedAt: c.updated_at ?? null,
  url: c.html_url ?? null,
});

/** A listed check, a run or a status, as the copy keeps it under its fact's name. */
function checkEntry(
  check: Record<string, unknown>,
  index: number,
  head: string,
): [string, unknown] {
  const lower = (value: unknown) =>
    typeof value === "string" ? value.toLowerCase() : null;
  return check.__typename === "StatusContext"
    ? [
        `status:${String(check.context)}`,
        { state: lower(check.state), head, url: check.targetUrl ?? null },
      ]
    : [
        `check:${index + 1}`,
        {
          name: check.name,
          status: "completed",
          conclusion: lower(check.conclusion),
          head,
          url: check.detailsUrl ?? null,
          suite: "1",
        },
      ];
}

/** A review comment as the fixture's `review-comments-<pr>.json` holds it. */
interface ReviewCommentFixture extends Comment {
  in_reply_to_id?: number | null;
  thread?: string;
}

/** One pull request's facts as the copy holds them, confirmed at `at`. */
function pullFacts(
  pr: Listed,
  comments: readonly Comment[],
  threads: number,
  at: number,
  files: readonly string[] | null = null,
  extra: {
    reviewComments?: readonly ReviewCommentFixture[];
    resolvedThreads?: ReadonlySet<string>;
    checkRuns?: readonly unknown[];
    reviews?: readonly unknown[];
    closedUnmerged?: boolean;
  } = {},
): Record<string, unknown> {
  const head = pr.headRefOid ?? "a".repeat(40);
  const closed = pr.mergedAt !== undefined || extra.closedUnmerged === true;
  const header = {
    ...headerFacts(pr, head),
    ...(extra.closedUnmerged === true
      ? { state: "closed", merged: false }
      : {}),
  };
  const threadEntries: Array<[string, unknown]> = [];
  const reviewCommentEntries: Array<[string, unknown]> = [];
  if (extra.reviewComments !== undefined) {
    const byThread = new Map<string, ReviewCommentFixture[]>();
    for (const c of extra.reviewComments) {
      const fact = reviewCommentFact(c);
      if (fact !== null) reviewCommentEntries.push([fact.fact, fact.value]);
      if (typeof c.thread === "string" && c.thread !== "") {
        const list = byThread.get(c.thread) ?? [];
        list.push(c);
        byThread.set(c.thread, list);
      }
    }
    for (const [id, list] of byThread) {
      const sorted = [...list].sort((a, b) => a.id - b.id);
      threadEntries.push([
        `thread:${id}`,
        {
          resolved: extra.resolvedThreads?.has(id) === true,
          rootCommentId: sorted[0]?.id ?? null,
        },
      ]);
    }
  } else {
    for (let i = 0; i < threads; i++)
      threadEntries.push([`thread:T${i}`, { resolved: false }]);
  }
  const checkEntries: Array<[string, unknown]> =
    extra.checkRuns !== undefined
      ? extra.checkRuns.flatMap((raw) => {
          const fact = checkFact(raw, at);
          return fact === null ? [] : [[fact.fact, fact.value]];
        })
      : (pr.statusCheckRollup ?? []).map((check, i) =>
          checkEntry(check, i, head),
        );
  const reviewEntries: Array<[string, unknown]> = (extra.reviews ?? []).flatMap(
    (raw) => {
      const fact = reviewFact(raw);
      return fact === null ? [] : [[fact.fact, fact.value]];
    },
  );
  const facts: Record<string, unknown> = {
    ...header,
    ...(files === null || (closed && pr.mergedAt === undefined)
      ? {}
      : {
          files: {
            head,
            baseRef: pr.baseRefName ?? null,
            baseHead: pr.baseRefOid ?? null,
            names: files,
            complete: true,
          },
        }),
    commentsHeld: true,
    ...(extra.reviewComments === undefined ? {} : { reviewCommentsHeld: true }),
    threadInventory: "inventory",
    ...Object.fromEntries(
      comments.map((c) => [`comment:${c.id}`, commentValue(c)]),
    ),
    ...Object.fromEntries(reviewCommentEntries),
    ...Object.fromEntries(threadEntries),
    ...Object.fromEntries(checkEntries),
    ...Object.fromEntries(reviewEntries),
  };
  return Object.fromEntries(
    Object.entries(facts).map(([name, value]) => [name, held(value, at)]),
  );
}

const EMPTY_CONN = { pageInfo: { hasNextPage: false }, nodes: [] };

/** Normalize one fixture issue node to the hub's `HubWorldAssignedIssues` `dispatchRow` shape. */
function issueRow(node: Record<string, unknown>): Record<string, unknown> {
  const assignees =
    (
      node.assignees as
        | { nodes?: Array<{ id?: string; login: string }> }
        | undefined
    )?.nodes ?? [];
  const row: Record<string, unknown> = {
    ...node,
    assignees: {
      totalCount: assignees.length,
      pageInfo: { hasNextPage: false },
      nodes: assignees,
    },
    issueFieldValues: node.issueFieldValues ?? EMPTY_CONN,
    subIssues: node.subIssues ?? EMPTY_CONN,
    blockedBy: node.blockedBy ?? EMPTY_CONN,
    blocking: node.blocking ?? EMPTY_CONN,
  };
  delete row.projectItems;
  return row;
}

/** One issue's facts as the copy holds them, confirmed at `at`. */
function issueFacts(
  node: Record<string, unknown>,
  at: number,
): Record<string, unknown> {
  const row = issueRow(node);
  const labels = (
    (node.labels as { nodes?: Array<{ name: string }> } | undefined)?.nodes ??
    []
  )
    .map((l) => l.name)
    .sort((a, b) => a.localeCompare(b));
  const assignees = (
    (node.assignees as { nodes?: Array<{ login: string }> } | undefined)
      ?.nodes ?? []
  )
    .map((a) => a.login)
    .sort((a, b) => a.localeCompare(b));
  const open = node.state !== "CLOSED";
  const facts: Record<string, unknown> = {
    number: node.number,
    title: typeof node.title === "string" ? node.title : "",
    state: open ? "open" : "closed",
    body: typeof node.body === "string" ? node.body : null,
    created: typeof node.createdAt === "string" ? node.createdAt : "",
    labels,
    assignees,
    dispatchRow: row,
  };
  return Object.fromEntries(
    Object.entries(facts).map(([name, value]) => [name, held(value, at)]),
  );
}

/** The copy a hub holds of `w`'s forge, every target confirmed at `at`. */
export function heldCopy(w: World, at = currentMs()): Copy {
  const file = (name: string) => join(w.dir, name);
  const json = <T>(name: string, fallback: T): T =>
    existsSync(file(name))
      ? (JSON.parse(readFileSync(file(name), "utf8")) as T)
      : fallback;
  const comments = (pr: number) =>
    json<Comment[]>(
      `comments-${pr}.json`,
      json<Comment[]>("comments.json", []),
    );
  const threads = (pr: number) =>
    existsSync(file(`threads-${pr}`))
      ? Number(readFileSync(file(`threads-${pr}`), "utf8"))
      : 0;
  const open = json<Listed[]>("prs-open.json", []);
  const merged = json<Listed[]>("prs-merged.json", []);
  const issues = json<Array<Record<string, unknown>>>("issues.json", []);
  const openIssues = issues.filter((node) => node.state !== "CLOSED");
  const assignedNumbers: number[] = [];
  const byLogin = new Map<string, number[]>();
  for (const node of openIssues) {
    const number = node.number;
    if (typeof number !== "number") continue;
    const logins = (
      (node.assignees as { nodes?: Array<{ login: string }> } | undefined)
        ?.nodes ?? []
    ).map((a) => a.login.toLowerCase());
    if (logins.length === 0) continue;
    assignedNumbers.push(number);
    for (const login of logins) {
      const list = byLogin.get(login) ?? [];
      list.push(number);
      byLogin.set(login, list);
    }
  }
  assignedNumbers.sort((a, b) => a - b);
  const assignedLogins = Object.fromEntries(
    [...byLogin.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([login, nums]) => [
        login,
        [...new Set(nums)].sort((a, b) => a - b),
      ]),
  );
  const copy: Copy = new Map();
  copy.set("repo", {
    target: "repo",
    kind: "repo",
    open: false,
    departed: false,
    copiedAt: at,
    confirmedAt: at,
    facts: {
      slug: held(SLUG, at),
      defaultBranch: held("main", at),
      openPulls: held(
        open.map((p) => p.number).sort((a, b) => a - b),
        at,
      ),
      openIssues: held(
        openIssues
          .map((n) => n.number)
          .filter((n): n is number => typeof n === "number")
          .sort((a, b) => a - b),
        at,
      ),
      assignedIssues: held(assignedNumbers, at),
      assignedLogins: held(assignedLogins, at),
      issueStores: held({ types: [], fields: [], complete: true }, at),
      recentMerges: held(
        merged
          .filter((p) => parseMs(p.mergedAt ?? "") >= at - CLOSED_WORK_MS)
          .map((p) => p.number)
          .sort((a, b) => a - b),
        at,
      ),
      // The listing covers every merge since the closed-work retention's
      // start, which the hub's trimming would have removed before it.
      mergesSince: held(at - CLOSED_WORK_MS, at),
      recentMergeTimes: held(
        Object.fromEntries(
          merged
            .filter((p) => parseMs(p.mergedAt ?? "") >= at - CLOSED_WORK_MS)
            .map((p) => [String(p.number), parseMs(p.mergedAt ?? "")]),
        ),
        at,
      ),
    },
  });
  for (const node of issues) {
    if (typeof node.number !== "number") continue;
    copy.set(`issue:${node.number}`, {
      target: `issue:${node.number}`,
      kind: "issue",
      open: node.state !== "CLOSED",
      departed: false,
      copiedAt: at,
      confirmedAt: at,
      facts: issueFacts(node, at),
    });
  }
  const resolvedThreads = new Set(
    existsSync(file("resolved-threads"))
      ? readFileSync(file("resolved-threads"), "utf8")
          .split("\n")
          .filter(Boolean)
      : [],
  );
  const closed = json<Listed[]>("prs-closed.json", []);
  const addPull = (pr: Listed, closedUnmerged = false) => {
    const head = pr.headRefOid ?? "a".repeat(40);
    const reviewComments = existsSync(file(`review-comments-${pr.number}.json`))
      ? json<ReviewCommentFixture[]>(`review-comments-${pr.number}.json`, [])
      : undefined;
    const checkRuns = existsSync(file(`ci-${head}.json`))
      ? json<unknown[]>(`ci-${head}.json`, [])
      : undefined;
    const reviews = existsSync(file(`pull-reviews-${pr.number}.json`))
      ? json<unknown[]>(`pull-reviews-${pr.number}.json`, [])
      : undefined;
    copy.set(`pull:${pr.number}`, {
      target: `pull:${pr.number}`,
      kind: "pull",
      open: pr.mergedAt === undefined && !closedUnmerged,
      departed: false,
      copiedAt: at,
      confirmedAt: at,
      facts: pullFacts(
        pr,
        comments(pr.number),
        threads(pr.number),
        at,
        json<string[] | null>(`files-${pr.number}.json`, null),
        {
          ...(reviewComments === undefined ? {} : { reviewComments }),
          resolvedThreads,
          ...(checkRuns === undefined ? {} : { checkRuns }),
          ...(reviews === undefined ? {} : { reviews }),
          closedUnmerged,
        },
      ),
    });
  };
  for (const pr of [...open, ...merged]) addPull(pr, false);
  for (const pr of closed) addPull(pr, true);
  const pickupStates = json<Record<string, "OPEN" | "MERGED" | "CLOSED">>(
    "pickup-pr-states.json",
    {},
  );
  for (const [numText, state] of Object.entries(pickupStates)) {
    const number = Number(numText);
    if (!Number.isSafeInteger(number) || copy.has(`pull:${number}`)) continue;
    copy.set(`pull:${number}`, {
      target: `pull:${number}`,
      kind: "pull",
      open: state === "OPEN",
      departed: false,
      copiedAt: at,
      confirmedAt: at,
      facts: {
        state: held(state === "OPEN" ? "open" : "closed", at),
        merged: held(state === "MERGED", at),
      },
    });
  }
  return copy;
}

type ReadTarget = {
  kind: string;
  repository: string;
  pull?: number;
  issue?: number;
};
type Copies = Array<CopyTarget | null> | null;

/** A `failures` entry of a read's answer: the target's index, its code and why its copy is stale. */
export interface HubReadFailure {
  index: number;
  code: string;
  cause?: string;
}

/** An answer whose copies come with `failures` entries, as a hub's refresh that did not finish gives them. */
export interface FailingCopies {
  targets: Array<CopyTarget | null>;
  failures: HubReadFailure[];
}

/** How a fake hub answers a read. Null for the whole call simulates a refusal. */
export type ReadAnswer = (
  targets: ReadTarget[],
) => Copies | FailingCopies | Promise<Copies | FailingCopies>;

/** A `read` answered from `copy`. */
export const fromCopy =
  (copy: Copy) =>
  (targets: ReadTarget[]): Copies =>
    targets.map((t) =>
      t.kind === "repo"
        ? (copy.get("repo") ?? null)
        : t.kind === "issue"
          ? (copy.get(`issue:${t.issue}`) ?? null)
          : (copy.get(`pull:${t.pull}`) ?? null),
    );

/**
 * A hub that signs its answers: `hello` serves reads for the fixture's
 * repository, `read` answers as `answer` says (a failed call as a hub
 * stopping would), `report` acknowledges. `requests` lists the paths it was
 * called on, `reads` the targets of each `read` and `bounds` its
 * `notOlderThan`.
 */
export function signedHub(
  answer: ReadAnswer,
  repositories = [SLUG],
  report?: (page: unknown) => { status: number; body: unknown },
  capabilities: readonly string[] = ["report-v1", "read-v1"],
  queues: readonly string[] = [],
) {
  const identity = generateKeyPairSync("ed25519");
  const key = identity.publicKey.export({ type: "spki", format: "der" });
  const fingerprint = createHash("sha256").update(key).digest("hex");
  const requests: string[] = [];
  const reads: ReadTarget[][] = [];
  const bounds: number[] = [];
  const copyOnly: boolean[] = [];
  const answerBytes: number[] = [];
  const signed = (request: Request, status: number, body: string) => {
    const nonce = request.headers.get(NONCE_HEADER) ?? "";
    return new Response(body, {
      status,
      headers: {
        [KEY_HEADER]: key.toString("base64url"),
        [SIGNATURE_HEADER]: sign(
          null,
          Buffer.from(signedBody(nonce, status, body)),
          identity.privateKey,
        ).toString("base64url"),
      },
    });
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push(path);
      if (path === "/v1/hello")
        return signed(
          request,
          200,
          JSON.stringify({
            repositories,
            queues: [...queues],
            capabilities: [...capabilities],
            knownIncarnation: false,
            acknowledgement: 0,
          }),
        );
      if (path === "/v1/read") {
        const body = (await request.json()) as {
          targets: ReadTarget[];
          notOlderThan: number;
          copyOnly?: boolean;
        };
        reads.push(body.targets);
        bounds.push(body.notOlderThan);
        copyOnly.push(body.copyOnly === true);
        const answered = await answer(body.targets);
        const targets = Array.isArray(answered) ? answered : answered?.targets;
        const failures =
          answered !== null && !Array.isArray(answered)
            ? { failures: answered.failures }
            : {};
        const wire = packHostRead(targets ?? [], failures);
        answerBytes.push(Buffer.byteLength(wire));
        return answered === null
          ? signed(
              request,
              503,
              JSON.stringify({
                error: { code: "unavailable", reason: "the hub is stopping" },
              }),
            )
          : signed(request, 200, wire);
      }
      // A report is acknowledged up to its last record.
      const page = (await request.json()) as {
        records?: { revision: number }[];
      };
      if (report !== undefined) {
        const reply = report(page);
        return signed(
          request,
          reply.status,
          typeof reply.body === "string"
            ? reply.body
            : JSON.stringify(reply.body),
        );
      }
      return signed(
        request,
        200,
        JSON.stringify({
          acknowledgement: page.records?.at(-1)?.revision ?? 0,
        }),
      );
    },
  });
  return {
    server,
    fingerprint,
    requests,
    reads,
    bounds,
    copyOnly,
    answerBytes,
  };
}
