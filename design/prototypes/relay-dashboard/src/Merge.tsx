import RepoIcon from "./RepoIcon";
import { useState, useRef, useEffect } from "react";
import {
  Check,
  ChevronRight,
  ArrowUpToLine,
  RotateCcw,
  GitMerge,
  ArrowDownWideNarrow,
  FlaskConical,
  ShieldCheck,
} from "lucide-react";
import { useDemo, Picker } from "./Demo";
import { head, MergeControl } from "./MergeControl";
import { automatic, canRequest, labels, proof, pulls } from "./flow";
import { shownPriority, ID, type PageProps, type WorkItem } from "./shared";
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

function MergeList({
  initial,
  tracking,
  row,
  pick,
  sorted,
  sim,
  manual,
}: {
  initial: Candidate[];
  tracking: WorkItem[];
  row: WorkItem;
  pick?: Candidate;
  sorted: Candidate[];
  sim: boolean;
  manual: boolean;
}) {
  const { board } = useDemo();
  const view = pick && assess(pick, sorted);
  const info = (r: WorkItem) => (
    <div className="mg-change">
      <a
        data-command-row
        href={"#merge/" + r.issue}
        className="mg-target"
        aria-current={row.issue === r.issue ? "true" : undefined}
      >
        {r.title}
        <span className="open-merge">
          {canRequest(board[r.issue].phase) ? "Review merge" : "View details"}{" "}
          <ChevronRight size={14} />
        </span>
      </a>
      <div>
        <RepoIcon repo={r.repo} />
        {r.repo} · <ID kind="pr" item={r} /> · <ID item={r} />
        {initial.some((i) => i.issue === r.issue) &&
          shownPriority(r.priority) && (
            <span className={"mg-pri mg-" + r.priority}>
              · {shownPriority(r.priority)}
            </span>
          )}
      </div>
    </div>
  );
  function state(r: WorkItem) {
    const p = board[r.issue].phase;
    const e = board[r.issue];
    if (automatic(e))
      return (
        <span className="mg-state" data-tone="mint">
          Auto-merge on{p !== "enabled" && <small>{labels[p]}</small>}
        </span>
      );
    return (
      <span
        className="mg-state"
        data-tone={
          p === "ready" || p === "merged"
            ? "mint"
            : [
                  "protected",
                  "restricted",
                  "hold",
                  "findings",
                  "changed",
                  "pushed",
                ].includes(p)
              ? "amber"
              : "blue"
        }
      >
        {labels[p]}
      </span>
    );
  }
  return (
    <div className="mg-list">
      {!!initial.length && (
        <>
          <div className="mg-section">
            <h2>{manual ? "Your order" : "Suggested order"}</h2>
            <span>{sim ? "Preview only" : "Heavier work first"}</span>
          </div>
          <div className="mg-row mg-label">
            <span>Pick</span>
            <span>Change</span>
            <span>Merge</span>
            <span>Waits</span>
            <span>{sim ? "If picked first" : "High-risk / total lines"}</span>
            <span />
          </div>
          {initial.map((r, i) => {
            const active = row.issue === r.issue;
            const riskMax = Math.max(1, ...initial.map((x) => x.churn));
            return (
              <div
                className={"mg-row mg-item" + (active ? " mg-on" : "")}
                key={r.issue}
              >
                <span className="mg-rank">{i + 1}</span>
                {info(r)}
                {state(r)}
                <span className="mg-holds">
                  {board[r.issue].phase === "merged" ? 0 : r.blocked.length}
                  <small> waiting</small>
                </span>
                <div className="mg-lines">
                  {sim && canRequest(board[r.issue].phase) ? (
                    active ? (
                      "First pick"
                    ) : view?.recheck.some((x) => x.issue === r.issue) ? (
                      "Would recheck"
                    ) : (
                      "Other target"
                    )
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
                        <i style={{ width: (100 * r.churn) / riskMax + "%" }} />
                        {r.sensitive !== null && (
                          <b
                            style={{
                              width: (100 * r.sensitive) / riskMax + "%",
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
        </>
      )}
      {tracking.length > 0 && (
        <section className="tracking">
          <div className="mg-section">
            <h2>Also tracking</h2>
            <span>
              {tracking.length}{" "}
              {tracking.length === 1 ? "pull request" : "pull requests"}
            </span>
          </div>
          {tracking.map((r) => (
            <div
              key={r.issue}
              className={"mg-item" + (row.issue === r.issue ? " mg-on" : "")}
            >
              {info(r)}
              {state(r)}
              <ChevronRight className="mg-arrow" size={16} />
            </div>
          ))}
        </section>
      )}
      {pick && <Reason first={sorted[0]} selected={pick} other={sorted[1]} />}
    </div>
  );
}
function Selection({
  row,
  pick,
  sim,
  initial,
  manual,
  order,
  setOrder,
}: Pick<PageProps, "order" | "setOrder"> & {
  row: WorkItem;
  pick?: Candidate;
  sim: boolean;
  initial: Candidate[];
  manual: boolean;
}) {
  const { board, scene } = useDemo();
  const offline = scene === "offline";
  const entry = board[row.issue];
  return (
    <div className="mg-picked">
      <div className="mg-over">
        <span>
          {pick
            ? pickLabel(
                sim,
                initial.find((i) => canRequest(board[i.issue].phase))?.issue ===
                  row.issue,
                manual,
              )
            : "Pull request"}
        </span>
        <span>
          {row.host} · <RepoIcon repo={row.repo} />
          {row.repo}
        </span>
      </div>
      <h2>{row.title}</h2>
      <div className="mg-id">
        <ID item={row} kind="pr" /> · <ID item={row} /> ·{" "}
        <code>{head(row, entry)}</code> → <code>main</code>
      </div>
      {!sim && <MergeControl key={row.issue} r={row} />}
      {pick && (
        <>
          {sim ? (
            <p className="mg-simulation" role="status">
              Preview only. Nothing will be sent.
            </p>
          ) : entry.phase === "ready" ? (
            <div className="mg-check">
              <ShieldCheck size={17} /> {pick.tests} checks passed{" "}
              <Check size={15} /> Reviewed <Check size={15} /> Clear
            </div>
          ) : null}
          <Risk pick={pick} />
          {!offline && (
            <div className="mg-actions">
              <a
                className="preview-link"
                href={"#merge/" + row.issue + (sim ? "" : "?preview=first")}
              >
                {sim ? (
                  <>
                    <RotateCcw size={15} /> Exit preview
                  </>
                ) : (
                  <>
                    <FlaskConical size={16} /> Preview first
                  </>
                )}
              </a>
              {sim && initial[0]?.issue !== row.issue && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => setOrder(reordered(order, row.issue))}
                >
                  <ArrowUpToLine size={16} /> Move first
                </button>
              )}
              {sim && manual && initial[0]?.issue === row.issue && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => setOrder(proof.map((r) => r.issue))}
                >
                  Reset
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
export default function Merge({
  items,
  scope,
  selected,
  order,
  setOrder,
}: PageProps) {
  const { board, scene } = useDemo();
  const offline = scene === "offline";
  const preview =
    typeof location !== "undefined" &&
    new URLSearchParams(location.hash.split("?")[1]).get("preview") === "first"
      ? selected
      : undefined;
  const [snapshot] = useState(board);
  const detail = useRef<HTMLElement>(null);
  useEffect(() => {
    if (
      document.activeElement?.matches("[data-command-row]:focus-visible") &&
      document.activeElement.getClientRects().length
    )
      return;
    if (selected && document.activeElement !== document.body)
      detail.current?.focus({ preventScroll: true });
  }, [selected, preview]);
  const all = candidates(items)
    .filter((r) => canRequest(board[r.issue].phase))
    .sort(rank);
  const inScope = (r: WorkItem) => scope === "All" || r.host === scope;
  const sorted = all.filter(inScope);
  const verified = sorted.filter((r) => board[r.issue].phase === "ready");
  // Reserve the original slots while results arrive. Re-rank on the next visit.
  const initial = proof
    .filter((r) => inScope(r) && canRequest(snapshot[r.issue].phase))
    .sort((a, b) => order.indexOf(a.issue) - order.indexOf(b.issue));
  const tracking = pulls
    .filter((r) => inScope(r) && !initial.some((i) => i.issue === r.issue))
    .sort(
      (a, b) =>
        Number(!!snapshot[b.issue].auto) - Number(!!snapshot[a.issue].auto),
    );
  const rows = [...initial, ...tracking];
  const row = rows.find((r) => r.issue === selected) ?? rows[0];
  if (scene === "empty" || !row)
    return (
      <div className="mg">
        <Picker />
        <h1>Nothing to merge</h1>
        <p className="mg-lead">
          No pull requests are ready. Follow their progress in{" "}
          <a href="#work">Work</a>.
        </p>
      </div>
    );
  const pick = all.find((p) => p.issue === row.issue);

  const sim = preview === row.issue && !!pick && !offline;

  const manual = initial[0]?.issue !== initial.slice().sort(rank)[0]?.issue;
  return (
    <div className={"mg" + (row.issue === selected ? " mg-detail-open" : "")}>
      <Picker />
      <div className="mg-top">
        <div>
          <h1>
            Ready to merge <span>{verified.length}</span>
          </h1>
          <p className="mg-lead">
            Open a pull request to review the commit and request a merge.
          </p>
        </div>
      </div>
      <div className="mg-grid">
        <MergeList
          initial={initial}
          tracking={tracking}
          row={row}
          pick={pick}
          sorted={sorted}
          sim={sim}
          manual={manual}
        />
        <aside
          ref={detail}
          tabIndex={-1}
          aria-label={row.title}
          className="mg-side"
        >
          <a className="mg-return" href="#merge">
            ← All pull requests
          </a>
          <Selection
            row={row}
            pick={pick}
            sim={sim}
            initial={initial}
            manual={manual}
            order={order}
            setOrder={setOrder}
          />
          {pick && <Impact selected={pick} all={all} sim={sim} />}
        </aside>
      </div>
    </div>
  );
}
