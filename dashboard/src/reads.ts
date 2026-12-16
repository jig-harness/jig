/**
 * How the page keeps its two reads current: every 60 s and on focus, whether or
 * not the browser believes it is online, keeping the last answer through
 * whatever fails. A refused token and a coded failure are not tried again early;
 * a connection that dropped is tried once more before the page says so.
 */
import { focusManager, QueryClient, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useSyncExternalStore } from "react";
import type {
  DashboardCapacity,
  RowsAnswer,
  StateAnswer,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import {
  answerOf,
  type ReadFailure,
  ReadRejected,
  readCapacity,
  readChanges,
  readRows,
  readState,
} from "./api.ts";
import { CHANGES_WAIT_MS, startChangesWatch } from "./changes-watch.ts";
import { ALL_HOSTS, type HostScope } from "./host-filter.ts";
import {
  answerReadInterval,
  answerWatchRevision,
  subscribeAnswerWatch,
} from "./send-watch.ts";
import { type LogFilter, rowsQuery } from "./search.ts";

/** How often the page reads, which the footer and the banner say. */
const READ_EVERY_MS = 60_000;

/** The default focus check only hears a hidden tab coming back; a laptop's window taking focus counts too. */
focusManager.setEventListener((handleFocus) => {
  const listener = () => handleFocus();
  window.addEventListener("focus", listener);
  document.addEventListener("visibilitychange", listener);
  return () => {
    window.removeEventListener("focus", listener);
    document.removeEventListener("visibilitychange", listener);
  };
});

function failureOf(error: Error | null): ReadFailure | null {
  if (error === null) return null;
  return error instanceof ReadRejected
    ? error.failure
    : { kind: "failed", code: "defect", reason: error.message };
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      networkMode: "always",
      refetchInterval: READ_EVERY_MS,
      refetchIntervalInBackground: false,
      refetchOnWindowFocus: true,
      staleTime: 0,
      retry: (count, error) => failureOf(error)?.kind === "gone" && count < 1,
      retryDelay: 1000,
    },
  },
});

/** A read as the page uses it: its last answer, and what failed since. */
export interface Read<T> {
  data: T | null;
  failure: ReadFailure | null;
}

export interface StateRead {
  answer: StateAnswer;
  /** This device's running clock when the answer arrived. */
  readAtMono: number;
}

/** The newest tick's line and the server's facts. */
export function useStateRead(token: string): Read<StateRead> {
  useSyncExternalStore(
    subscribeAnswerWatch,
    answerWatchRevision,
    answerWatchRevision,
  );
  const query = useQuery<StateRead>({
    queryKey: ["state"],
    refetchInterval: (q) =>
      answerReadInterval(q.state.data?.answer.line ?? null),
    queryFn: async ({ signal }): Promise<StateRead> => ({
      answer: answerOf(await readState(token, signal)),
      readAtMono: performance.now(),
    }),
  });
  const cursor = query.data?.answer.cursor;
  useEffect(() => {
    if (!cursor) return;
    return startChangesWatch({
      cursor,
      waitMs: CHANGES_WAIT_MS,
      readChanges: (since, waitMs, signal) =>
        readChanges(token, since, waitMs, signal),
      onChange: async () => {
        await queryClient.refetchQueries({ queryKey: ["state"] });
      },
      onRefused: async () => {
        await queryClient.invalidateQueries({ queryKey: ["state"] });
      },
    });
  }, [cursor, token]);
  return {
    data: query.data ?? null,
    failure: failureOf(query.error),
  };
}

/** The capacity report, and how to ask for another read; the Capacity view and its consumption panel share one. */
export type CapacityRead = Read<DashboardCapacity> & {
  fetching: boolean;
  refresh: () => void;
};

/** The report is collected when Capacity opens or when the person asks for another read. */
export function useCapacityRead(token: string, enabled = true): CapacityRead {
  const query = useQuery({
    queryKey: ["capacity", token],
    refetchInterval: false,
    refetchOnWindowFocus: false,
    enabled,
    queryFn: async ({ signal }) => answerOf(await readCapacity(token, signal)),
  });
  return {
    data: query.data ?? null,
    failure: failureOf(query.error),
    fetching: query.isFetching,
    refresh: () => void query.refetch(),
  };
}

/** The log under a filter. A change of filter keeps the last answer until the new one arrives or fails. */
export function useRowsRead(
  filter: LogFilter,
  token: string,
  timeZone: string | null,
  poll = true,
  hostScope: HostScope = ALL_HOSTS,
): Read<RowsAnswer> {
  const query = rowsQuery(
    filter,
    timeZone,
    hostScope === ALL_HOSTS ? null : hostScope,
  );
  // A range is a time on the host's clock, so it waits until the host's zone is known.
  const ready = filter.window !== "range" || timeZone !== null;
  const read = useQuery({
    queryKey: ["rows", query],
    refetchInterval: poll ? READ_EVERY_MS : false,
    queryFn: async ({ signal }): Promise<RowsAnswer> =>
      answerOf(await readRows(token, query, signal)),
    enabled: ready,
  });
  // Rows are read only while the History tab shows them, so becoming active must
  // fetch what changed elsewhere instead of leaving the cached answer up to a
  // full interval stale; `refetch` is bound to its observer, so this runs only
  // when the tab switch (or the range's zone) changes.
  const refetch = read.refetch;
  useEffect(() => {
    if (poll && ready) void refetch();
  }, [poll, ready, refetch]);
  const last = useRef<RowsAnswer | null>(null);
  if (read.data !== undefined) last.current = read.data;
  return {
    data: last.current,
    failure: failureOf(read.error),
  };
}
