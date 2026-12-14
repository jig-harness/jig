import { HostStamp } from "./host-stamp.tsx";
import { ItemTitle, RepoLink } from "./pr.tsx";
import { LinkedDetail, WorkLead } from "./work.tsx";
/**
 * The log's rows. TanStack Table holds the columns and which rows are open;
 * TanStack Virtual keeps only what is near the window in the document, measuring
 * each row, so thousands of rows stay smooth.
 */
import {
  createColumnHelper,
  type Row,
  rowExpandingFeature,
  tableFeatures,
  useTable,
} from "@tanstack/react-table";
import { useWindowVirtualizer } from "@tanstack/react-virtual";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { LogRow } from "../../plugin/dispatch/lib/log.ts";
import { askLineOf } from "./cards.ts";
import { CopyButton } from "./copy.tsx";
import { DecisionText } from "./decision-text.tsx";
import { Evidence, StageHint } from "./fold.tsx";
import { cardAttrs } from "./keys.ts";
import type { Forges } from "./links.ts";
import { type RowClock, rowView, type RowView } from "./log-view.ts";
import { Disc, useTapToggle } from "./gutter.tsx";
import { StageChip } from "./icon-word.tsx";
import { Mark } from "./marks.tsx";
import { stageMeaning } from "./status.ts";

const PAGE = 25;

/** A row's height before it is measured: below this width its cells wrap onto more lines. */
const WIDE_FROM_PX = 900;
const WIDE_ROW_PX = 54;
const NARROW_ROW_PX = 127;

const features = tableFeatures({ rowExpandingFeature });
const helper = createColumnHelper<typeof features, RowView>();

const columns = helper.columns([
  helper.display({
    id: "time",
    cell: ({ row }) => <span className="cell-time m">{row.original.time}</span>,
  }),
  helper.display({
    id: "class",
    cell: ({ row }) => (
      <span className="cell-cls">
        <Mark role={row.original.role} /> {row.original.label}
      </span>
    ),
  }),
  helper.display({
    id: "target",
    cell: ({ row }) => (
      <span className="cell-tgt">
        <WorkLead
          repo={row.original.repo}
          target={row.original.target}
          url={row.original.url}
          title={row.original.title}
          links={row.original.links}
        />
        <RepoLink repo={row.original.repo} url={row.original.url} />
        <HostStamp host={row.original.host} />
        <StageChip
          stage={row.original.stage}
          title={stageMeaning(row.original.stage)}
        />
        <ItemTitle title={row.original.title} />
      </span>
    ),
  }),
  helper.display({
    id: "account",
    cell: ({ row }) => (
      <span className="cell-acct m">{row.original.account}</span>
    ),
  }),
  helper.display({
    id: "length",
    cell: ({ row }) => (
      <span className="cell-len m">{row.original.length}</span>
    ),
  }),
  helper.display({
    id: "reason",
    cell: ({ row }) => <span className="cell-why">{row.original.reason}</span>,
  }),
  helper.display({
    id: "run",
    cell: ({ row }) =>
      row.original.run === null ? null : (
        <span className="cell-run">{row.original.run.line}</span>
      ),
  }),
]);

/** Opens a piece of work's page of runs: the log filtered to its target. */
export type OpenWork = (repo: string, target: string) => void;

function RowBody({ view, onWork }: { view: RowView; onWork: OpenWork | null }) {
  return (
    <div className="rowBody">
      <StageHint stage={view.stage} />
      <DecisionText source={view.reason} lines />
      <div className="copyRow">
        <CopyButton
          text={view.reason}
          idle="Copy reason"
          aria={`Copy the reason for ${view.target}`}
        />
      </div>
      <Evidence rows={view.evidence} />
      {view.target === "" || view.repo === "host" ? null : (
        <LinkedDetail
          repo={view.repo}
          target={view.target}
          links={view.links}
        />
      )}
      {view.noLink === null &&
      (onWork === null || view.target === "") ? null : (
        <div className="goto">
          {view.noLink === null ? null : (
            <span className="noLink">{view.noLink}</span>
          )}
          {onWork === null || view.target === "" ? null : (
            <button
              className="fbtn"
              type="button"
              onClick={() => onWork(view.repo, view.target)}
            >
              All runs of {view.target}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** One log row as a card on the gutter: the chevron at its left, or a tap anywhere on it that is not a link or a button. */
function LogRowCard({
  row,
  index,
  offset,
  measure,
  cells,
  onWork,
}: {
  row: Row<typeof features, RowView>;
  onWork: OpenWork | null;
  index: number;
  offset: number;
  measure: (element: HTMLElement | null) => void;
  cells: ReactNode;
}) {
  const open = row.getIsExpanded();
  const toggle = () => row.toggleExpanded();
  const tap = useTapToggle(toggle);
  const id = `log-row-${index}`;
  return (
    <div
      className={open ? "row card open opens" : "row card opens"}
      {...cardAttrs({
        key: `log ${row.id}`,
        target: row.original.target,
        url: row.original.url,
        commandLabel: "jig ask line",
        command:
          row.original.target === ""
            ? null
            : askLineOf(
                row.original.stage,
                row.original.repo,
                row.original.target,
              ),
      })}
      data-index={index}
      ref={measure}
      style={{ transform: `translateY(${offset}px)` }}
      {...tap}
    >
      <div className="gutter">
        <Disc
          open={open}
          label={`Details for ${row.original.target || row.original.label}`}
          controls={id}
          onToggle={toggle}
          card
        />
        {open ? <span className="spine" aria-hidden="true" /> : null}
      </div>
      <div className="cbody">
        <div className="rowSum">{cells}</div>
        {open ? (
          <div className="detail" id={id} data-no-toggle="">
            <RowBody view={row.original} onWork={onWork} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** Where the list starts in the document, kept current as what stands above it changes height. */
function useListTop(): [React.RefObject<HTMLDivElement | null>, number] {
  const list = useRef<HTMLDivElement | null>(null);
  const [top, setTop] = useState(0);
  useEffect(() => {
    const measure = () => {
      const element = list.current;
      if (element !== null)
        setTop(element.getBoundingClientRect().top + window.scrollY);
    };
    measure();
    const watcher = new ResizeObserver(measure);
    watcher.observe(document.body);
    return () => watcher.disconnect();
  }, []);
  return [list, top];
}

export function LogTable({
  rows,
  rowClock,
  forges,
  onWork,
}: {
  rows: LogRow[];
  rowClock: RowClock;
  forges: Forges;
  /** Opens a row's work; `null` while the page cannot ask the host. */
  onWork: OpenWork | null;
}) {
  const [limit, setLimit] = useState(PAGE);
  const data = useMemo(
    () => rows.map((r) => rowView(r, rowClock, forges)),
    [rows, rowClock, forges],
  );
  const table = useTable({
    features,
    columns,
    data,
    getRowId: (row) => row.key,
    getRowCanExpand: () => true,
    autoResetExpanded: false,
  });
  const all = table.getRowModel().rows;
  const shown = all.slice(0, limit);
  const [list, top] = useListTop();
  const virtual = useWindowVirtualizer({
    count: shown.length,
    estimateSize: () =>
      document.documentElement.clientWidth >= WIDE_FROM_PX
        ? WIDE_ROW_PX
        : NARROW_ROW_PX,
    overscan: 6,
    scrollMargin: top,
    getItemKey: (index) => shown[index]?.id ?? index,
    // A row's real height, not rounded: rounded heights would drift down a long list.
    measureElement: (element) => element.getBoundingClientRect().height,
  });
  const renderRow = (
    row: Row<typeof features, RowView>,
    index: number,
    start: number,
  ) => (
    <LogRowCard
      key={row.id}
      row={row}
      onWork={onWork}
      index={index}
      offset={Math.round(start - top)}
      measure={virtual.measureElement}
      cells={row
        .getAllCells()
        .map((cell) => <table.FlexRender cell={cell} key={cell.id} />)}
    />
  );
  return (
    <>
      <div
        className="rows"
        ref={list}
        style={{ height: virtual.getTotalSize() }}
      >
        {virtual.getVirtualItems().map((item) => {
          const row = shown[item.index];
          return row === undefined
            ? null
            : renderRow(row, item.index, item.start);
        })}
      </div>
      {all.length > shown.length ? (
        <div className="moreRow">
          <button
            className="moreBtn deskToo"
            type="button"
            onClick={() => setLimit(limit + PAGE)}
          >
            Show 25 more
          </button>
          <button
            className="moreBtn deskToo"
            type="button"
            onClick={() => setLimit(all.length)}
          >
            Show all {all.length}
          </button>
        </div>
      ) : null}
    </>
  );
}
