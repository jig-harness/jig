import type { ViewerRowUpdate } from "@jig/protocol/contract";
import {
  dispatchEvidence,
  dispatchPlaceFor,
  type Place,
} from "./direct-dispatch.ts";
import type { LiveViewer } from "./live-viewer.ts";
import { completeFeed, viewRow } from "./open-view.ts";

/** The dispatch check reads the issue once. A later feed answer can invalidate
 * it, while an older roster cannot override its confirmation. */
export async function confirmedDispatchPlace(
  viewer: LiveViewer,
  row: ViewerRowUpdate,
  signal: AbortSignal,
  refuse: (reason: string) => never,
): Promise<Place> {
  dispatchPlaceFor(row, row, viewer.state, refuse);
  const fresh = await viewer.show(row.workId, signal);
  const state = viewer.state;
  const place = dispatchPlaceFor(fresh.row, row, state, refuse);
  if (!fresh.readPosition) {
    dispatchPlaceFor(
      await dispatchEvidence(viewer, row.workId, signal),
      row,
      viewer.state,
      refuse,
    );
    return place;
  }
  const feed = completeFeed(state);
  const current = viewRow(
    fresh.row,
    feed?.rows.get(row.workId),
    fresh.readPosition,
    feed,
    feed?.rowChanges?.removed.has(row.workId),
  );
  return dispatchPlaceFor(current, row, state, refuse);
}
