import RepoIcon from "./RepoIcon";
import { useState, useSyncExternalStore } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ChevronRight,
  CheckCircle2,
  CircleDashed,
  Clock3,
  CornerDownRight,
  MessageSquare,
  ShieldCheck,
} from "lucide-react";
import {
  ID,
  type WorkItem,
  type Scope,
  type PageProps,
  type Host,
} from "./shared";

type Outcome = "Open" | "Answered" | "Acted" | "Expired";
type Question = {
  id: string;
  issue: number;
  host: Host;
  title: string;
  why: string;
  kind: string;
  time: string;
  evidence: string;
  options?: [string, string, string][];
  initial?: Outcome;
  receipt?: string;
};
const questions: Question[] = [
  {
    id: "D-14",
    issue: 46,
    host: "Elm",
    title: "Should shared devices remember the last team?",
    kind: "Product decision",
    time: "3h 44m",
    why: "The selection currently survives sign-out. The next person could see another team’s name.",
    evidence:
      "The shared-device test switches users in one browser. The previous team name remains visible after the first user signs out.",
    options: [
      [
        "Clear at sign-out",
        "Ask each person to choose their team when signing in.",
        "The agent resumed work on clearing saved selections.",
      ],
      [
        "Remember on this device",
        "Skip team selection, but reveal the previous team name.",
        "The reviewer accepted the existing behavior and resumed review.",
      ],
    ],
  },
  {
    id: "D-15",
    issue: 65,
    host: "Cedar",
    title: "Can the import start without archived rows?",
    kind: "Pickup scope",
    time: "50m",
    why: "Archived records have different validation rules. Current contacts can ship separately.",
    evidence:
      "The original request includes active contacts. Archive rules are still under review and have no confirmed delivery date.",
    options: [
      [
        "Start with current contacts",
        "Begin now and leave archives for a follow-up.",
        "The pickup started with current contacts.",
      ],
      [
        "Wait for archive rules",
        "Keep the pickup on hold until scope is confirmed.",
        "The station put the pickup on hold.",
      ],
    ],
  },
  {
    id: "D-13",
    issue: 81,
    host: "Elm",
    title: "Approve the expanded test fixtures?",
    kind: "Approval",
    time: "2h ago",
    initial: "Acted",
    why: "The updated suite needed a larger set of sample rows.",
    evidence: "The additional cases cover empty fields and escaped commas.",
    receipt: "Alex approved the test data. Elm resumed review.",
  },
  {
    id: "D-12",
    issue: 92,
    host: "Pine",
    title: "Retry the failed imports?",
    kind: "Retry",
    time: "Yesterday",
    initial: "Expired",
    why: "This question belonged to an earlier revision.",
    evidence:
      "The revision was replaced before a response arrived. Pine’s last report is stale.",
    receipt:
      "The earlier request expired. Review the latest evidence before acting.",
  },
];
export const questionIssues = questions.map((q) => q.issue);
type Answers = Record<number, { choice: number; status: "Answered" | "Acted" }>;
let answers: Answers = {};
const listeners = new Set<() => void>();
function watch(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
function change(next: Answers) {
  answers = next;
  for (const listener of listeners) listener();
}
function useAnswers() {
  return useSyncExternalStore(watch, () => answers);
}
export function useInbox(scope: Scope) {
  const a = useAnswers();
  function status(issue: number): Outcome | undefined {
    const q = questions.find((x) => x.issue === issue);
    return q ? (a[issue]?.status ?? q.initial ?? "Open") : undefined;
  }
  return {
    status,
    open: questions.filter(
      (q) =>
        (scope === "All" || scope === q.host) && status(q.issue) === "Open",
    ).length,
  };
}
function Request({
  q,
  item,
  stage,
}: {
  q: Question;
  item: WorkItem;
  stage: Outcome;
}) {
  const a = useAnswers();
  const [preview, setPreview] = useState(false),
    [choice, setChoice] = useState(0);
  const reply = a[q.issue],
    opt = q.options?.[reply?.choice ?? choice];
  function update(status: "Answered" | "Acted") {
    change({ ...a, [q.issue]: { choice: reply?.choice ?? choice, status } });
    setPreview(false);
  }
  function receipt() {
    return (
      <div className="ib-receipt">
        <h3>{stage === "Expired" ? "Request expired" : "Decision receipt"}</h3>
        {opt && (
          <>
            <b>You · {opt[0]}</b>
            <div>
              <CheckCircle2 size={17} /> Answer sent · 14:32 UTC
            </div>
          </>
        )}
        {stage === "Answered" ? (
          <>
            <p>Waiting for {item.host} to report what it did.</p>
            <button
              type="button"
              className="btn"
              onClick={() => update("Acted")}
            >
              Simulate station reply
            </button>
          </>
        ) : (
          <>
            <div>
              {stage === "Acted" ? (
                <CheckCircle2 size={17} />
              ) : (
                <Clock3 size={17} />
              )}
              {stage === "Acted" ? "Station accepted" : "Expired"} ·{" "}
              {opt ? "14:33 UTC" : q.time}
            </div>
            <p>{opt?.[2] ?? q.receipt}</p>
          </>
        )}
      </div>
    );
  }
  return (
    <article className="ib-request">
      <div className="ib-row">
        <span className="eyebrow">
          {q.id} &nbsp; / &nbsp; {q.kind}
        </span>
        <b data-stage={stage}>{stage}</b>
      </div>
      <h2>{q.title}</h2>
      <p>{q.why}</p>
      <div className="ib-origin">
        <div className="ib-row">
          <span>
            <RepoIcon repo={item.repo} />
            {item.repo} · {item.host}
          </span>
          <a href={`#work/${q.issue}`}>
            Open work <ArrowRight size={15} />
          </a>
        </div>
        <div>
          <CornerDownRight size={16} /> <ID item={item} />{" "}
          <ID item={item} kind="pr" /> <strong>{item.title}</strong>
        </div>
      </div>
      <details>
        <summary>Evidence</summary>
        <p>{q.evidence}</p>
      </details>
      <div aria-live="polite">
        {stage === "Open" && q.options && opt ? (
          preview ? (
            <>
              <h3>Confirm your answer</h3>
              <div className="ib-preview">
                <b>{opt[0]}</b>
                <p>{opt[1]}</p>
              </div>
              <p>
                Only {q.id} on {item.host} would receive this choice.
              </p>
              <div className="ib-actions">
                <button
                  type="button"
                  className="btn"
                  onClick={() => setPreview(false)}
                >
                  Edit answer
                </button>
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => update("Answered")}
                >
                  Simulate sending
                </button>
              </div>
            </>
          ) : (
            <>
              <fieldset>
                <legend>Your answer</legend>
                {q.options.map(([label, desc], i) => (
                  <label className="ib-choice" key={label}>
                    <input
                      type="radio"
                      name={q.id}
                      checked={choice === i}
                      onChange={() => setChoice(i)}
                    />
                    <span>
                      <b>{label}</b>
                      {i === 0 && <em>Suggested</em>}
                      <small>{desc}</small>
                    </span>
                  </label>
                ))}
              </fieldset>
              <div className="ib-actions">
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => setPreview(true)}
                >
                  Preview answer <ArrowRight size={16} />
                </button>
              </div>
            </>
          )
        ) : (
          receipt()
        )}
      </div>
      <small className="ib-note">
        <ShieldCheck size={16} /> Local simulation only. No answer leaves this
        page.
      </small>
    </article>
  );
}
export default function Inbox({ items, scope, selected }: PageProps) {
  const { open, status } = useInbox(scope),
    a = useAnswers();
  const qs = questions.filter(
    (q) =>
      items.some((i) => i.issue === q.issue) &&
      (scope === "All" || scope === q.host),
  );
  const current = qs.find((q) => q.issue === selected) ?? qs[0];
  const item = items.find((i) => i.issue === current?.issue);
  const stage = current && status(current.issue);
  const groups: [string, Question[]][] = [
    ["Needs your answer", qs.filter((q) => status(q.issue) === "Open")],
    ["Recent outcomes", qs.filter((q) => status(q.issue) !== "Open")],
  ];
  return (
    <div className={`ib ${selected === current?.issue ? "ib-on" : ""}`}>
      <div className="ib-row ib-heading">
        <h1>Inbox</h1>
        {Object.keys(a).length > 0 && (
          <button type="button" className="btn" onClick={() => change({})}>
            Reset demo
          </button>
        )}
      </div>
      <div className="ib-columns">
        <section className="ib-list">
          {groups.map(([label, rows], idx) => (
            <div key={label}>
              <div className="ib-group eyebrow">
                {idx === 0 ? <MessageSquare size={15} /> : <Clock3 size={15} />}
                {label} · {idx === 0 ? open : rows.length}
              </div>
              {rows.length === 0 && (
                <p>
                  No {idx === 0 ? "open requests" : "recent outcomes"} in this
                  view.
                </p>
              )}
              {rows.map((q) => (
                <a
                  data-command-row
                  href={`#inbox/${q.issue}`}
                  key={q.id}
                  aria-current={current === q ? "true" : undefined}
                >
                  <div className="ib-row">
                    <small>
                      {q.id} · {q.kind}
                    </small>
                    <small>{q.time}</small>
                  </div>
                  <div className="ib-row">
                    <b>{q.title}</b>
                    <ChevronRight size={18} />
                  </div>
                  <div className="ib-row">
                    <small>
                      <RepoIcon
                        repo={items.find((i) => i.issue === q.issue)?.repo}
                      />
                      {items.find((i) => i.issue === q.issue)?.repo} · {q.host}
                    </small>
                    <span data-stage={status(q.issue)}>{status(q.issue)}</span>
                  </div>
                </a>
              ))}
            </div>
          ))}
        </section>
        <div className="ib-side">
          <a href="#inbox" className="ib-back">
            <ArrowLeft size={16} /> All decisions
          </a>
          {current && item && stage ? (
            <Request
              key={current.id + String(!!a[current.issue])}
              q={current}
              item={item}
              stage={stage}
            />
          ) : (
            <CircleDashed />
          )}
        </div>
      </div>
    </div>
  );
}
export function resetAnswers() {
  answers = {};
}
