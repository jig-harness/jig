import { Button } from "@base-ui/react/button";
import { EdenFetchError, treaty } from "@elysia/eden";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import {
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { tableFeatures, useTable } from "@tanstack/react-table";
import { useWindowVirtualizer } from "@tanstack/react-virtual";
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { Value } from "typebox/value";
import { Part } from "./contract";
import type { viewer } from "./types/viewer";

const client = treaty<typeof viewer>(location.origin);
const cache = new QueryClient();
const initial = {
  cursor: "a",
  rows: ["old"],
  inbox: [] as string[],
  health: "ok",
};
const queryKey = ["feed", "trial"];
cache.setQueryData(queryKey, initial);
async function read() {
  const first = await client.feed.changes.post({ cursor: initial.cursor });
  if (first.error) throw first.error;
  const a = first.data;
  if (
    !Value.Check(Part, a) ||
    a.cursor !== null ||
    a.batchPart !== 1 ||
    a.batchTotal !== 2
  )
    throw Error("part one");
  const second = await client.feed.changes.post({
    cursor: initial.cursor,
    batchId: a.batchId,
    partIndex: 2,
  });
  // Eden wraps a failed fetch in a 503 without an HTTP response.
  // The probe verifies the exact reset on this request.
  const fault: unknown = second.error;
  if (
    !second.response &&
    fault instanceof EdenFetchError &&
    fault.status === 503 &&
    fault.value instanceof TypeError
  ) {
    console.log("disconnected");
    return;
  }
  if (second.error) throw second.error;
  const b = second.data;
  if (
    !Value.Check(Part, b) ||
    !b.cursor ||
    b.batchId !== a.batchId ||
    b.batchPart !== 2 ||
    b.batchTotal !== 2
  )
    throw Error("part two");
  cache.setQueryData(queryKey, {
    cursor: b.cursor,
    rows: [...initial.rows, ...a.updates, ...b.updates].filter(
      (row) => ![...a.removals, ...b.removals].includes(row),
    ),
    inbox: [...a.inboxUpdates, ...b.inboxUpdates],
    health: b.healthDelta,
  });
}
function Screen() {
  useEffect(
    () =>
      cache.getQueryCache().subscribe(() => {
        const state = cache.getQueryData<typeof initial>(queryKey);
        if (state) console.log(JSON.stringify(state));
      }),
    [],
  );
  const { data } = useQuery({ queryKey, initialData: initial, enabled: false });
  const table = useTable({
    features: tableFeatures({}),
    columns: [],
    data: data.rows.map((id) => ({ id })),
    getRowId: (row) => row.id,
  });
  const rows = table.getRowModel().rows;
  const virtual = useWindowVirtualizer({
    count: rows.length,
    estimateSize: () => 40,
  });
  return (
    <main className="p-4">
      <Button onClick={() => void read()}>Reconnect</Button>
      <output>
        {[
          data.cursor,
          ...virtual.getVirtualItems().map((item) => rows[item.index]?.id),
          ...data.inbox,
          data.health,
        ].join("/")}
      </output>
    </main>
  );
}
const router = createRouter({
  routeTree: createRootRoute({ component: Screen }),
});
createRoot(document.body).render(
  <QueryClientProvider client={cache}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
);
