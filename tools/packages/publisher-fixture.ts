// Scope: what the publisher meets in its tests: a bare repository on this
// disk, a scripted forge, an effect ledger that keeps its record in a file as
// the host's own does, and the files an attempt left behind.
import { strict as assert } from "node:assert";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import type {
  EffectOutcome,
  HandedOver,
  PublishEffect,
  PublisherEffects,
} from "../../packages/dispatcher/src/publisher/effects.ts";
import {
  digestOf,
  type Proposal,
  type PublicationClaim,
} from "../../packages/dispatcher/src/publisher/proposal.ts";
import {
  createPublisher,
  type Publisher,
  type PublisherOptions,
  type PublishRequest,
  type WorkResult,
} from "../../packages/dispatcher/src/publisher/publish.ts";
import { parseSettings } from "../../packages/dispatcher/src/publisher/settings.ts";
import { throttledRefusal } from "../../packages/dispatcher/src/effects/rate-refusal.ts";

export const REPO = "sample/widgets";
export const BRANCH = "jig/issue-7-1";
export const TOKEN = "sample-forge-token";

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Owner",
      GIT_AUTHOR_EMAIL: "owner@example.test",
      GIT_COMMITTER_NAME: "Owner",
      GIT_COMMITTER_EMAIL: "owner@example.test",
    },
  });
  expectSpawnExit(result, 0, `git ${args[0]}`);
  return result.stdout.toString();
}

/** A repository with one commit on `main`, and a clone to work in. */
function repository(root: string) {
  const bare = join(root, "remote", `${REPO}.git`);
  const clone = join(root, "clone");
  mkdirSync(bare, { recursive: true });
  git(bare, "init", "--quiet", "--bare", "--initial-branch=main");
  git(root, "clone", "--quiet", bare, clone);
  git(clone, "checkout", "--quiet", "-B", "main");
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(clone, path)), { recursive: true });
    writeFileSync(join(clone, path), text);
  };
  const commit = (path: string, text: string) => {
    put(path, text);
    git(clone, "add", path);
    git(clone, "commit", "--quiet", "-m", `Change ${path}`);
    return git(clone, "rev-parse", "HEAD").trim();
  };
  const baseSha = commit("README.md", "one\n");
  git(clone, "push", "--quiet", "origin", "main");
  return {
    bare,
    baseSha,
    put,
    commit,
    git: (...args: string[]) => git(clone, ...args),
    show: (...args: string[]) => git(bare, ...args).trim(),
    branches: () =>
      git(bare, "for-each-ref", "--format=%(refname:short)", "refs/heads")
        .trim()
        .split("\n"),
  };
}

interface Pull {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly draft: boolean;
  readonly head: string;
  readonly base: string;
  /** GitHub leaves this commit as it was when the base branch moves on. */
  readonly recordedBase?: string;
  readonly recordedHeadSha?: string;
  readonly merged?: boolean;
  readonly mergeCommitSha?: string;
  readonly mergedAt?: string;
  readonly commits?: number;
  /** The pull request's labels, which a round reads again before it writes. */
  labels?: { name: string }[];
  readonly files?: readonly (
    | string
    | { readonly filename: string; readonly previous_filename?: string }
  )[];
}

interface TrackerIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  state: "open" | "closed";
  state_reason?: string;
  labels?: { name: string }[];
  readonly created_at: string;
  updated_at: string;
  /** Somebody else wrote it, and not the publisher's account. */
  readonly isForeign?: true;
}

/** The node ID that GitHub gives an issue. */
const nodeIdOf = ({ number }: Pick<TrackerIssue, "number">) =>
  `issue-node-${number}`;

/** GitHub's refusal of one request for a rate limit. */
export interface Throttle {
  readonly method: string;
  readonly path: RegExp;
  /** For GraphQL: a text the query holds. */
  readonly query?: string;
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly message?: string;
  /** For GraphQL: the type of the error that the answer names. */
  readonly graphqlType?: string;
}

const throttleAnswer = ({ status, headers, message, graphqlType }: Throttle) =>
  Response.json(
    graphqlType
      ? { data: null, errors: [{ type: graphqlType }] }
      : { message: message ?? "API rate limit exceeded" },
    { status, ...(headers ? { headers } : {}) },
  );

/** The three answers of GitHub that the publisher reads. */
function scriptedForge(headOf: (branch: string) => string) {
  let stamp = 1_800_000_000_000;
  const nextIso = () => {
    stamp += 1_000;
    return Temporal.Instant.fromEpochMilliseconds(stamp).toString();
  };
  const script = {
    name: "Sample/Widgets",
    defaultBranch: "main",
    pulls: [] as Pull[],
    issues: [] as TrackerIssue[],
    issueEvents: [] as { event: string; created_at: string }[],
    issueComments: [] as { issue: number; body: string; updated_at: string }[],
    requests: [] as { method: string; path: string; authorization: string }[],
    /** Answer the next ones this way, before the pull request is made. */
    failing: [] as number[],
    /** Answer the next reads of the pull requests this way. */
    unread: [] as number[],
    /** Answer the next reads of one pull request this way. */
    unreadPull: [] as number[],
    /** Make the next pull request, and lose the answer. */
    loseAnswer: false,
    /** What somebody makes of the text before anyone reads it. */
    edited: (body: string) => body,
    reviewThread: undefined as string | undefined,
    threadReplies: [] as string[],
    threadResolved: false,
    refuseLabelRemoval: false,
    /** Refuse the next request that matches each of these, before it acts. */
    throttled: [] as Throttle[],
  };
  const throttle = (method: string, pathname: string, query = "") => {
    const at = script.throttled.findIndex(
      (one) =>
        one.method === method &&
        one.path.test(pathname) &&
        query.includes(one.query ?? ""),
    );
    return at < 0 ? undefined : script.throttled.splice(at, 1)[0];
  };
  const listed = (pull: Pull) => ({
    number: pull.number,
    body: pull.body,
    title: pull.title,
    state: pull.merged ? "closed" : "open",
    ...(pull.merged
      ? {
          merged: true,
          merge_commit_sha: pull.mergeCommitSha,
          merged_at: pull.mergedAt ?? "2026-12-20T00:00:00Z",
          commits: pull.commits ?? 1,
        }
      : {}),
    head: {
      ref: pull.head,
      sha: pull.merged
        ? pull.mergeCommitSha
        : (pull.recordedHeadSha ?? headOf(pull.head)),
      repo: { full_name: script.name },
    },
    base: { ref: pull.base, sha: pull.recordedBase ?? headOf(pull.base) },
    labels: pull.labels ?? [],
  });
  async function handleGraphql(request: Request) {
    const { query, variables } = (await request.json()) as {
      query: string;
      variables: { id: string; body: string; ids?: readonly string[] };
    };
    const throttled = throttle("POST", "/graphql", query);
    if (throttled) return throttleAnswer(throttled);
    if (query.includes("query JigIssueAuthors"))
      return Response.json({
        data: {
          nodes: variables.ids?.map((id) => {
            const found = script.issues.find((one) => nodeIdOf(one) === id);
            return found ? { id, viewerDidAuthor: !found.isForeign } : null;
          }),
        },
      });
    if (variables.id !== script.reviewThread)
      return Response.json({ data: null, errors: [{ type: "NOT_FOUND" }] });
    if (query.includes("mutation JigReply")) {
      script.threadReplies.push(variables.body);
      return Response.json({
        data: {
          made: { comment: { id: `reply-${script.threadReplies.length}` } },
        },
      });
    }
    if (query.includes("mutation JigResolve")) {
      script.threadResolved = true;
      return Response.json({
        data: {
          made: { thread: { id: variables.id, isResolved: true } },
        },
      });
    }
    return Response.json({
      data: {
        node: {
          __typename: "PullRequestReviewThread",
          isResolved: script.threadResolved,
          comments: {
            totalCount: 1 + script.threadReplies.length,
            nodes: script.threadReplies.map((body, at) => ({
              id: `reply-${at + 1}`,
              body,
              viewerDidAuthor: true,
            })),
          },
          pullRequest: {
            number: 41,
            repository: { nameWithOwner: script.name },
          },
        },
      },
    });
  }

  async function handleLabels(
    request: Request,
    pathname: string,
  ): Promise<Response | undefined> {
    const labels = /\/issues\/(\d+)\/labels(?:\/(.+))?$/.exec(pathname);
    const labelled = script.issues.find(
      ({ number }) => number === Number(labels?.[1]),
    );
    if (!labels || !labelled) return undefined;
    const removed = decodeURIComponent(labels[2] ?? "");
    if (request.method === "DELETE" && script.refuseLabelRemoval)
      return Response.json({}, { status: 503 });
    const added =
      request.method === "POST"
        ? ((await request.json()) as { labels: string[] }).labels
        : [];
    labelled.labels = [
      ...(labelled.labels ?? []).filter(({ name }) => name !== removed),
      ...added
        .filter(
          (name) =>
            !(labelled.labels ?? []).some((label) => label.name === name),
        )
        .map((name) => ({ name })),
    ];
    labelled.updated_at = nextIso();
    return request.method === "DELETE"
      ? new Response(null, { status: 204 })
      : Response.json(labelled.labels);
  }

  async function handleIssues(
    request: Request,
    pathname: string,
  ): Promise<Response | undefined> {
    if (pathname === `/repos/${REPO}/issues`) {
      if (request.method === "GET")
        return Response.json(
          script.issues
            .map(({ isForeign: _, ...one }) => ({
              ...one,
              node_id: nodeIdOf(one),
            }))
            .reverse(),
        );
      const asked = (await request.json()) as { title: string; body: string };
      const at = nextIso();
      const created: TrackerIssue = {
        number: script.issues.length + 100,
        title: asked.title,
        body: asked.body,
        state: "open",
        created_at: at,
        updated_at: at,
      };
      script.issues.push(created);
      return Response.json(created, { status: 201 });
    }
    const comments = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(
      pathname,
    );
    if (comments) {
      const number = Number(comments[1]);
      if (request.method === "GET")
        return Response.json(
          script.issueComments.filter((one) => one.issue === number),
        );
      const asked = (await request.json()) as { body: string };
      const created = {
        issue: number,
        body: asked.body,
        updated_at: nextIso(),
      };
      script.issueComments.push(created);
      return Response.json(created, { status: 201 });
    }
    if (/\/issues\/7\/events$/.test(pathname))
      return Response.json(script.issueEvents);
    const issueMatch = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)$/.exec(pathname);
    if (!issueMatch) return undefined;
    const found = script.issues.find(
      ({ number }) => number === Number(issueMatch[1]),
    );
    if (!found) return Response.json({}, { status: 404 });
    if (request.method === "PATCH") {
      const asked = (await request.json()) as { state?: "open" | "closed" };
      if (asked.state) found.state = asked.state;
      found.updated_at = nextIso();
    }
    // GitHub always shows an issue's labels, an empty list where it has none.
    return Response.json({ labels: [], ...found });
  }

  function handlePullFiles(
    request: Request,
    pathname: string,
    searchParams: URLSearchParams,
  ): Response | undefined {
    const pullFiles = /^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/files$/.exec(
      pathname,
    );
    if (!pullFiles || request.method !== "GET") return undefined;
    const found = script.pulls.find(
      ({ number }) => number === Number(pullFiles[1]),
    );
    if (!found) return Response.json({}, { status: 404 });
    const page = Number(searchParams.get("page") ?? "1");
    const items =
      page === 1
        ? (found.files ?? []).map((entry) =>
            typeof entry === "string" ? { filename: entry } : entry,
          )
        : [];
    return Response.json(items);
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      script.requests.push({
        method: request.method,
        path: pathname,
        authorization: request.headers.get("authorization") ?? "",
      });
      const throttled =
        pathname === "/graphql"
          ? undefined
          : throttle(request.method, pathname);
      return throttled ? throttleAnswer(throttled) : answer(request);
    },
  });
  async function answer(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/graphql") return handleGraphql(request);
    if (pathname === `/repos/${REPO}`)
      return Response.json({
        full_name: script.name,
        default_branch: script.defaultBranch,
      });
    const handled =
      (await handleLabels(request, pathname)) ??
      (await handleIssues(request, pathname)) ??
      handlePullFiles(request, pathname, searchParams);
    if (handled) return handled;
    const individual = script.pulls.find(
      ({ number }) => pathname === `/repos/${REPO}/pulls/${number}`,
    );
    if (individual && request.method === "GET") {
      const status = script.unreadPull.shift();
      return status
        ? Response.json({}, { status })
        : Response.json(listed(individual));
    }
    if (pathname !== `/repos/${REPO}/pulls`)
      return Response.json({}, { status: 404 });
    const refused = request.method === "GET" && script.unread.shift();
    if (refused) return Response.json({}, { status: refused });
    if (request.method === "GET")
      return Response.json(
        script.pulls
          .filter(
            ({ head, base }) =>
              searchParams.get("head") === `sample:${head}` &&
              searchParams.get("base") === base,
          )
          .map(listed),
      );
    const status = script.failing.shift();
    if (status) return Response.json({}, { status });
    const asked = (await request.json()) as Omit<Pull, "number">;
    const pull = { ...asked, number: script.pulls.length + 41 };
    script.pulls.push(pull);
    if (script.loseAnswer) {
      script.loseAnswer = false;
      pull.body = script.edited(pull.body);
      return Response.json({}, { status: 502 });
    }
    return Response.json(listed(pull), { status: 201 });
  }
  return Object.assign(script, {
    origin: `http://127.0.0.1:${server.port}`,
    [Symbol.asyncDispose]: () => server.stop(true),
  });
}

/** This program ended here, as `kill -9` would end it. */
export class Killed extends Error {}

type Kind = PublishEffect["effectKind"];
type Step = { step: "handed-over" | "applied" | "refused"; proof?: object };

const slotOf = ({ effectKind, target }: PublishEffect): string =>
  [
    effectKind,
    ...("action" in target ? [target.action] : []),
    ...("threadId" in target && target.threadId ? [target.threadId] : []),
    ...("titleDigest" in target && target.action === "create-followup"
      ? [target.titleDigest]
      : []),
  ].join(":");

const matchesSlot = (slot: string, target: string | undefined) =>
  target !== undefined && (slot === target || slot.startsWith(`${target}:`));

/** The host's ledger as far as the publisher can tell: it records that it
 * hands an effect over, hands it over once, and looks for a lost end. */
function ledger(file: string, observer: () => Publisher) {
  const read = (): Record<string, Step> =>
    existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const script = {
    /** The hub's next refusals, before anything is reserved. */
    refusals: [] as string[],
    /** What the hub has yet to hear of: the next tries it was asked for and
     * never answered. */
    unheard: [] as string[],
    /** The hub's answer to a reservation: the code of a refusal, if any. */
    admit: undefined as
      | ((effect: PublishEffect) => Promise<string | undefined>)
      | undefined,
    effects: [] as PublishEffect[],
    handOvers: [] as Kind[],
    slots: [] as string[],
    beforeHandOver: undefined as (() => void) | undefined,
    killBefore: undefined as string | undefined,
    killAfter: undefined as string | undefined,
  };
  const write = (slot: string, step: Step) => {
    writeFileSync(file, JSON.stringify({ ...read(), [slot]: step }));
  };
  /** A write that a rate limit refused: the ledger counts it as no try, and
   * admits the next one. */
  const throttledEnd = (
    error: unknown,
    { effectKind }: PublishEffect,
    slot: string,
  ): EffectOutcome | undefined => {
    const nowMs = Temporal.Now.instant().epochMilliseconds;
    const proof = throttledRefusal(error, effectKind, nowMs);
    if (!proof) return undefined;
    const { [slot]: _refused, ...others } = read();
    writeFileSync(file, JSON.stringify(others));
    return { state: "refused", proof, reported: true };
  };
  const perform: PublisherEffects["perform"] = async (
    lease,
    effect,
    handOver,
    beforeHandOver,
    beforeReserve,
  ): Promise<EffectOutcome> => {
    const { effectKind: kind } = effect;
    const slot = slotOf(effect);
    const { workId, attempt } = lease;
    const code = script.refusals.shift();
    if (code) return { state: "not-started", code, reported: true };
    const step = script.unheard.shift();
    if (step) return { state: "not-started", code: step, reported: false };
    const settle = async (): Promise<EffectOutcome> => {
      const seen = await observer().observe({
        request: { ...effect, workId, attempt },
      });
      if (!seen)
        return {
          state: "uncertain",
          code: "crash-after-handoff",
          reported: true,
        };
      write(slot, { step: "applied", proof: seen.applied });
      return { state: "applied", proof: seen.applied, reported: true };
    };
    const known = read()[slot];
    if (known?.step === "handed-over") return settle();
    if (known?.proof)
      return { state: known.step, proof: known.proof, reported: true } as {
        state: "applied" | "refused";
        proof: object;
        reported: boolean;
      };
    await beforeReserve?.();
    const refusal = await script.admit?.(effect);
    if (refusal) return { state: "not-started", code: refusal, reported: true };
    script.beforeHandOver?.();
    await beforeHandOver?.();
    script.effects.push(effect);
    write(slot, { step: "handed-over" });
    if (matchesSlot(slot, script.killBefore)) throw new Killed();
    script.handOvers.push(kind);
    script.slots.push(slot);
    let ended: HandedOver;
    try {
      ended = await handOver();
    } catch (error) {
      return throttledEnd(error, effect, slot) ?? settle();
    }
    if (matchesSlot(slot, script.killAfter)) throw new Killed();
    const state = "applied" in ended ? "applied" : "refused";
    const proof = "applied" in ended ? ended.applied : ended.refused;
    write(slot, { step: state, proof });
    return { state, proof, reported: true };
  };
  return Object.assign(script, {
    perform,
    /** The owner found that an effect did not happen. */
    decideAbsent(target: string) {
      const others = Object.fromEntries(
        Object.entries(read()).filter(([key]) => !matchesSlot(key, target)),
      );
      writeFileSync(file, JSON.stringify(others));
    },
    proofOf: (target: string) =>
      Object.entries(read()).find(([key]) => matchesSlot(key, target))?.[1]
        ?.proof,
  });
}

interface Draft {
  readonly title?: string;
  readonly body?: string;
}

export interface Changes {
  readonly settings?: object;
  readonly forge?: PublisherOptions["settings"]["forge"];
  readonly report?: PublisherOptions["report"];
  readonly dashboardDecision?: PublisherOptions["dashboardDecision"];
  readonly askOpsCheck?: PublisherOptions["askOpsCheck"];
}

/** One host with one attempt that has ended its work. */
export function publisherScratch() {
  const root = mkdtempSync(join(tmpdir(), "jig-publisher-"));
  const remote = repository(root);
  const forge = scriptedForge((branch) => remote.show("rev-parse", branch));
  const state = join(root, "state");
  const files = join(root, "files");
  mkdirSync(files);
  const tokenFile = join(root, "token");
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  let nowMs = 1_800_000_000_000;
  let publisher: Publisher | undefined;
  const effects = ledger(join(root, "ledger.json"), () => {
    assert(publisher);
    return publisher;
  });
  const reports: WorkResult[] = [];
  const stop = new AbortController();
  const claim: PublicationClaim = {
    workId: "issue:github.com:12345:7",
    attempt: 1,
    leaseId: "9".repeat(32),
    evidenceRevision: 1,
    authorityGeneration: 1,
    repo: REPO,
    baseSha: remote.baseSha,
  };

  /** The harness's report of these files, each measured. */
  function propose(patch: string, draft: Draft = {}): Proposal {
    const text = JSON.stringify({
      title: "Say two",
      body: "It says two now.",
      draft: true,
      ...draft,
    });
    const measured = (
      kind: "patch" | "pr-draft",
      name: string,
      text: string,
    ) => {
      writeFileSync(join(files, name), text);
      return {
        artifactId: name,
        kind,
        relativePath: name,
        digest: digestOf(text),
        sizeBytes: Buffer.byteLength(text),
      };
    };
    return {
      workId: claim.workId,
      attempt: claim.attempt,
      evidenceRevision: claim.evidenceRevision,
      proposedBranch: "main",
      patchDigest: digestOf(patch),
      artifacts: [
        measured("patch", "change.patch", patch),
        measured("pr-draft", "pull-request.json", text),
      ],
      usage: {
        inputTokens: 10,
        outputTokens: 20,
        tokenBreakdown: [
          {
            provider: "anthropic",
            model: "sample-model",
            inputTokens: 10,
            outputTokens: 20,
            startedAtMs: 1,
            endedAtMs: 2,
          },
        ],
      },
      summary: "Changed one line",
    };
  }

  /** The forge's two halves stand in for one server here: HTTP and a disk. */
  const settings = (changed: object = {}) => ({
    ...parseSettings(
      JSON.stringify({
        repositories: [REPO],
        tokenFile,
        committer: { name: "Jig", email: "jig@example.test" },
        ...changed,
      }),
    ),
    forge: { api: forge.origin, git: `file://${join(root, "remote")}` },
  });

  /** What runs whenever the publisher waits. */
  let waits: (count: number, nowMs: number) => void = () => undefined;
  let count = 0;
  let obstacle: PublishRequest["obstacle"] = () => undefined;

  return {
    root,
    remote,
    forge,
    state,
    files,
    tokenFile,
    effects,
    reports,
    stop,
    claim,
    settings,
    propose,
    /** A pull request whose README conflicts with the one on `main`, after what
     * else each side did. */
    conflict({
      ours = () => undefined,
      theirs = () => void remote.commit("NOTES.md", "new\n"),
    }: {
      ours?: () => void;
      theirs?: () => void;
    } = {}) {
      const { git, put, commit, baseSha } = remote;
      git("checkout", "--quiet", "-b", BRANCH);
      ours();
      const head = commit("README.md", "two\n");
      git("checkout", "--quiet", "main");
      theirs();
      const base = commit("README.md", "three\n");
      git("push", "--quiet", "origin", "main", BRANCH);
      forge.pulls.push({
        number: 41,
        title: "Say two",
        body: "",
        draft: true,
        head: BRANCH,
        base: "main",
      });
      return {
        head,
        base,
        /** The round's result with these files, as a patch of the branch. */
        resolved(files: Readonly<Record<string, string>>) {
          git("checkout", "--quiet", "--detach", head);
          for (const [path, text] of Object.entries(files)) put(path, text);
          git("add", "--all");
          const patch = git("diff", "--cached", "--binary", head);
          git("reset", "--quiet", "--hard", baseSha);
          git("checkout", "--quiet", "main");
          return patch;
        },
        claim: {
          baseSha: head,
          round: { prNumber: 41, branch: BRANCH, merges: base },
        },
      };
    },
    /** The attempt changed `README.md` from one line to another. */
    patch: () => {
      writeFileSync(join(root, "clone", "README.md"), "two\n");
      const patch = remote.git("diff");
      remote.git("checkout", "--quiet", "--", "README.md");
      return patch;
    },
    /** The remote makes the next branch twice, as when git sends a push again
     * because the connection ended before the answer. */
    receivesTwice: () =>
      writeFileSync(
        join(remote.bare, "hooks", "update"),
        '#!/bin/sh\ngit update-ref "$1" "$3"\n',
        { mode: 0o755 },
      ),
    /** What keeps the attempt from acting, asked before each effect. */
    blockedBy(reason: PublishRequest["obstacle"]) {
      obstacle = reason;
    },
    onWait(run: (count: number, nowMs: number) => void) {
      waits = run;
      count = 0;
    },
    /** The publisher of a program that just started. */
    start({
      settings: changed,
      forge,
      report,
      dashboardDecision,
      askOpsCheck,
    }: Changes = {}) {
      publisher = createPublisher({
        instanceId: "hub",
        directory: join(state, "publisher"),
        settings: { ...settings(changed), ...(forge ? { forge } : {}) },
        effects,
        ...(dashboardDecision ? { dashboardDecision } : {}),
        ...(askOpsCheck ? { askOpsCheck } : {}),
        report:
          report ??
          ((result) => {
            reports.push(result);
            return Promise.resolve();
          }),
        now: () => nowMs,
        sleep: (ms) => {
          nowMs += ms;
          count += 1;
          assert(count < 200, "The publisher waits for ever");
          waits(count, nowMs);
          return Promise.resolve();
        },
      });
      return publisher;
    },
    request(proposal: Proposal, changed: Partial<PublicationClaim> = {}) {
      const current = { ...claim, ...changed };
      const { workId, attempt, leaseId, evidenceRevision } = current;
      return {
        claim: current,
        proposal,
        files,
        lease: () => ({
          workId,
          attempt,
          leaseId,
          grantRevision: 1,
          evidenceRevision,
        }),
        obstacle: () => obstacle(),
        recheck: () => undefined,
        signal: stop.signal,
      };
    },
    /** Run the installed program's own source with these arguments. */
    cli(...args: string[]) {
      const result = Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dir, "../../packages/dispatcher/src/main.ts"),
          ...args,
          "--state",
          state,
        ],
        { cwd: root, stdout: "pipe", stderr: "pipe" },
      );
      return {
        exitCode: result.exitCode,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      };
    },
    /** The attempt's directory is cleaned up, and time passes. */
    cleanUp() {
      rmSync(files, { recursive: true });
      nowMs += 60_000;
    },
    openToken: () => chmodSync(tokenFile, 0o644),
    closeToken: () => chmodSync(tokenFile, 0o600),
    async [Symbol.asyncDispose]() {
      await forge[Symbol.asyncDispose]();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export type PublisherScratch = ReturnType<typeof publisherScratch>;

/** A round of the attempt's pull request that only replies to a thread. */
export function replyingRound(host: ReturnType<typeof publisherScratch>) {
  host.remote.git("push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`);
  const replies = [{ threadId: "thread-1", threadRevision: 1, body: "Done." }];
  const text = JSON.stringify({ replies });
  writeFileSync(join(host.files, "replies.json"), text);
  const answer = {
    ...host.propose(""),
    patchDigest: undefined,
    artifacts: [
      {
        artifactId: "replies",
        kind: "review-reply",
        relativePath: "replies.json",
        digest: digestOf(text),
        sizeBytes: Buffer.byteLength(text),
      },
    ],
    threadOutcomes: [
      { threadId: "thread-1", threadRevision: 1, disposition: "replied" },
    ],
  } as Proposal;
  return host.request(answer, { round: { prNumber: 41, branch: BRANCH } });
}
