/**
 * Shared Relay record-link component wired to the real forge and tracker link
 * resolvers (`links.ts`). Renders an external link when a safe `http:`/`https:`
 * URL resolves, and a clean plain identifier whenever no link is available.
 */
import { type ComponentProps, useContext, useMemo } from "react";
import {
  type Forges,
  forgesOf,
  resolveItemLink,
  resolvePrLink,
} from "./links.ts";
import { StandingSource } from "./pr.tsx";
import { withParam } from "./search.ts";

/** A shareable Relay detail address that keeps the page's state on ordinary clicks. */
export function RelayDetailLink({
  view,
  selected,
  ...props
}: Omit<ComponentProps<"a">, "href" | "onClick"> & {
  view: "work" | "merge" | "inbox";
  selected?: string;
}) {
  const hash = `#${view}${selected === undefined ? "" : `/${encodeURIComponent(selected)}`}`;
  const search = typeof location === "undefined" ? "" : location.search;
  return (
    <a
      {...props}
      href={`${withParam(search, "view", view)}${hash}`}
      onClick={(event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
          return;
        event.preventDefault();
        location.hash = hash;
      }}
    />
  );
}

export interface WorkRecordLinkProps {
  repo: string;
  kind: "pr" | "issue";
  /** Pull request number (or `PR #12`) or tracker item key (`#245`, `ENG-42`). */
  identifier: string | number | null | undefined;
  /** Explicit URL from the snapshot record, when present. */
  url?: string | null | undefined;
  /** Optional precomputed `Forges` map; falls back to `StandingSource`. */
  forges?: Forges | null | undefined;
  /** Compact label without `PR ` prefix when true. */
  short?: boolean;
  className?: string;
}

function formatIdentifier(
  kind: "pr" | "issue",
  identifier: string | number,
  short: boolean,
): { target: string; label: string } {
  if (kind === "pr") {
    const digits = String(identifier)
      .replace(/^PR\s*/i, "")
      .replace(/^#/, "");
    return {
      target: digits,
      label: short ? `#${digits}` : `PR #${digits}`,
    };
  }
  const key = String(identifier).trim();
  return {
    target: key,
    label: key,
  };
}

export function WorkRecordLink({
  repo,
  kind,
  identifier,
  url,
  forges,
  short = false,
  className = "",
}: WorkRecordLinkProps) {
  const { line } = useContext(StandingSource);
  const resolvedForges = useMemo(
    () => (forges !== undefined ? forges : forgesOf(line)),
    [forges, line],
  );
  if (identifier === null || identifier === undefined) return null;
  const raw = String(identifier).trim();
  if (raw === "") return null;
  const { target, label } = formatIdentifier(kind, raw, short);
  const href =
    kind === "pr"
      ? resolvePrLink(repo, target, url, resolvedForges)
      : resolveItemLink(repo, target, url, resolvedForges);
  const classes = `record-id${className ? ` ${className}` : ""}`;
  if (href === null) {
    return <span className={`${classes} record-id-plain`}>{label}</span>;
  }
  return (
    <a
      className={classes}
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      onClick={(event) => event.stopPropagation()}
    >
      {label}
    </a>
  );
}
