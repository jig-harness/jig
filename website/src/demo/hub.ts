// A stand-in for the hub, for the dashboard demo on the website. It keeps the
// invented team in memory, answers every call the dashboard makes, takes the
// acts of a person and lets time pass. Nothing leaves the visitor's browser.
// One hub serves both frames, so an act in one shows in the other.
import type {
  ErrorEnvelope,
  PageInfo,
  ViewerBatchReply,
  ViewerHelloReply,
  ViewerInboxItem,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import { publicationPreviewBytes } from "@jig/protocol/publication-preview";
import type { ViewerCalls } from "../../../packages/app/src/protocol.ts";
import {
  acts,
  type Change,
  find,
  type Payload,
  pullOf,
  Refusal,
} from "./acts.ts";
import {
  cachingOf,
  deliveriesOf,
  hostsOf,
  prioritiesOf,
  rolloutOf,
  type Stamp,
  summaryOf,
  totalsOf,
  useOf,
} from "./health.ts";
import {
  approvalOccurrence,
  groupOf,
  inboxOf,
  mergeControl,
  rowOf,
} from "./rows.ts";
import { ambient, consequence } from "./story.ts";
import {
  hex,
  type Issue,
  type Item,
  newTeam,
  pickupLabel,
  repos,
  type Team,
  viewer,
  workIdOf,
} from "./team.ts";
import { keep, sorted } from "./work-filter.ts";
import { changes } from "./changes.ts";

/** Every call but the bare health check carries a message. */
type Kind = Exclude<keyof ViewerCalls, "health.check">;
type Reply<K extends Kind> = Exclude<ViewerCalls[K]["reply"], ErrorEnvelope>;
type Body<K extends Kind> = Reply<K>["payload"];
type Reads = Exclude<Kind, Change>;

const DAY_MS = 86_400_000;
const HOLD_MS = 10_000;
/** How soon a machine answers what a person asked for. */
const ANSWER_MS = 2_600;
const QUIET_MS = [12_000, 18_000] as const;

/** The name of a reply, where it is not that of the request. */
const replyKinds: { readonly [K in Kind]?: Reply<K>["kind"] } = {
  "merge.show": "merge.status",
  "merge.wish": "request.recorded",
  "merge.withdraw": "request.recorded",
  "receipt.get": "receipt.detail",
  "request.show": "request.status",
  "thread.get": "thread.detail",
  "viewer.changes": "viewer.batch",
  "work.answer": "request.recorded",
  "work.dispatch": "request.recorded",
  "work.hold": "request.recorded",
  "work.publication.decide": "request.recorded",
  "work.publication.show": "work.publication.status",
  "work.release": "request.recorded",
  "work.retry": "request.recorded",
  "work.stop": "request.recorded",
};

interface Call {
  readonly kind: Kind;
  readonly id: string;
  /** Checked by the dashboard's own client before it is sent. */
  readonly payload: never;
}
const isCall = (value: unknown): value is Call =>
  typeof value === "object" &&
  value !== null &&
  "payload" in value &&
  "id" in value &&
  typeof value.id === "string" &&
  "kind" in value &&
  typeof value.kind === "string";

const page = (total: number, seq: number, limit = 50): PageInfo => ({
  hasMore: false,
  nextCursor: null,
  limit,
  watermarkRevision: seq,
  totalEstimate: total,
});

const missing = (): never => {
  throw new Refusal("not-found", "The demo has no such record.");
};

const measured = (count: number) => ({ kind: "measured" as const, count });

/** What one frame says about its visitor. */
export interface Visitor {
  /** They type, or have a menu or dialog open: nothing may change. */
  readonly busy: () => boolean;
  /** They pressed or scrolled a moment ago: nothing new comes by itself. */
  readonly active: () => boolean;
  /** The work they have open. */
  readonly reading: () => string | undefined;
}

export interface HubOptions {
  readonly now?: () => number;
  readonly random?: () => number;
}

interface Batch {
  readonly seq: number;
  readonly rows: readonly string[];
  readonly inbox: readonly string[];
}

export class DemoHub {
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #visitors = new Set<Visitor>();
  readonly #waiting = new Set<() => void>();
  readonly #answers = new Map<string, Body<Change>>();
  #team: Team;
  #epoch = 1;
  #seq = 1;
  #batches: Batch[] = [];
  #rows = new Map<string, ViewerRowUpdate>();
  #inbox = new Map<string, ViewerInboxItem>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #running = false;
  #ambientAt = 0;

  constructor({ now = Date.now, random = Math.random }: HubOptions = {}) {
    this.#now = now;
    this.#random = random;
    this.#team = newTeam(now());
    this.#refresh();
  }

  /** Follow what a visitor does in a frame, until the frame goes. */
  watch(visitor: Visitor): () => void {
    this.#visitors.add(visitor);
    return () => this.#visitors.delete(visitor);
  }

  /** Let time pass, or hold it. What a person asks for still gets its answer. */
  run(running: boolean): void {
    this.#running = running;
    this.#plan();
    this.#schedule();
  }

  /** Begin again. A frame that still follows the old team is told to reload. */
  reset(): void {
    this.#team = newTeam(this.#now());
    this.#epoch += 1;
    this.#batches = [];
    this.#rows.clear();
    this.#inbox.clear();
    this.#answers.clear();
    this.#seq += 1;
    this.#refresh();
    this.#wake();
    this.#plan();
    this.#schedule();
  }

  /** The newest question of an agent that nobody has answered. */
  get question(): ViewerInboxItem | undefined {
    return [...this.#inbox.values()].find(
      ({ category }) => category === "needs-decision",
    );
  }

  get ready(): ViewerInboxItem | undefined {
    return [...this.#inbox.values()].find(
      ({ category }) => category === "merge-ready",
    );
  }

  /** A pull request that a person's hold keeps from merging. */
  get held(): ViewerRowUpdate | undefined {
    return [...this.#rows.values()].find(
      ({ prNumber, blockerKinds }) =>
        prNumber !== undefined && blockerKinds?.includes("hold"),
    );
  }

  /** One thing happens now, if anything can. Tests drive the story with it. */
  step(byItself = true): boolean {
    const now = this.#now();
    const read = new Set(
      [...this.#visitors].flatMap(({ reading }) => reading() ?? []),
    );
    const step =
      consequence(this.#team, now) ??
      (byItself
        ? ambient(this.#team, now, (item) => read.has(workIdOf(item)))
        : undefined);
    step?.();
    this.#refresh();
    return step !== undefined;
  }

  #plan(): void {
    const [least, most] = QUIET_MS;
    this.#ambientAt = this.#now() + least + this.#random() * (most - least);
  }

  #schedule(): void {
    clearTimeout(this.#timer);
    const owed = consequence(this.#team, this.#now()) !== undefined;
    if (!owed && !this.#running) return;
    const wait = owed
      ? ANSWER_MS
      : Math.max(500, this.#ambientAt - this.#now());
    this.#timer = setTimeout(() => this.#tick(owed), wait);
  }

  #tick(owed: boolean): void {
    const visitors = [...this.#visitors];
    const mayAct = !visitors.some(({ busy }) => busy());
    if (owed && mayAct) this.step(false);
    else if (!owed && mayAct && !visitors.some(({ active }) => active())) {
      this.step();
      this.#plan();
    }
    this.#schedule();
  }

  /** Compare what the hub shows with what it showed, and tell who waits. */
  #refresh(): void {
    const now = this.#now();
    const rows = new Map(
      this.#team.items.map((item) => [
        workIdOf(item),
        rowOf(item, this.#team, now),
      ]),
    );
    const inbox = new Map(
      inboxOf(this.#team, now).map((item) => [item.inboxId, item]),
    );
    const changed = <T>(
      before: ReadonlyMap<string, T>,
      after: ReadonlyMap<string, T>,
    ) =>
      [...new Set([...before.keys(), ...after.keys()])].filter(
        (id) =>
          JSON.stringify(before.get(id)) !== JSON.stringify(after.get(id)),
      );
    const batch = {
      seq: this.#seq + 1,
      rows: changed(this.#rows, rows),
      inbox: changed(this.#inbox, inbox),
    };
    if (!batch.rows.length && !batch.inbox.length) return;
    this.#rows = rows;
    this.#inbox = inbox;
    this.#seq = batch.seq;
    this.#batches = [...this.#batches.slice(-199), batch];
    this.#wake();
  }

  #wake(): void {
    const waiting = [...this.#waiting];
    this.#waiting.clear();
    for (const wake of waiting) wake();
  }

  get #stamp(): Stamp {
    const now = this.#now();
    return {
      grantRevision: 1,
      // The same all day, so that no reply looks like changed access.
      grantExpiresAtMs: this.#team.startedAtMs + 7 * DAY_MS,
      scopeDigest: `sha256:${"1".repeat(64)}`,
      serverTimeMs: now,
    };
  }

  get #short() {
    const { scopeDigest: _digest, ...stamp } = this.#stamp;
    return stamp;
  }

  get #cursor(): string {
    return `demo-${this.#epoch}-${this.#seq}`;
  }

  async #changes(
    { cursor, waitMs = 0 }: Payload<"viewer.changes">,
    signal: AbortSignal | undefined,
  ): Promise<ViewerBatchReply["payload"]> {
    const [, epoch, seq] = cursor.split("-").map(Number);
    const oldest = this.#batches[0]?.seq ?? this.#seq;
    if (
      epoch !== this.#epoch ||
      seq === undefined ||
      (seq < oldest - 1 && seq !== this.#seq)
    )
      throw new Refusal("cursor-expired", "Read a new snapshot.");
    if (seq === this.#seq && waitMs > 0)
      await this.#nextChange(Math.min(waitMs, HOLD_MS), signal);
    if (epoch !== this.#epoch)
      throw new Refusal("cursor-expired", "Read a new snapshot.");
    const since = this.#batches.filter((batch) => batch.seq > seq);
    const split = <T>(ids: Set<string>, now: ReadonlyMap<string, T>) => ({
      updates: [...ids].flatMap((id) => now.get(id) ?? []),
      removals: [...ids].filter((id) => !now.has(id)),
    });
    const work = split(new Set(since.flatMap(({ rows }) => rows)), this.#rows);
    const cards = split(
      new Set(since.flatMap(({ inbox }) => inbox)),
      this.#inbox,
    );
    return {
      ...this.#stamp,
      streamSeq: this.#seq,
      cursor: this.#cursor,
      ...work,
      ...(since.length
        ? {
            inboxUpdates: cards.updates,
            inboxRemovals: cards.removals,
            healthDelta: summaryOf(this.#team, this.#now()),
          }
        : {}),
    };
  }

  #nextChange(waitMs: number, signal: AbortSignal | undefined) {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.#waiting.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      this.#waiting.add(done);
      signal?.addEventListener("abort", done);
    });
  }

  #list({ filter = {}, sort, limit = 50 }: Payload<"work.list">) {
    const entries = this.#team.items.flatMap((item) => {
      const row = this.#rows.get(workIdOf(item));
      return row && groupOf(item, this.#team) ? [{ item, row }] : [];
    });
    const { group: _group, ...others } = filter;
    const matching = keep(entries, others, this.#team);
    const count = (group: "active" | "pulls" | "queue") =>
      matching.filter(({ item }) => groupOf(item, this.#team) === group).length;
    const items = sorted(keep(entries, filter, this.#team), sort);
    return {
      ...this.#stamp,
      items: items.slice(0, limit),
      page: page(items.length, this.#seq, limit),
      ...(filter.endedOn
        ? { endedAttempts: { attempts: 0, items: 0, partial: true as const } }
        : {}),
      groupCounts: {
        active: count("active"),
        pulls: count("pulls"),
        queue: count("queue"),
        outsideProgress: 0,
      },
    };
  }

  #filesOf(item: Item) {
    return item.kind === "pull" ? item.files : (changes[item.number] ?? []);
  }

  async #preview(issue: Issue) {
    const files = this.#filesOf(issue);
    const proposed = {
      commit: hex(issue.number * 3 + (issue.attempt?.number ?? 0), 40),
      title: issue.title,
      body: `Closes #${issue.number}.`,
      files: files.map(({ path }) => path),
      protectedFiles: [],
      diff: files
        .map(({ path, hunk }) => `--- a/${path}\n+++ b/${path}\n${hunk}\n`)
        .join(""),
    };
    const digest = await crypto.subtle.digest(
      "SHA-256",
      publicationPreviewBytes(proposed),
    );
    const text = [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    return { ...proposed, digest: `sha256:${text}` };
  }

  /** Every read the app can ask for has its answer here, or this does not
   * compile. */
  readonly #reads: {
    readonly [K in Reads]: (
      payload: Payload<K>,
      signal: AbortSignal | undefined,
    ) => Body<K> | Promise<Body<K>>;
  } = {
    "viewer.hello": (): ViewerHelloReply["payload"] => ({
      ...this.#stamp,
      instanceId: "bramblequay-sample",
      principalId: `github:${viewer}`,
      principalKind: "human",
      fleetScope: "all",
      capabilities: [
        "work.read",
        "work.operate",
        "work.merge",
        "health.read",
        "fleet.read",
      ],
      csrfToken: "sample-viewer".repeat(3),
      repositories: repos.map(({ slug }) => slug),
      workIdentities: [{ source: "github.com", id: viewer }],
      githubPickupLabel: pickupLabel,
    }),
    // The dashboard never asks: this stand-in was built by no release.
    "hub.version": () => ({
      version: null,
      commit: null,
      uncommittedChanges: false,
    }),
    "viewer.snapshot": ({ views, repoFilter, limit }) => {
      const inRepo = ({ repoId }: { readonly repoId: string }) =>
        repoFilter === undefined || repoId === repoFilter;
      const work = views.includes("work") || views.includes("merge");
      const rows = work ? [...this.#rows.values()].filter(inRepo) : [];
      return {
        ...this.#stamp,
        streamSeq: this.#seq,
        cursor: this.#cursor,
        rows,
        inbox: views.includes("inbox")
          ? [...this.#inbox.values()].filter(inRepo)
          : [],
        health: summaryOf(this.#team, this.#now()),
        page: page(rows.length, this.#seq, limit),
      };
    },
    "viewer.changes": (payload, signal) => this.#changes(payload, signal),
    "viewer.token.list": () => ({
      serverTimeMs: this.#now(),
      items: [],
      page: page(0, this.#seq),
    }),
    "viewer.token.refresh": missing,
    // Nobody in the sample has had an agent open a topic.
    "topic.own": () => ({ topics: [], more: false }),
    "topic.list": () => ({
      serverTimeMs: this.#now(),
      topics: [],
      archivedInAll: 0,
    }),
    "topic.page": missing,
    "topic.question": missing,
    "decision.list": () => ({
      serverTimeMs: this.#now(),
      waiting: [],
      waitingInAll: 0,
      settled: [],
    }),
    "task.list": () => ({
      serverTimeMs: this.#now(),
      waiting: [],
      waitingInAll: 0,
      settled: [],
    }),
    "work.list": (payload) => this.#list(payload),
    "work.show": ({ workId }) => {
      const item = find(this.#team, workId);
      const row = this.#rows.get(workId) ?? missing();
      return {
        ...this.#stamp,
        row,
        activeAttempt:
          item.attempt && item.attempt.endedAtMs === undefined
            ? item.attempt.number
            : null,
      };
    },
    "work.diff": ({ workId }) => ({
      ...this.#stamp,
      files: this.#filesOf(pullOf(this.#team, workId)).map((file) => ({
        ...file,
        binary: false,
      })),
      truncated: false,
    }),
    "work.rounds": ({ workId }) => {
      const item = find(this.#team, workId);
      const rounds = item.kind === "pull" ? item.rounds : [];
      return {
        ...this.#stamp,
        workId,
        prNumber: item.kind === "pull" ? item.number : null,
        covers: [item.repo.slug],
        totalRounds: rounds.length,
        truncated: false,
        keptFromMs: null,
        rounds: rounds.map((round, index) => ({
          round: round.number,
          headSha: round.headSha,
          startedAtMs: round.startedAtMs,
          endedAtMs: round.endedAtMs ?? null,
          newComments: measured(round.comments),
          openThreads: measured(
            item.kind === "pull" && index === rounds.length - 1
              ? item.openThreads
              : round.comments,
          ),
          failures: measured(round.failures),
          conflicts: measured(0),
        })),
      };
    },
    "work.publication.show": async ({ workId }) => {
      const item = find(this.#team, workId);
      const attempt = item.kind === "issue" ? item.attempt : undefined;
      const approval = attempt?.approval;
      if (item.kind !== "issue" || !attempt || !approval)
        return { ...this.#short, canApprove: false, canWithdraw: false };
      const { approvedBy, approvedAtMs = 0 } = approval;
      const open = attempt.endedAtMs === undefined && !item.holds.length;
      return {
        ...this.#short,
        preview: await this.#preview(item),
        attempt: attempt.number,
        occurrenceId: approvalOccurrence(attempt),
        canApprove: open && !approvedBy,
        canWithdraw: false,
        ...(approvedBy
          ? {
              decision: {
                actor: approvedBy,
                recordedAtMs: approvedAtMs,
                expiresAtMs: approvedAtMs + DAY_MS,
                state: "approved" as const,
              },
            }
          : {}),
      };
    },
    "merge.show": ({ workIds }) => ({
      ...this.#short,
      items: this.#team.items.flatMap((item) =>
        item.kind === "pull" && workIds.includes(workIdOf(item))
          ? [mergeControl(item)]
          : [],
      ),
    }),
    "request.show": ({ requestId }) => {
      const asked = this.#team.requests.get(requestId) ?? missing();
      const { target, verb, recordedAtMs } = asked;
      const owed =
        target.attempt !== undefined &&
        target.attempt.endedAtMs === undefined &&
        target.holds.some(({ holdId }) => holdId === requestId);
      return {
        ...this.#short,
        requestId,
        requestRevision: 1,
        verb,
        targetId: workIdOf(target),
        state: owed ? "recorded" : "applied",
        recordedAtMs,
        updatedAtMs: Math.max(recordedAtMs, target.changedAtMs),
      };
    },
    "receipt.get": missing,
    "thread.get": missing,
    "host.capacity": () => {
      const items = hostsOf(this.#team, this.#now());
      return { ...this.#stamp, items, page: page(items.length, this.#seq) };
    },
    "health.totals": ({ days }) => totalsOf(days, this.#team, this.#stamp),
    "health.deliveries": ({ days }) => deliveriesOf(days, this.#stamp),
    "health.stall": () => ({ ...this.#stamp, worst: null }),
    "health.use": () => useOf(this.#team, this.#stamp),
    "health.caching": () => cachingOf(this.#stamp),
    "rollout.status": () => rolloutOf(this.#stamp),
    "priorities.status": () => prioritiesOf(this.#team, this.#stamp),
    "inbox.list": () => ({
      serverTimeMs: this.#now(),
      messages: [],
      more: 0,
    }),
    "push.config": () => ({
      enabled: false,
      vapidPublicKey: null,
      maxDevices: 1,
      activeCount: 0,
      subscription: null,
    }),
  };

  #act<K extends Change>(kind: K, payload: Payload<K>): Body<Change> {
    const key =
      typeof payload === "object" && payload && "idempotencyKey" in payload
        ? `${kind} ${String(payload.idempotencyKey)}`
        : undefined;
    const known = key === undefined ? undefined : this.#answers.get(key);
    if (known) return known;
    const now = this.#now();
    const requestId = acts[kind](this.#team, payload, now);
    const recorded = {
      ...this.#short,
      requestId,
      requestRevision: 1,
      state: "recorded" as const,
      recordedAtMs: now,
    };
    if (key !== undefined) this.#answers.set(key, recorded);
    this.#refresh();
    this.#schedule();
    return recorded;
  }

  /** Answer one message of the dashboard as the hub does: its status and its
   * JSON. */
  async handle(
    text: string,
    signal?: AbortSignal,
  ): Promise<{ readonly status: number; readonly body: string }> {
    const call: unknown = JSON.parse(text);
    if (!isCall(call)) return { status: 400, body: "" };
    const { kind, id, payload } = call;
    const envelope = { v: 1, id: `h-${id}`.slice(0, 64), replyTo: id };
    const reply = (status: number, message: object) => ({
      status,
      body: JSON.stringify({ ...envelope, ...message }),
    });
    try {
      // The proofs that a merge rests on are read again as time passes.
      this.#refresh();
      const body =
        kind in acts
          ? this.#act(kind as Change, payload)
          : kind in this.#reads
            ? await this.#reads[kind as Reads](payload, signal)
            : missing();
      return reply(200, { kind: replyKinds[kind] ?? kind, payload: body });
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      const { code, message } = error;
      return reply(code === "not-found" ? 404 : 409, {
        kind: "error",
        payload: { code, reason: message },
      });
    }
  }
}
