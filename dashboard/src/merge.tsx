/**
 * Merge: Ready to merge's three lanes, merge now first, each card with the
 * command a person copies, and the flash every other view shows while merge
 * now holds a pull request.
 */
import {
  ArrowDownWideNarrow,
  ArrowUpToLine,
  FlaskConical,
  GitMerge,
  MoveRight,
  RotateCcw,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { LineSnapshot } from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { cardAttrs } from "./keys.ts";
import { mergeCard } from "./cards.ts";
import { CopyButton } from "./copy.tsx";
import { BoardCardLead, BoardStatus } from "./board-status.tsx";
import { PanelHelp } from "./fold.tsx";
import { GutterCard } from "./gutter.tsx";
import { HostStamp } from "./host-stamp.tsx";
import { Glyph } from "./icon-word.tsx";
import { iconOf, LANE_ICONS } from "./icons.ts";
import { readKept, writeKept } from "./kept.ts";
import {
  type MergeCandidate,
  mergeKey,
  type MergeRecheck,
} from "./merge-ranking.ts";
import {
  boardNotes,
  type FlashView,
  flashOf,
  keepDismissed,
  type MergeCardView,
  mergeCardView,
  mergeImpact,
  mergeLanes,
} from "./merge-view.ts";
import { Observation, Revision } from "./pr.tsx";
import { RelayDetailLink, WorkRecordLink } from "./relay-links.tsx";
import { relaySelection } from "./search.ts";
import { LinkedDetail } from "./work.tsx";
import { EvidenceGaps } from "./work-rounds.tsx";
import type { Clock } from "./view.ts";

/** The Ready conditions checklist folded inside both Merge and Needs-you board cards. */
export function ReadyConditions({
  conditions,
}: {
  conditions: MergeCardView["conditions"];
}) {
  return (
    <>
      <h3 className="sm">Ready conditions</h3>
      <ul className="mConds sm">
        {conditions.map((c) => (
          <li key={c.name}>
            <span className="m" aria-hidden="true">
              {c.met === true ? "✓" : c.met === false ? "✗" : "?"}
            </span>{" "}
            <b>{c.name}</b>
            {c.met === null ? " (not read)" : c.met ? "" : " (not met)"}:{" "}
            {c.fact}
          </li>
        ))}
      </ul>
    </>
  );
}

function MergeItem({ card, clock }: { card: MergeCardView; clock: Clock }) {
  const info = mergeCard(card);
  return (
    <GutterCard
      className="need mCard"
      attrs={cardAttrs(info)}
      label={`Ready conditions for ${card.target}`}
      face={
        <>
          <BoardCardLead
            repo={card.repo}
            target={card.target}
            url={card.url}
            title={card.title}
            links={card.links}
            age={`ready ${card.age}`}
            action={card.act}
            host={card.host}
          />
          <q className="sm mTitle">{card.title}</q>
          <p className="sm mut">{card.says}</p>
          {card.route === null && !card.held ? null : (
            <p className="sm mut">
              {[
                card.route,
                card.held
                  ? "Held by a person: the dispatcher stands down, and the merge is still yours"
                  : null,
              ]
                .filter((t) => t !== null)
                .join(" · ")}
            </p>
          )}
          <BoardStatus failing={card.failing} unblocks={card.unblocks} />
          <div className="goto">
            <span className="m sm mCommand">{card.command}</span>
            <CopyButton
              text={card.command}
              idle={
                card.merges
                  ? "Copy merge command"
                  : "Copy PR inspection command"
              }
              aria={`Copy the ${info.commandLabel} for ${card.target}`}
            />
            {card.withheld === null ? null : (
              <span className="noLink">
                Merge command withheld: {card.withheld} does not pass its form.
              </span>
            )}
          </div>
        </>
      }
      detail={
        <>
          <ReviewProof
            head={card.head}
            evidence={card.evidence}
            clock={clock}
          />
          <ReadyConditions conditions={card.conditions} />
          <LinkedDetail
            repo={card.repo}
            target={card.target}
            links={card.links}
          />
        </>
      }
    />
  );
}

function ReviewProof({
  head,
  evidence,
  clock,
}: {
  head: string;
  evidence: MergeCardView["evidence"];
  clock: Clock;
}) {
  const bound = evidence?.head === head ? evidence : undefined;
  return (
    <dl className="relayProof">
      <dt>Head</dt>
      <dd>
        <Revision head={head} />
      </dd>
      <dt>Base branch</dt>
      <dd>{bound?.baseBranch ?? "Unknown"}</dd>
      <dt>Base revision</dt>
      <dd>
        <Revision head={bound?.baseHead} />
      </dd>
      <dt>Freshness</dt>
      <dd>
        <Observation at={bound?.observedAt} clock={clock} />
      </dd>
    </dl>
  );
}

function CandidateIds({ pick }: { pick: MergeCandidate }) {
  const { ready } = pick;
  const issue = ready.links?.items[0];
  return (
    <span className="relayRecordIds">
      <WorkRecordLink
        repo={ready.repo}
        kind="pr"
        identifier={ready.pr}
        url={ready.url}
      />
      {issue && (
        <WorkRecordLink
          repo={ready.repo}
          kind="issue"
          identifier={issue.key}
          url={issue.url}
        />
      )}
    </span>
  );
}

function RankedRow({
  pick,
  position,
  selected,
  outcome,
  largest,
  clock,
}: {
  pick: MergeCandidate;
  position: number;
  selected: boolean;
  outcome: string | null;
  largest: number;
  clock: Clock;
}) {
  const { ready, evidence } = pick;
  const card = mergeCardView(ready, clock.nowMs);
  const changed = evidence.totalChangedLines;
  const risk = evidence.highRiskChangedLines;
  return (
    <li>
      <GutterCard
        className={`mCard relayRankedCard${selected ? " relaySelected" : ""}`}
        attrs={cardAttrs(mergeCard(card))}
        label={`Ready conditions for PR #${ready.pr}`}
        face={
          <div className="relayRankedRow">
            <span className="relayRank">{position}</span>
            <div className="relayMergeName">
              <RelayDetailLink
                view="merge"
                selected={pick.key}
                className="relayMergeTitle"
                aria-current={selected ? "true" : undefined}
              >
                {ready.title}
              </RelayDetailLink>
              <div className="relayRowMeta">
                <span>
                  {ready.repo}
                  {card.host && ` · ${card.host}`}
                </span>
                <CandidateIds pick={pick} />
              </div>
            </div>
            <span
              className="relayPriority"
              data-priority={evidence.issuePriority}
            >
              {evidence.issuePriority}
            </span>
            <span className="relayHoldCount">
              {evidence.dependencyHoldsReleased.length}
              <small> waiting</small>
            </span>
            <div className="relayRankedLines">
              {outcome ? (
                <span
                  className={
                    outcome === "Recheck needed" ? "relayWarn" : "relayGood"
                  }
                >
                  {outcome}
                </span>
              ) : (
                <>
                  <span>
                    {risk ?? "?"} / {changed ?? "?"}
                    <small> risk / total</small>
                  </span>
                  {changed !== null && (
                    <div className="relaySizeBar" aria-hidden="true">
                      <i style={{ width: `${(100 * changed) / largest}%` }} />
                      {risk !== null && (
                        <i style={{ width: `${(100 * risk) / largest}%` }} />
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        }
        detail={<ReadyConditions conditions={card.conditions} />}
      />
    </li>
  );
}

function MergeImpact({
  pick,
  impact,
  preview,
}: {
  pick: MergeCandidate;
  impact: ReturnType<typeof mergeImpact>;
  preview: boolean;
}) {
  const holds = pick.evidence.dependencyHoldsReleased;
  return (
    <section className="relayMergeImpact" aria-label="Merge impact">
      <div className="relayImpactTotals">
        <GitMerge size={25} aria-hidden="true" />
        <span>
          <b>{holds.length}</b>{" "}
          {preview
            ? holds.length === 1
              ? "Dependency wait ended"
              : "Dependency waits ended"
            : holds.length === 1
              ? "Pickup waiting"
              : "Pickups waiting"}
        </span>
        <span>
          <b>{impact.recheck.length}</b>{" "}
          {preview ? "Awaiting recheck" : "PRs to recheck"}
        </span>
      </div>
      <h3>
        {preview
          ? "Dependency holds released in preview"
          : "Waiting for this merge"}
      </h3>
      {holds.length === 0 ? (
        <p>No confirmed pickup dependencies.</p>
      ) : (
        <ul className="relayImpactList">
          {holds.map((hold) => (
            <li key={`${hold.repo} ${hold.item}`}>
              <WorkRecordLink
                repo={hold.repo}
                identifier={hold.item}
                kind="issue"
                url={hold.url}
              />{" "}
              {hold.title}
            </li>
          ))}
        </ul>
      )}
      <p className="relayMuted">
        Pickup still depends on other eligibility checks after a dependency hold
        ends.
      </p>
      <h3>Recheck after merge</h3>
      <p>
        Every other pull request targeting <b>{pick.ready.repo}</b> on{" "}
        <code>{pick.evidence.baseBranch}</code> needs fresh checks after this
        merge.
      </p>
      <ul className="relayImpactList">
        {impact.recheck.map((row) => (
          <li key={row.pr}>
            <WorkRecordLink
              repo={row.repo}
              identifier={row.pr}
              kind="pr"
              url={row.url}
            />{" "}
            {row.title}
          </li>
        ))}
      </ul>
      <h3>Shared files to recheck</h3>
      {impact.sharedFiles.length === 0 ? (
        <p>No shared files reported.</p>
      ) : (
        <ul className="relayImpactList">
          {impact.sharedFiles.map(({ ready, files }) => (
            <li key={ready.pr}>
              <WorkRecordLink
                repo={ready.repo}
                identifier={ready.pr}
                kind="pr"
                url={ready.url}
              />{" "}
              <code>{files.join(", ")}</code>
            </li>
          ))}
        </ul>
      )}
      <p className="relayMuted">
        Only fresh forge checks can confirm a conflict.
      </p>
    </section>
  );
}

function pickLabel(preview: boolean, first: boolean, moved: boolean): string {
  if (preview) return "Simulated outcome";
  if (!first) return "Alternative pick";
  return moved ? "Your first pick" : "Recommended first";
}

function MergeRisk({ evidence }: { evidence: MergeCandidate["evidence"] }) {
  const areas = evidence.changeAreas?.filter((area) => area.highRisk) ?? [];
  return (
    <details className="relayEvidenceFold">
      <summary>
        {evidence.highRiskChangedLines ?? "?"} high-risk lines of{" "}
        {evidence.totalChangedLines ?? "?"} changed
      </summary>
      <p>
        {areas.length > 0
          ? areas.map((area) => area.area).join(", ")
          : "No high-risk areas reported."}
      </p>
      <p>Each changed file counts once.</p>
      <EvidenceGaps gaps={evidence.gaps ?? []} />
    </details>
  );
}

function MergeDetailActions({
  preview,
  togglePreview,
  first,
  moveFirst,
}: {
  preview: boolean;
  togglePreview: () => void;
  first: boolean;
  moveFirst: () => void;
}) {
  return (
    <div className="relayMergeActions">
      <button
        type="button"
        className="relayPrimaryAction"
        onClick={togglePreview}
      >
        {preview ? "Exit preview" : "Preview first"}
        {preview ? (
          <RotateCcw size={15} aria-hidden="true" />
        ) : (
          <MoveRight size={17} aria-hidden="true" />
        )}
      </button>
      {!first && (
        <button type="button" onClick={moveFirst}>
          <ArrowUpToLine size={16} aria-hidden="true" /> Move first
        </button>
      )}
    </div>
  );
}

function MergeDetail({
  pick,
  impact,
  clock,
  preview,
  setPreview,
  first,
  moved,
  moveFirst,
  opened,
}: {
  pick: MergeCandidate;
  impact: ReturnType<typeof mergeImpact>;
  clock: Clock;
  preview: boolean;
  setPreview: (preview: boolean) => void;
  first: boolean;
  moved: boolean;
  moveFirst: () => void;
  opened: boolean;
}) {
  const { ready, evidence } = pick;
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (opened && matchMedia("(max-width: 899px)").matches)
      heading.current?.focus();
  }, [opened]);
  return (
    <aside className="relayDetail relayMergeDetail" aria-label="Merge details">
      <RelayDetailLink view="merge" className="relayBack">
        ← All ready changes
      </RelayDetailLink>
      <div className="relayDetailMeta">
        <span>{pickLabel(preview, first, moved)}</span>
        <CandidateIds pick={pick} />
      </div>
      <h2 tabIndex={-1} ref={heading}>
        {ready.title}
      </h2>
      <p>{ready.says}</p>
      <ReviewProof head={ready.head} evidence={evidence} clock={clock} />
      <MergeRisk evidence={evidence} />
      <details className="relayEvidenceFold">
        <summary>Ready conditions</summary>
        <ReadyConditions conditions={ready.conditions} />
      </details>
      <MergeDetailActions
        preview={preview}
        togglePreview={() => setPreview(!preview)}
        first={first}
        moveFirst={moveFirst}
      />
      <MergeImpact pick={pick} impact={impact} preview={preview} />
      {ready.command && (
        <div className="relayMergeCommand">
          <p className="relayMuted">
            Ranking grants no authority to merge. The command is pinned to this
            head.
          </p>
          <code className="mCommand">{ready.command}</code>
          <CopyButton
            text={ready.command}
            idle="Copy merge command"
            aria={`Copy the merge command for PR #${ready.pr}`}
          />
        </div>
      )}
    </aside>
  );
}

function MergeHeading({
  hasRanked,
  reset,
}: {
  hasRanked: boolean;
  reset: (() => void) | null;
}) {
  return (
    <div className="relayViewHead">
      <div>
        <h1 id="h-merge" tabIndex={-1}>
          Ready to merge
        </h1>
        {hasRanked && (
          <p>
            Pick a change to see what it releases and which pull requests need
            fresh checks.
          </p>
        )}
      </div>
      <div className="relayMergeTools">
        {reset && (
          <button type="button" onClick={reset}>
            <RotateCcw size={15} aria-hidden="true" /> Reset
          </button>
        )}
      </div>
      <PanelHelp panel="Ready to merge">
        Converged pull requests, grouped by the next act they ask. Only merge
        now is safe to merge: its command is pinned to the head the drive
        verified, so a newer head refuses it. Approve first waits on an
        approval; update next on an up-to-date branch.
      </PanelHelp>
    </div>
  );
}

function previewOutcome(
  candidate: MergeCandidate,
  pick: MergeCandidate | undefined,
  recheck: ReadonlySet<string>,
  preview: boolean,
) {
  if (!preview) return null;
  if (candidate === pick) return "Merged in preview";
  return recheck.has(candidate.key) ? "Recheck needed" : "Still ready";
}

function MergeOrder({
  order,
  pick,
  impact,
  preview,
  moved,
  clock,
}: {
  order: readonly MergeCandidate[];
  pick: MergeCandidate | undefined;
  impact: ReturnType<typeof mergeImpact> | null;
  preview: boolean;
  moved: boolean;
  clock: Clock;
}) {
  const recheck = new Set(impact?.recheck.map((r) => mergeKey(r.repo, r.pr)));
  const largest = Math.max(
    1,
    ...order.map((row) => row.evidence.totalChangedLines ?? 0),
  );
  return (
    <div className="relayMergeList">
      <div className="relayMergeOrderHeading">
        <h2>{moved ? "Your order" : "Suggested order"}</h2>
        <span>
          {preview ? (
            <>
              <FlaskConical size={16} aria-hidden="true" /> Previewing one merge
            </>
          ) : (
            "Heavier work first"
          )}
        </span>
      </div>
      <div className="relayRankedRow relayColumns" aria-hidden="true">
        <span>Pick</span>
        <span>Change</span>
        <span>Priority</span>
        <span>Waits</span>
        <span>{preview ? "After preview" : "High-risk / total lines"}</span>
      </div>
      <ol className="relayRows relayMergeOrder" aria-label="Merge order">
        {order.map((candidate, i) => (
          <RankedRow
            key={candidate.key}
            pick={candidate}
            position={i + 1}
            selected={candidate === pick}
            outcome={previewOutcome(candidate, pick, recheck, preview)}
            largest={largest}
            clock={clock}
          />
        ))}
      </ol>
      <details className="relayOrderHelp">
        <summary>
          <ArrowDownWideNarrow size={17} aria-hidden="true" /> How the order
          works
        </summary>
        <p>
          Issue priority comes first, then confirmed pickup dependencies,
          high-risk lines, total changed lines and longest time ready. Unknown
          values come last. Repository, issue and pull request settle ties.
        </p>
      </details>
    </div>
  );
}

function OtherMergeLanes({
  lanes,
  notes,
  clock,
}: {
  lanes: ReturnType<typeof mergeLanes>;
  notes: string[];
  clock: Clock;
}) {
  return (
    <>
      <div className="needList all relayOtherLanes">
        {lanes.map((lane, i) => (
          <div className="mLane" key={lane.lane}>
            <div className={`groupHead groupWord${i === 0 ? " first" : ""}`}>
              <span className="headWord">
                <Glyph of={iconOf(LANE_ICONS, lane.lane)} size={16} />
                {lane.title} · {lane.cards.length}
              </span>
            </div>
            <p className="sm mut gnote">{lane.note}</p>
            {lane.cards.map((card) => (
              <MergeItem card={card} clock={clock} key={card.rowKey} />
            ))}
          </div>
        ))}
      </div>
      {notes.length === 0 ? null : (
        <ul className="sm mut mNotes">
          {notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      )}
    </>
  );
}

function MergeRecheckSection({
  rows,
  clock,
}: {
  rows: readonly MergeRecheck[];
  clock: Clock;
}) {
  if (rows.length === 0) return null;
  return (
    <section
      className="panel relayMergeRecheck"
      aria-labelledby="relay-merge-recheck-heading"
    >
      <h2 id="relay-merge-recheck-heading">Recheck before merging</h2>
      {rows.map(({ ready, reason }) => (
        <RecheckCard
          key={mergeCardView(ready, clock.nowMs).rowKey}
          row={ready}
          reason={reason}
          clock={clock}
        />
      ))}
    </section>
  );
}

function RecheckCard({
  row,
  reason,
  clock,
}: {
  row: MergeRecheck["ready"];
  reason: string;
  clock: Clock;
}) {
  const { rowKey, target, repo, url, title, host, head, evidence } =
    mergeCardView(row, clock.nowMs);
  return (
    <GutterCard
      className="need relayRecheckCard"
      attrs={cardAttrs({
        key: `recheck ${rowKey}`,
        target,
        repo,
        url,
        command: null,
      })}
      label={`Reported head and base for ${target}`}
      face={
        <>
          <div className="relayRowMeta">
            <WorkRecordLink
              repo={repo}
              identifier={target}
              kind="pr"
              url={url}
            />
            <span>{repo}</span>
            <HostStamp host={host} />
          </div>
          <p>{title}</p>
          <p className="relayWarn">{reason}</p>
        </>
      }
      detail={<ReviewProof head={head} evidence={evidence} clock={clock} />}
    />
  );
}

function unrankedMergeLanes(
  line: LineSnapshot | null,
  order: readonly MergeCandidate[],
  clock: Clock,
) {
  if (line === null) return [];
  const keys = new Set(order.map((pick) => pick.key));
  const ready = (line.ready ?? []).filter(
    (row) => row.lane !== "merge-now" || !keys.has(mergeKey(row.repo, row.pr)),
  );
  return mergeLanes({ ...line, ready }, clock.nowMs);
}

function useMergePreview(pick: MergeCandidate | undefined) {
  const proofKey =
    pick &&
    JSON.stringify([
      pick.key,
      pick.ready.head,
      pick.evidence.baseBranch,
      pick.evidence.baseHead,
    ]);
  const [preview, setPreview] = useState(false);
  const [previousProof, setPreviousProof] = useState(proofKey);
  if (proofKey !== previousProof) {
    setPreviousProof(proofKey);
    setPreview(false);
  }
  return { preview, setPreview };
}

function MergeEmpty({ read, shown }: { read: boolean; shown: boolean }) {
  if (shown) return null;
  return (
    <p className="emptyLine">
      {read
        ? "Nothing is ready to merge. A converged pull request appears here once the board read places it."
        : "Nothing to merge: no tick has read the forge."}
    </p>
  );
}

export function MergePanel({
  line,
  mergeLine,
  clock,
  order,
  rechecks,
  source,
  selected,
  invalidDetail,
  moved,
  moveFirst,
  resetOrder,
}: {
  line: LineSnapshot | null;
  mergeLine: LineSnapshot | null;
  clock: Clock;
  order: readonly MergeCandidate[];
  rechecks: readonly MergeRecheck[];
  source: LineSnapshot | null;
  selected: string | null;
  invalidDetail: boolean;
  moved: boolean;
  moveFirst: (key: string) => void;
  resetOrder: () => void;
}) {
  const lanes = unrankedMergeLanes(mergeLine, order, clock);
  const notes = boardNotes(line);
  const { item: pick, opened } = relaySelection(
    order,
    selected,
    (row) => row.key,
    invalidDetail,
  );
  const { preview, setPreview } = useMergePreview(pick);
  const impact = pick ? mergeImpact(line, pick, source) : null;
  const hasRanked = order.length > 0;
  const hasRows = hasRanked || lanes.length > 0 || rechecks.length > 0;
  const reset = () => {
    resetOrder();
    setPreview(false);
  };
  return (
    <section
      className={`panel pMerge relayMerge${opened ? " relayDetailOpen" : ""}`}
      aria-labelledby="h-merge"
    >
      <MergeHeading
        hasRanked={hasRanked}
        reset={moved || preview ? reset : null}
      />
      {hasRanked && (
        <div className="relayDetailLayout">
          <MergeOrder
            order={order}
            pick={pick}
            impact={impact}
            clock={clock}
            preview={preview}
            moved={moved}
          />
          {pick && impact && (
            <MergeDetail
              key={pick.key}
              pick={pick}
              impact={impact}
              clock={clock}
              preview={preview}
              setPreview={setPreview}
              first={pick === order[0]}
              moved={moved}
              moveFirst={() => {
                moveFirst(pick.key);
                setPreview(false);
              }}
              opened={opened}
            />
          )}
        </div>
      )}
      <MergeEmpty read={line !== null} shown={hasRows} />
      <OtherMergeLanes lanes={lanes} notes={notes} clock={clock} />
      <MergeRecheckSection rows={rechecks} clock={clock} />
    </section>
  );
}

const DISMISSED = "merge-flash-dismissed";

function readDismissed(): Set<string> {
  const kept = readKept(DISMISSED);
  if (kept === null) return new Set();
  try {
    const parsed: unknown = JSON.parse(kept);
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((k): k is string => typeof k === "string")
        : [],
    );
  } catch (cause) {
    // A value this browser kept that no longer parses dismisses nothing.
    if (!(cause instanceof SyntaxError)) throw cause;
    return new Set();
  }
}

/** The flash's state: what it says now, and how to dismiss it until merge now holds a new head. */
export function useFlash(
  line: LineSnapshot | null,
): [FlashView | null, () => void] {
  const [dismissed, setDismissed] = useState(readDismissed);
  const flash = flashOf(line, dismissed);
  const dismiss = () => {
    if (flash === null) return;
    // Heads that left merge now stay dismissed while they come back unchanged, up to a bound;
    // the bound trims only heads no longer in merge now, so every current head is dismissed.
    const next = keepDismissed(dismissed, flash.keys);
    setDismissed(next);
    writeKept(DISMISSED, JSON.stringify([...next]));
  };
  return [flash, dismiss];
}

export function MergeFlash({
  flash,
  onGo,
  onDismiss,
  href,
}: {
  flash: FlashView;
  onGo: () => void;
  onDismiss: () => void;
  href: string;
}) {
  return (
    <section className="flash" role="status" aria-label="Safe to merge">
      <span className="mk r-working" aria-hidden="true">
        ✓
      </span>
      <p className="flashText">{flash.text}</p>
      <a
        className="flashGo"
        href={href}
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey) return;
          event.preventDefault();
          onGo();
        }}
      >
        Go to Merge <kbd>g</kbd> <kbd>m</kbd>
      </a>
      <button className="flashOff" type="button" onClick={onDismiss}>
        Dismiss
      </button>
    </section>
  );
}
