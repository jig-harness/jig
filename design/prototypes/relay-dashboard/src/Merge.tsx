import RepoIcon from "./RepoIcon";
import { useState } from "react";
import {
  Check,
  ChevronRight,
  ArrowUpToLine,
  RotateCcw,
  GitMerge,
  ArrowDownWideNarrow,
  MoveRight,
  FlaskConical,
  ShieldCheck,
} from "lucide-react";
import { shownPriority, ID, type PageProps } from "./shared";
import {
  assess,
  candidates,
  rank,
  reordered,
  type Candidate,
} from "./mergeData";

export function Impact({
  selected,
  all,
  sim,
}: {
  selected: Candidate;
  all: Candidate[];
  sim: boolean;
}) {
  const { blocked, recheck, overlaps, stillReady } = assess(selected, all);
  return (
    <>
      <div className="mg-map">
        <svg
          viewBox="0 0 310 116"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          {[
            [19, "var(--mint)"],
            [58, "var(--amber)"],
            [97, "var(--blue)"],
          ].map(([y, color]) => (
            <g key={y} stroke={String(color)} fill="none">
              {Array.from({ length: 11 }, (_, i) => (
                <path
                  key={i}
                  d={`M18 58 C54 ${58 + (i - 5) * 3} 56 ${Number(y) - (i - 5) * 3} 96 ${y}`}
                  opacity=".34"
                  strokeWidth=".8"
                />
              ))}
              <circle cx="96" cy={y} r="3" fill={String(color)} />
            </g>
          ))}
        </svg>
        <GitMerge className="mg-mergeicon" size={29} />
        <div>
          <b>{blocked.length}</b> {sim ? "Waits ended" : "Pickups waiting"}
        </div>
        <div>
          <b>{recheck.length}</b> {sim ? "Awaiting recheck" : "PRs to recheck"}
        </div>
        <div>
          <b>{stillReady.length}</b> {sim ? "Still ready" : "On other targets"}
        </div>
      </div>
      <div className="mg-after">
        {sim && (
          <>
            <h3>
              New base · {selected.repo}/{selected.target}
            </h3>
            {recheck.map((item) => (
              <div key={item.issue}>
                <ID item={item} kind="pr" /> {item.title} · Recheck
              </div>
            ))}
            {stillReady.length > 0 && (
              <p>
                Still ready{" "}
                {stillReady.map((item) => (
                  <ID item={item} key={item.issue} kind="pr" />
                ))}
              </p>
            )}
          </>
        )}
        <h3>{sim ? "Dependency cleared" : "Waiting for this merge"}</h3>
        {blocked.map((h) => (
          <div key={h.issue}>
            <a className="record-id" href={`#issue/${h.issue}`}>
              Issue #{h.issue}
            </a>{" "}
            {h.title}
          </div>
        ))}
        <p>
          {blocked.length
            ? "These pickups still need to pass other checks."
            : "No pickups depend on this merge in this sample."}
        </p>
        <h3>Possible overlap</h3>
        {overlaps.length ? (
          overlaps.map((o) => (
            <div key={o.issue}>
              <ID item={o} kind="pr" /> shares{" "}
              <code>
                {o.files
                  ?.filter((f) =>
                    selected.files?.some((g) => f.name === g.name),
                  )
                  .map((f) => f.name)
                  .join(", ")}
              </code>
            </div>
          ))
        ) : (
          <p>No known shared files among ready PRs.</p>
        )}
        {overlaps.some((r) => r.churn > selected.churn) && (
          <p className="mg-warn">
            This pick leaves a larger overlapping change to handle any conflict.
          </p>
        )}
        <p>
          Recheck {selected.repo}/{selected.target} after the merge. Shared
          files alone cannot confirm a conflict.
        </p>
      </div>
    </>
  );
}

function RankReason({
  first,
  compare,
}: {
  first: Candidate;
  compare?: Candidate;
}) {
  if (!compare) return "in this view.";
  const firstLabel = shownPriority(first.priority);
  const otherLabel = shownPriority(compare.priority);
  if (firstLabel && otherLabel && firstLabel !== otherLabel)
    return (
      <>
        on issue priority ({firstLabel.toLowerCase()} before{" "}
        {otherLabel.toLowerCase()}).
      </>
    );
  if (firstLabel !== otherLabel) return "in this view.";
  if (first.blocked.length !== compare.blocked.length)
    return (
      <>
        on waiting pickups. {first.blocked.length} pickups depend on it vs{" "}
        {compare.blocked.length} for <ID item={compare} kind="pr" />.
      </>
    );
  return "on change size and waiting time.";
}

function Reason({
  first,
  selected,
  other,
}: {
  first: Candidate;
  selected: Candidate;
  other?: Candidate;
}) {
  const alternative = selected.issue !== first.issue;
  const compare = alternative ? selected : other;
  return (
    <section className="mg-reason">
      <h3>
        <ArrowDownWideNarrow size={19} />{" "}
        {alternative ? "Compare your pick" : "Why start here?"}
      </h3>
      <p>
        <ID item={first} kind="pr" /> ranks first{" "}
        <RankReason first={first} compare={compare} />
        {alternative &&
          assess(selected, [first, selected]).overlaps.length > 0 && (
            <>
              {" "}
              Picking <ID item={selected} kind="pr" /> first puts the other
              change through another check.
            </>
          )}
      </p>
      {!alternative &&
        assess(first, [first, ...(other ? [other] : [])]).overlaps.length >
          0 && (
          <p>
            The changes share files, so the next revision will need another
            check.
          </p>
        )}
      <details>
        <summary>How the order works</summary>
        <p>
          Compare issue priority first, then the number of pickups waiting for
          each merge. Break ties by changed lines in high-risk areas, then total
          additions and deletions, then longest ready. Reported values sort
          first in each comparison. A missing risk assessment does not establish
          zero risk.
        </p>
        <p>
          A file in several high-risk areas counts once. Risk helps order
          verified work. It never grants approval. Hosts still decide what runs.
        </p>
      </details>
    </section>
  );
}

function Risk({ pick }: { pick: Candidate }) {
  return (
    <details className="mg-risk">
      <summary>
        {pick.sensitive !== null && <>{pick.sensitive} high-risk lines of </>}
        {pick.churn} changed lines{" "}
        <span>
          +{pick.plus} −{pick.minus}
        </span>
      </summary>
      {pick.sensitive !== null && (
        <p>
          {pick.high.length
            ? `High risk · ${pick.high.join(", ")}`
            : "No flagged area in this revision."}{" "}
          Each file counts once.
        </p>
      )}
      {pick.files?.map((f) => (
        <div key={f.name}>
          <code>{f.name}</code>
          <span>{f.loc} lines</span>
        </div>
      ))}
    </details>
  );
}

function pickLabel(simulated: boolean, first: boolean, manual: boolean) {
  if (simulated) return "Simulated outcome";
  if (!first) return "Alternative pick";
  return manual ? "Your first pick" : "Recommended first";
}

export default function Merge({
  items,
  scope,
  setScope,
  selected,
  order,
  setOrder,
}: PageProps) {
  const [preview, setPreview] = useState<number>();
  const all = candidates(items).sort(rank);
  const inScope = (r: Candidate) => scope === "All" || r.host === scope;
  const sorted = all.filter(inScope);
  const rows = sorted
    .slice()
    .sort((a, b) => order.indexOf(a.issue) - order.indexOf(b.issue));
  const pick = rows.find((r) => r.issue === selected) ?? rows[0];
  if (!pick)
    return (
      <div className="mg">
        <h1>Ready to merge</h1>
        <p className="mg-lead">
          No current readiness evidence from {scope}. Check the latest report
          before acting.
        </p>
        <button type="button" className="btn" onClick={() => setScope("All")}>
          All dispatches
        </button>
      </div>
    );
  const sim = preview === pick.issue;
  const view = assess(pick, all);
  const manual = rows[0] !== sorted[0];
  const reset = () => {
    setPreview(undefined);
    setOrder(all.map((x) => x.issue));
    location.hash = "merge";
  };
  const isMobileDetail = pick.issue === selected;
  return (
    <div className={`mg${isMobileDetail ? " mg-detail-open" : ""}`}>
      <div className="mg-top">
        <div>
          <h1>
            Ready to merge <span>{rows.length}</span>
          </h1>
          <p className="mg-lead">
            Pick a change to see what it releases and which pull requests need a
            fresh check.
          </p>
        </div>
        <div className="mg-sample">
          <FlaskConical size={16} /> Local preview only{" "}
          {(manual || sim) && (
            <button type="button" onClick={reset}>
              <RotateCcw size={14} /> Reset
            </button>
          )}
        </div>
      </div>
      <div className="mg-grid">
        <div className="mg-list">
          <div className="mg-section">
            <h2>{manual ? "Your order" : "Suggested order"}</h2>
            <span>{sim ? "Previewing one merge" : "Heavier work first"}</span>
          </div>
          <div className="mg-row mg-label">
            <span>Pick</span>
            <span>Change</span>
            <span>Waits</span>
            <span>{sim ? "After preview" : "High-risk / total lines"}</span>
            <span />
          </div>
          {rows.map((r, i) => {
            const active = pick.issue === r.issue;
            const state = active
              ? "Merged in preview"
              : view.recheck.includes(r)
                ? "Recheck needed"
                : "Still ready";
            return (
              <div
                className={`mg-row mg-item${active ? " mg-on" : ""}`}
                key={r.issue}
              >
                <span className="mg-rank">{i + 1}</span>
                <div className="mg-change">
                  <a
                    data-command-row
                    href={`#merge/${r.issue}`}
                    onClick={() => setPreview(undefined)}
                    className="mg-target"
                    aria-current={active ? "true" : undefined}
                  >
                    {r.title}
                  </a>
                  <div>
                    <RepoIcon repo={r.repo} />
                    {r.repo} · <ID kind="pr" item={r} /> · <ID item={r} />
                    {shownPriority(r.priority) && (
                      <span className={`mg-pri mg-${r.priority}`}>
                        {shownPriority(r.priority)}
                      </span>
                    )}
                  </div>
                </div>
                <span className="mg-holds">
                  {r.blocked.length}
                  <small> waiting</small>
                </span>
                <div className="mg-lines">
                  {sim ? (
                    <span
                      className={
                        state === "Recheck needed" ? "mg-warn" : "mg-good"
                      }
                    >
                      {state}
                    </span>
                  ) : (
                    <>
                      <div>
                        {r.sensitive === null ? (
                          <>{r.churn} lines</>
                        ) : (
                          <>
                            <b>{r.sensitive}</b> / {r.churn}
                            <small> risk / total</small>
                          </>
                        )}
                      </div>
                      <div className="mg-bar">
                        <i
                          style={{
                            width:
                              (100 * r.churn) /
                                Math.max(...rows.map((x) => x.churn)) +
                              "%",
                          }}
                        />
                        {r.sensitive !== null && (
                          <b
                            style={{
                              width:
                                (100 * r.sensitive) /
                                  Math.max(...rows.map((x) => x.churn)) +
                                "%",
                            }}
                          />
                        )}
                      </div>
                    </>
                  )}
                </div>
                <ChevronRight className="mg-arrow" size={16} />
              </div>
            );
          })}
          <Reason first={sorted[0]} selected={pick} other={sorted[1]} />
        </div>
        <aside className="mg-side" aria-live="polite">
          <a className="mg-return" href="#merge">
            ← All ready changes
          </a>
          <div className="mg-picked">
            <div className="mg-over">
              <span>{pickLabel(sim, rows[0] === pick, manual)}</span>
              <span>
                {pick.host} · <RepoIcon repo={pick.repo} />
                {pick.repo}
              </span>
            </div>
            <h2>{pick.title}</h2>
            <div className="mg-id">
              <ID item={pick} kind="pr" /> · <ID item={pick} /> ·{" "}
              <code>{pick.revision}</code>
            </div>
            <div className="mg-check">
              <ShieldCheck size={17} /> {pick.tests} checks passed{" "}
              <Check size={15} /> Reviewed <Check size={15} /> Clear
            </div>
            <Risk pick={pick} />
            <div className="mg-actions">
              {sim ? (
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => setPreview(undefined)}
                >
                  <RotateCcw size={15} /> Exit preview
                </button>
              ) : (
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => setPreview(pick.issue)}
                >
                  Preview first <MoveRight size={17} />
                </button>
              )}
              {rows[0] !== pick && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setPreview(undefined);
                    setOrder(reordered(order, pick.issue));
                  }}
                >
                  <ArrowUpToLine size={16} /> Move first
                </button>
              )}
              {manual && rows[0] === pick && (
                <button type="button" className="btn" onClick={reset}>
                  Restore order
                </button>
              )}
            </div>
            {sim && (
              <p className="mg-note">
                If this revision lands first, every other change to the same
                base needs a new check.
              </p>
            )}
          </div>
          <Impact selected={pick} all={all} sim={sim} />
        </aside>
      </div>
    </div>
  );
}
