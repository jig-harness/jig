// Scope: `topic.write`, `decision.ask`, `task.write`, `topic.read` and
// `topic.wait` with a token that a person made for an agent. The route already refused every other caller. What a
// caller does not reach is answered like what does not exist.
import { createHmac } from "node:crypto";
import type { ParkedDecision } from "@jig/protocol/contract";
import {
  type DecisionAsk,
  EMPTY_BRIEF,
  MAX_ASK_TEXT_BYTES,
  MAX_OPEN_QUESTIONS,
  MAX_QUESTION_TEXT_BYTES,
  MAX_OPEN_TASKS,
  MAX_QUESTIONS_PER_HOUR,
  MAX_TASKS_PER_HOUR,
  MAX_TOPIC_WRITES_PER_HOUR,
  MAX_TOPICS_PER_HOUR,
  TOPIC_ARCHIVED,
  TOPIC_NOT_HERE,
  type ReportLeft,
  type TaskWrite,
  type TopicCalls,
  type TopicRead,
  type TopicShown,
  type TopicWait,
  type TopicWaited,
  type TopicWrite,
} from "@jig/protocol/topic-calls";
import {
  hidesText,
  questionProblems,
  showsLess,
} from "../../../../plugin/shared/decisions/question.ts";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import { mayCreateTopic, topicReach } from "../core/viewer/topic-reach.ts";
import type { RecoveryResult } from "../recovery-log/port.ts";
import { type RefusalCode, RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubRequest } from "../server/types.ts";
import type { ConfiguredRepository, Decision } from "../storage/connection.ts";
import { canonicalJson } from "../storage/records.ts";
import { NEWER_STOPS } from "../storage/topic-newer.ts";
import type { TokenReaches } from "../storage/topic-rows.ts";
import { randomHex } from "../storage/topic-texts.ts";
import type { WaitRead } from "../storage/topic-wait-reads.ts";
import type { LeadKeyOf, TopicAuthor } from "../storage/topic-writes.ts";
import { checkAskCall, classifyQuestionPolicy } from "../topics/questions.ts";
import { checkAuthority } from "../viewer/recovery-authority.ts";
import { derivedKey, type IdentityContext } from "./context.ts";
import { decidesInRepositories } from "./decides-in.ts";
import { reply } from "./joins.ts";
import { viewerValue } from "./refusals.ts";
import { taskFaults, taskRefusal } from "./task-rules.ts";
import { topicMark } from "./topic-mark.ts";
import { heldTopicWait } from "./topic-wait.ts";
import { sessionOf } from "./viewer-handlers.ts";
import type { ViewerSessions } from "./viewer-sessions.ts";

const told = (code: RefusalCode, reason: string, retryMs?: number) =>
  new RequestRefusal(code, retryMs, undefined, reason);
const notHere = () => told("not-found", TOPIC_NOT_HERE);

/** What a refused write says. None of them repeats what the caller sent. */
function topicRefusal({ code }: Extract<Decision, { ok: false }>) {
  switch (code) {
    case "not-found":
      return notHere();
    case "outside-scope":
      return told(code, "This token may not create topics.");
    case "stale-revision":
      return told(
        code,
        "The topic has changed since you read it. Nothing was written. Read it again, then decide whether your write still fits.",
      );
    case "key-reused":
      return told(
        code,
        "This key was used for another request. Nothing was written. Use a new key for a new request.",
      );
    case "rate-limited":
      return told(
        code,
        `Nothing was written. A topic takes ${MAX_QUESTIONS_PER_HOUR} questions, ${MAX_TASKS_PER_HOUR} tasks and ${MAX_TOPIC_WRITES_PER_HOUR} writes an hour, and holds ${MAX_OPEN_QUESTIONS} open questions and ${MAX_OPEN_TASKS} open tasks. A person's agents create ${MAX_TOPICS_PER_HOUR} topics an hour.`,
        60_000,
      );
    case "newer-entry":
      return told("attempt-closed", `Nothing was recorded. ${NEWER_STOPS}`);
    case "busy":
      return new RequestRefusal("hub-busy", 1_000);
    default:
      return new RequestRefusal("recovery-paused", 2_000);
  }
}

/** Why an answer that the agent reported does not count, and the code of a
 * report in which none does. */
const NOT_COUNTED: Readonly<
  Record<ReportLeft, readonly [code: RefusalCode, why: string]>
> = {
  protected: [
    "effect-forbidden",
    "it is protected, so no report answers it. Your person acts where the question says",
  ],
  answered: [
    "already-consumed",
    "it has an answer already. Read it. Only your person changes it, in Jig",
  ],
  closed: ["attempt-closed", "it is not open any more"],
  changed: [
    "stale-revision",
    "it was asked in another version. Your person answers the one that stands now",
  ],
  waits: ["exclusivity-held", "it waits for another question or a task"],
  erased: ["attempt-closed", "its words were erased"],
  repository: [
    "outside-scope",
    "it is about a repository in which this token may not decide work. Your person answers it in Jig",
  ],
};
type Unreported = Extract<
  Awaited<ReturnType<IdentityContext["hub"]["reportTopicAnswers"]>>,
  { ok: false }
>;
/** The refusal of a report, where it has one of its own. */
function reportRefusal(refusal: Unreported): RequestRefusal | undefined {
  const { code } = refusal;
  if (code === "proposal-mismatch")
    return invalid([
      "Name each question once, by its number in the topic, with one of its options. If the message does not say which option your person means, leave the question out: it goes on waiting for them in Jig",
    ]);
  const left = "left" in refusal ? refusal.left : [];
  const [first] = left;
  if (code !== "attempt-closed" || !first) return undefined;
  return told(
    NOT_COUNTED[first.why][0],
    `Nothing was recorded. ${left.map(({ number, why }) => `Question ${number}: ${NOT_COUNTED[why][1]}.`).join(" ")}`,
  );
}

/** What a session hears that lost the lead, with who has it now. Every session
 * that can lead is one of the same person. */
function leadLost(
  { lead }: NonNullable<ReturnType<IdentityContext["hub"]["topicLeadNow"]>>,
  about: string,
): RequestRefusal {
  const now = lead
    ? `Another session of your person leads it since ${Temporal.Instant.fromEpochMilliseconds(lead.takenAtMs)}, as term ${lead.term}.`
    : "No session leads it now.";
  return told(
    "lease-lost",
    `This session does not have the lead of the topic any more. ${now} ${about} Read the topic, and take the lead only if your person wants you to.`,
  );
}

/** What a read finds of a topic that is not there for the caller. */
const GONE = { ok: false, code: "not-found" } as const;

/** A store that cannot be read is no "not here". */
export function readValue<T>(result: RecoveryResult<T>): T {
  if (!result.ok) throw new RequestRefusal("recovery-paused", 2_000);
  return result.value;
}

const invalid = (problems: readonly string[]) =>
  told(
    "invalid-request",
    `Nothing was written. ${problems.slice(0, 20).join("; ")}`,
  );

/** The names in a wording that show less than they hold. One that is no question
 * is refused for that. */
function unseenIn(wording: unknown): string[] {
  if (questionProblems(wording).length) return [];
  const { question, options } = (wording as ParkedDecision).call;
  return [question, ...options.map(({ name }) => name)].flatMap((name, at) =>
    showsLess(name) ? [at ? `the name of option ${at}` : "the question"] : [],
  );
}

/** What is wrong with the questions, each named by its place in the call. Only
 * the rule and the place are named, never the words. */
function questionFaults({ questions }: DecisionAsk): string[] {
  const { faults } = checkAskCall(
    // The act is the call's own, and an answer comes from the topic's owner.
    questions.map(({ act: _act, ...one }) => ({ ...one, assignee: "owner" })),
  );
  const named = faults.map(({ questionNumber, code, message }) => {
    const wording =
      code === "invalid-wording" && questionNumber
        ? questionProblems(questions[questionNumber - 1]?.wording)[0]
        : message;
    return `question ${questionNumber ?? "-"}: ${code} (${wording ?? message})`;
  });
  const sizes = questions.map((one) => Buffer.byteLength(canonicalJson(one)));
  for (const [index, size] of sizes.entries()) {
    if (size > MAX_QUESTION_TEXT_BYTES)
      named.push(
        `question ${index + 1}: its texts take ${size} bytes, over the limit of ${MAX_QUESTION_TEXT_BYTES}`,
      );
    const asked = questions[index];
    if (!asked) continue;
    if (hidesText(asked))
      named.push(
        `question ${index + 1}: holds a control character, or one that hides or reorders text`,
      );
    named.push(
      ...unseenIn(asked.wording).map(
        (place) =>
          `question ${index + 1}: ${place} holds a character that shows nothing`,
      ),
    );
  }
  const all = sizes.reduce((sum, size) => sum + size, 0);
  if (all > MAX_ASK_TEXT_BYTES)
    named.push(
      `the texts of the call take ${all} bytes, over the limit of ${MAX_ASK_TEXT_BYTES}`,
    );
  return [...new Set(named)];
}

/** Every text of a write, for the check of its characters. */
function textsOf(asked: TopicWrite): string[] {
  if (asked.act === "journal") return [asked.text];
  if (asked.act === "report")
    return "quote" in asked.report ? [asked.report.quote] : [];
  if (asked.act === "lead" || asked.act === "heard") return [];
  const brief = Object.values(asked.brief ?? {});
  return asked.act === "create" ? [asked.title, ...brief] : brief;
}

export function topicHandlers(
  context: IdentityContext,
  viewers: Pick<ViewerSessions, "verifyAccess" | "directory" | "polls">,
  repositories: readonly ConfiguredRepository[],
): Readonly<Record<keyof TopicCalls, HubHandler>> {
  const decidesIn = decidesInRepositories(repositories);
  const { hub, now, random } = context;
  const secret = derivedKey(context, "topics");
  const mark = (...parts: readonly unknown[]) =>
    createHmac("sha256", secret).update(canonicalJson(parts));
  const markOf = topicMark(context);

  function callerOf(request: HubRequest) {
    const { access } = sessionOf(request);
    if (!("tokenId" in access)) throw new RequestRefusal("outside-scope");
    return { access, tokenId: String(access.tokenId) };
  }
  type Caller = ReturnType<typeof callerOf>;

  /** The token and its grant as they are now. */
  function standing({ access, tokenId }: Caller) {
    const token = hub.findToken(tokenId);
    if (!token || !viewers.verifyAccess(access).ok) return undefined;
    const grant = viewers.directory.currentGrant(
      access.principalId,
      token.sessionHash,
    );
    return grant.ok ? { token, grant: grant.value, nowMs: now() } : undefined;
  }

  const reachOf =
    (caller: Caller, request: HubRequest): TokenReaches =>
    () => {
      const current = request.signal.aborted ? undefined : standing(caller);
      if (!current) return () => false;
      const { access, tokenId } = caller;
      const own = [tokenId, ...hub.replacedBy(access.principalId, tokenId)];
      return ({ topicId, createdBy }) =>
        topicReach({
          ...current,
          topic: {
            marks: own.map((one) => markOf(topicId, one)),
            createdBy,
            personReaches: true,
          },
        }) !== "closed";
    };

  /** A refusal of a token that ended meanwhile names that, and not the topic. */
  function refused(access: ViewerAccess, refusal: RequestRefusal): never {
    viewerValue(viewers.verifyAccess(access));
    throw refusal;
  }
  /** The refusal of a write to a topic that exists. */
  async function admitted(request: HubRequest) {
    const caller = callerOf(request);
    await checkAuthority(hub, request.signal);
    viewerValue(viewers.verifyAccess(caller.access));
    const person = readValue(
      await hub.findTopicPerson(caller.access.principalId),
    );
    return { ...caller, person, reaches: reachOf(caller, request) };
  }

  /** The refusal of a call about one topic. Whoever lost the lead hears who has
   * it. An agent that would reach the topic, were it not archived, hears that.
   * Nobody else learns that it is there. */
  function refusedAt(
    { access, person, reaches }: Admitted,
    topicId: string,
    refusal: Extract<Decision, { ok: false }>,
    about = "Nothing was written.",
  ): never {
    const { code } = refusal;
    const isLost = code === "lease-lost" && person !== undefined;
    const topic = isLost && hub.topicLeadNow({ person, reaches }, topicId);
    if (topic) return refused(access, leadLost(topic, about));
    // The topic of a lost lead closed too since the lead was looked at.
    if (!isLost && code !== "not-found")
      return refused(access, topicRefusal(refusal));
    const isArchived =
      person !== undefined && hub.archivedFor(person, topicId, reaches);
    return refused(
      access,
      isArchived ? told("attempt-closed", TOPIC_ARCHIVED) : notHere(),
    );
  }

  /** Marks of the request, and the key of the lead that it takes. */
  function marksOf(
    { access, reaches }: Admitted,
    operation: TopicAuthor["operation"],
    { idempotencyKey, ...asked }: TopicWrite | DecisionAsk | TaskWrite,
  ) {
    const keyMark = mark(
      "key",
      access.principalId,
      operation,
      idempotencyKey,
    ).digest("hex");
    const requestMark = `sha256:${mark("request", asked).digest("hex")}`;
    const leadKeyOf: LeadKeyOf = (topicId, term) =>
      mark("lead", topicId, term, keyMark).digest("base64url");
    return { author: { operation, keyMark, requestMark, reaches }, leadKeyOf };
  }

  type Admitted = Awaited<ReturnType<typeof admitted>>;

  async function create(
    request: HubRequest,
    caller: Admitted,
    asked: Extract<TopicWrite, { act: "create" }>,
  ) {
    const { access, tokenId } = caller;
    const { author, leadKeyOf } = marksOf(caller, "topic.write", asked);
    const mayCreate = () => {
      const current = request.signal.aborted ? undefined : standing(caller);
      return !!current && mayCreateTopic(current);
    };
    if (!mayCreate())
      refused(access, topicRefusal({ ok: false, code: "outside-scope" }));
    let { person } = caller;
    if (person === undefined) {
      const made = await hub.ensureTopicPerson(access.principalId);
      if (!made.ok) throw new RequestRefusal("recovery-paused", 2_000);
      person = made.personNumber;
    }
    const topicId = `topic_${randomHex(random)}`;
    const written = await hub.createTopic(
      { ...author, person },
      {
        topicId,
        title: asked.title,
        brief: asked.brief ?? EMPTY_BRIEF,
        firstDecision: asked.firstDecision ?? 1,
        firstTask: asked.firstTask ?? 1,
        createdBy: markOf(topicId, tokenId),
        mayCreate,
      },
      leadKeyOf,
    );
    if (!written.ok) return refused(access, topicRefusal(written));
    const { receipt } = written;
    return { ...receipt, leadKey: leadKeyOf(receipt.topicId, receipt.term) };
  }

  async function report(
    caller: Admitted,
    by: TopicAuthor,
    asked: Extract<TopicWrite, { readonly act: "report" }>,
  ) {
    const reported = await hub.reportTopicAnswers(
      { ...by, decidesIn: decidesIn(caller.access) },
      asked,
      asked.report,
    );
    if (reported.ok) return reported.receipt;
    const refusal = reportRefusal(reported);
    return refusal
      ? refused(caller.access, refusal)
      : refusedAt(caller, asked.topicId, reported);
  }

  async function write(request: HubRequest, asked: TopicWrite) {
    if (textsOf(asked).some(hidesText))
      throw invalid([
        "a text holds a control character, or one that hides or reorders text",
      ]);
    if (asked.act === "create" && showsLess(asked.title))
      throw invalid(["the title holds a character that shows nothing"]);
    const caller = await admitted(request);
    if (asked.act === "create") return create(request, caller, asked);
    const { author, leadKeyOf } = marksOf(caller, "topic.write", asked);
    if (caller.person === undefined) throw notHere();
    const by = { ...author, person: caller.person };
    if (asked.act === "heard") {
      const heard = await hub.hearTopicAnswers(by, asked);
      return heard.ok ? heard.receipt : refusedAt(caller, asked.topicId, heard);
    }
    if (asked.act === "lead") {
      const taken = await hub.takeTopicLead(by, asked, leadKeyOf);
      if (!taken.ok) return refusedAt(caller, asked.topicId, taken);
      const { receipt } = taken;
      return { ...receipt, leadKey: leadKeyOf(receipt.topicId, receipt.term) };
    }
    if (asked.act === "report") return report(caller, by, asked);
    const done = (
      written: Awaited<ReturnType<typeof hub.writeTopicJournal>>,
    ) =>
      written.ok ? written.receipt : refusedAt(caller, asked.topicId, written);
    if (asked.act === "journal")
      return done(await hub.writeTopicJournal(by, asked, asked.text));
    // The title is kept with the brief. The revision holds both in step.
    const head = readValue(await hub.readTopicBrief(by, asked.topicId));
    if (!head) return refusedAt(caller, asked.topicId, GONE);
    return done(await hub.writeTopicBrief(by, asked, head.title, asked.brief));
  }

  async function ask(request: HubRequest, asked: DecisionAsk) {
    const faults = questionFaults(asked);
    if (faults.length) throw invalid(faults);
    const caller = await admitted(request);
    if (caller.person === undefined) throw notHere();
    const { author } = marksOf(caller, "decision.ask", asked);
    const by = { ...author, person: caller.person };
    const written = await hub.askTopicQuestions(
      by,
      asked,
      asked.questions.map((question) => ({
        question,
        policy: classifyQuestionPolicy(
          // `questionFaults` has read it as one.
          { wording: question.wording as ParkedDecision },
          question.act,
        ).policy,
      })),
    );
    return written.ok
      ? written.receipt
      : refusedAt(caller, asked.topicId, written);
  }

  /** Hands over a task, or takes a step with one. No act here ends one: that is
   * the person's, on a page that no token opens. */
  async function writeTask(request: HubRequest, asked: TaskWrite) {
    const faults = taskFaults(asked);
    if (faults.length) throw invalid(faults);
    const caller = await admitted(request);
    if (caller.person === undefined) throw notHere();
    const { author } = marksOf(caller, "task.write", asked);
    const by = { ...author, person: caller.person };
    const step = () => {
      switch (asked.act) {
        case "add":
          return hub.addTopicTask(by, asked, asked);
        case "revise":
          return hub.reviseTopicTask(by, asked, asked.task);
        case "reopen":
          return hub.reopenTopicTask(by, asked, asked.reason);
        default:
          return hub.withdrawTopicTask(by, asked);
      }
    };
    const written = await step();
    if (written.ok) return written.receipt;
    const refusal = taskRefusal(written.code, asked);
    return refusal
      ? refused(caller.access, refusal)
      : refusedAt(caller, asked.topicId, written);
  }

  async function read(
    request: HubRequest,
    asked: TopicRead,
  ): Promise<TopicShown> {
    const caller = await admitted(request);
    const { access, person, reaches } = caller;
    if (person === undefined) {
      if (asked.view !== "find") throw notHere();
      return { view: "find", topics: [], more: false };
    }
    const reader = { person, reaches };
    const answer = () => {
      switch (asked.view) {
        case "find":
          return hub.findTopics(reader, asked);
        case "resume":
          return hub.resumeTopic(
            reader,
            asked.topicId,
            asked.since,
            request.tasks,
          );
        case "answers":
          return hub.readTopicAnswers(
            reader,
            asked.topicId,
            asked.after,
            request.tasks,
          );
        case "brief":
          return hub.readTopicBrief(reader, asked.topicId);
        case "history":
          return hub.readTopicHistory(
            reader,
            asked.topicId,
            asked.after ?? 0,
            asked.limit ?? 20,
            request.tasks,
            request.newerEntries,
          );
        case "task":
          return hub.readTopicTask(reader, asked.topicId, asked.number);
        default:
          return hub.readTopicQuestion(reader, asked.topicId, asked.number);
      }
    };
    const shown: TopicShown | undefined = readValue<TopicShown | undefined>(
      await answer(),
    );
    // The texts came from the log, and the token may have ended meanwhile. The
    // reader itself has asked again for the topic and the person.
    viewerValue(viewers.verifyAccess(access));
    if (shown) return shown;
    return asked.view === "find"
      ? { view: "find", topics: [], more: false }
      : refusedAt(caller, asked.topicId, GONE);
  }

  async function wait(request: HubRequest, asked: TopicWait) {
    const caller = await admitted(request);
    const { access, person, reaches } = caller;
    if (person === undefined) throw notHere();
    const reader = { person, reaches };
    const refuse = (
      code: Extract<WaitRead, { readonly ok: false }>["code"],
    ): never => {
      if (code === "unknown-question")
        throw told(
          "invalid-request",
          "The topic has no question with one of these numbers. Read the topic to see what is open.",
        );
      if (code === "unknown-task")
        throw told(
          "invalid-request",
          "The topic has no task with one of these numbers. Read the topic to see what is open.",
        );
      return refusedAt(
        caller,
        asked.topicId,
        { ok: false, code },
        "It gets no answers any more.",
      );
    };
    const standing = await heldTopicWait(
      { hub, now, viewers },
      { access, asked, signal: request.signal },
      {
        async look() {
          const read = await hub.readTopicWait(reader, asked);
          if (!read.ok) return refuse(read.code);
          const { openTasks, ...known } = read.value;
          return request.tasks ? { ...known, openTasks } : known;
        },
        stands() {
          const code = hub.topicWaitRefusal(reader, asked);
          if (code) refuse(code);
        },
      },
    );
    return { ...standing, serverTimeMs: now() } satisfies TopicWaited;
  }

  return {
    async "topic.wait"(request) {
      const message = request.message as TopicCalls["topic.wait"]["request"];
      return reply(
        context,
        message,
        message.kind,
        await wait(request, message.payload),
      );
    },
    async "topic.write"(request) {
      const message = request.message as TopicCalls["topic.write"]["request"];
      return reply(
        context,
        message,
        message.kind,
        await write(request, message.payload),
      );
    },
    async "decision.ask"(request) {
      const message = request.message as TopicCalls["decision.ask"]["request"];
      return reply(
        context,
        message,
        message.kind,
        await ask(request, message.payload),
      );
    },
    async "task.write"(request) {
      const message = request.message as TopicCalls["task.write"]["request"];
      return reply(
        context,
        message,
        message.kind,
        await writeTask(request, message.payload),
      );
    },
    async "topic.read"(request) {
      const message = request.message as TopicCalls["topic.read"]["request"];
      return reply(
        context,
        message,
        message.kind,
        await read(request, message.payload),
      );
    },
  };
}
