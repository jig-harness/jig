import { expect, spyOn, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { EpicView } from "../epic-view.ts";
import { LiveViewer } from "../live-viewer.ts";
import { ViewerError } from "../protocol.ts";
import type { LiveState } from "../viewer-rules.ts";
import type { WorkActions } from "../work-actions.ts";
import { WorkDetail } from "../work-detail.ts";
import { WorkList } from "../work-list.ts";
import { useDocument } from "./dom.ts";
import { hello, ready, scope, snapshot } from "./fixtures.ts";
import { fixture, pending } from "./live-viewer-fixture.ts";

useDocument();

const ITEMS = ["item-a", "item-b", "item-c", "item-d"];
type Place = "active" | "outside" | "hidden";
interface Fact {
  readonly place: Place;
  readonly row: ViewerRowUpdate;
}
type World = ReadonlyMap<string, Fact>;

function random(seed: number) {
  let at = seed * 2_654_435_761;
  const next = () => {
    at = (at + 0x6d2b79f5) | 0;
    let t = Math.imul(at ^ (at >>> 15), 1 | at);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    below: (n: number) => Math.floor(next() * n),
    chance: (p: number) => next() < p,
  };
}

/** A hub whose every storage position is known, a feed that lags behind it,
 * and scoped answers that are read at one position and arrive at another. */
function trial(seed: number, kind: "Work" | "epic" | "detail") {
  const pick = random(seed);
  let viewerName = "P";
  const versions: World[] = [];
  const make = (
    id: string,
    serial: number,
    evidence: number,
    place: Place,
  ) => ({
    place,
    row: {
      ...ready,
      workId: id,
      epicId: "epic",
      title: `<${viewerName}:${id}:${serial}>`,
      evidenceRevision: evidence,
      updatedAtMs: hello.serverTimeMs - 10_000 + serial,
    } as ViewerRowUpdate,
  });
  const begin = () => {
    const base = versions.length;
    versions.push(
      new Map(ITEMS.map((id) => [id, make(id, base, 1, "active")])),
    );
  };
  begin();
  let shownFrom = 0;
  const latest = () => versions.length - 1;
  const at = (serial: number) => versions[serial] as World;
  const change = () => {
    const id = ITEMS[pick.below(ITEMS.length)] as string;
    const serial = versions.length;
    const old = at(serial - 1).get(id) as Fact;
    const place = pick.chance(0.5)
      ? old.place
      : ((["active", "outside", "hidden"] as const)[pick.below(3)] ?? "active");
    const evidence =
      (old.row.evidenceRevision ?? 0) + (pick.chance(0.6) ? 1 : 0);
    versions.push(
      new Map(at(serial - 1)).set(id, make(id, serial, evidence, place)),
    );
  };
  const roster = (world: World) =>
    new Map(
      [...world].flatMap(([id, { place, row }]) =>
        place === "active" ? [[id, row] as const] : [],
      ),
    );

  let state = {
    authority: hello,
    phase: "catching-up",
    parallelWork: true,
    current: false,
    confirmedAtMs: undefined,
    dataVersion: 0,
    scopeEpoch: 0,
    problem: undefined,
    diagnostic: undefined,
    now: hello.serverTimeMs,
    view: undefined,
  } as LiveState;
  let feedAt = -1;
  const position = (serial: number) => ({
    serial,
    atMs: hello.serverTimeMs + serial,
  });
  function feed(serial: number, replace: boolean) {
    const rows = roster(at(serial));
    const before = state.view;
    const updated = new Set<string>();
    const removed = new Set<string>();
    if (feedAt >= 0)
      for (const id of ITEMS) {
        if (at(serial).get(id) === at(feedAt).get(id)) continue;
        if (rows.has(id)) updated.add(id);
        else removed.add(id);
      }
    state = {
      ...state,
      dataVersion: state.dataVersion + 1,
      view: {
        cursor: `cursor-${serial}-${state.dataVersion}`,
        rows,
        streamSeq: 1_755_000_000_000 + serial,
        activeWork: true,
        readPosition: position(serial),
        health: snapshot.health,
        inbox: new Map(),
        ...(before && !replace
          ? { rowChanges: { from: before.cursor, updated, removed } }
          : {}),
      },
    } as LiveState;
    feedAt = serial;
  }

  const viewer = new LiveViewer(fixture((_request, signal) => pending(signal)));
  Object.defineProperty(viewer, "state", { get: () => state });
  const waiting: (() => void)[] = [];
  const answered: number[] = [];
  function ask<T>(signal: AbortSignal, read: (world: World) => T) {
    const epoch = state.scopeEpoch;
    return new Promise<T & { readPosition: ReturnType<typeof position> }>(
      (resolve, reject) => {
        // The hub reads now or a little later. The answer travels on its own.
        const asked = latest();
        waiting.push(() => {
          if (signal.aborted) return reject(signal.reason);
          if (epoch !== state.scopeEpoch)
            return reject(new ViewerError("superseded"));
          const serial = asked + pick.below(latest() - asked + 1);
          try {
            answered.push(serial);
            resolve({ ...read(at(serial)), readPosition: position(serial) });
          } catch (error) {
            reject(error as Error);
          }
        });
      },
    );
  }
  spyOn(viewer, "list").mockImplementation(((_: unknown, signal: AbortSignal) =>
    ask(signal, (world) => ({
      ...scope,
      items: [...roster(world).values()],
      page: snapshot.page,
      groupCounts: {
        active: roster(world).size,
        pulls: 0,
        queue: 0,
        outsideProgress: 0,
      },
    }))) as never);
  spyOn(viewer, "show").mockImplementation(((id: string, signal: AbortSignal) =>
    ask(signal, (world) => {
      const fact = world.get(id);
      if (!fact || fact.place === "hidden") throw new ViewerError("not-found");
      return { ...scope, row: fact.row, activeAttempt: null };
    })) as never);
  spyOn(viewer, "keepWork").mockImplementation(() => undefined);

  const open = ITEMS[0] as string;
  const mounted = (() => {
    if (kind === "epic") {
      const epic = new EpicView(viewer, "epic");
      return { view: epic, update: () => epic.updateEpic(state) };
    }
    if (kind === "Work") {
      const list = new WorkList(viewer, "work", () => undefined);
      return { view: list, update: () => list.update(state, undefined) };
    }
    const detail = new WorkDetail(viewer, {
      root: document.createElement("section"),
      update: () => undefined,
      dispose: () => undefined,
    } as unknown as WorkActions);
    return {
      view: detail,
      update: () => detail.update(state, { section: "work", workId: open }),
    };
  })();

  const shown = () =>
    new Map(
      [
        ...(mounted.view.root.hidden
          ? ""
          : (mounted.view.root.textContent ?? "")
        ).matchAll(/<(\w):(item-\w):(\d+)>/g),
      ].map(([, who, id, serial]) => [id as string, `${who}:${serial}`]),
    );
  const name = (row: ViewerRowUpdate | undefined) =>
    /<(\w):item-\w:(\d+)>/
      .exec(row?.title ?? "")
      ?.slice(1)
      .join(":");
  const log: string[] = [];

  /** Nothing on the page is older than what the feed has said since. */
  function check() {
    for (const [id, version] of shown()) {
      const [who, serial] = version.split(":");
      const where = `${kind} seed ${seed}: ${log.join(" ")}`;
      expect(`${where} ${who}`).toBe(`${where} ${viewerName}`);
      if (feedAt < 0) continue;
      const known = at(feedAt).get(id) as Fact;
      const newest = Number(name(known.row)?.split(":")[1]);
      if (Number(serial) >= newest) continue;
      // Left out of a replacement snapshot: the page asks for it again.
      const asks = kind === "detail" || waiting.length > 0;
      if (known.place !== "active" && asks) continue;
      throw new Error(`${where}: ${id} shows ${serial}, feed says ${newest}`);
    }
  }
  const settle = async () => {
    await Bun.sleep(0);
    check();
  };
  const step = async () => {
    const what = pick.below(10);
    if (what < 3) {
      change();
      log.push(`change${latest()}`);
    } else if (what < 6 && feedAt < latest()) {
      const serial = feedAt + 1 + pick.below(latest() - feedAt);
      feed(Math.max(serial, shownFrom), pick.chance(0.2));
      log.push(`feed${feedAt}`);
      mounted.update();
    } else if (what < 9) {
      const [next] = waiting.splice(pick.below(waiting.length || 1), 1);
      next?.();
      log.push("answer");
    } else if (pick.chance(0.15)) {
      viewerName = viewerName === "P" ? "Q" : "P";
      begin();
      shownFrom = latest();
      feedAt = -1;
      state = { ...state, scopeEpoch: state.scopeEpoch + 1, view: undefined };
      log.push("viewer");
      mounted.update();
    } else if (pick.chance(0.3)) {
      log.push("drop");
      state = { ...state, phase: "connecting" };
      mounted.update();
      state = { ...state, phase: "catching-up" };
      mounted.update();
    }
    await settle();
  };
  return {
    async run() {
      try {
        mounted.update();
        for (let i = 0; i < 30; i++) await step();
        feed(latest(), pick.chance(0.3));
        state = { ...state, phase: "live", current: true };
        mounted.update();
        const facts = [...at(latest())];
        const want = new Map(
          kind === "detail"
            ? facts.flatMap(([id, { place, row }]) =>
                id === open && place !== "hidden" ? [[id, name(row)]] : [],
              )
            : facts.flatMap(([id, { place, row }]) =>
                place === "active" ? [[id, name(row)]] : [],
              ),
        );
        const text = (rows: ReadonlyMap<string, string | undefined>) =>
          JSON.stringify([...rows].sort());
        const deadline = Date.now() + (kind === "detail" ? 8_000 : 2_500);
        do {
          for (const next of waiting.splice(0)) next();
          await settle();
          if (text(shown()) === text(want) && !waiting.length) break;
          await Bun.sleep(20);
          // The open page looks again at an item outside the active list.
          state = { ...state, now: state.now + 1_000 };
          mounted.update();
        } while (Date.now() < deadline);
        const where = `${kind} seed ${seed}: ${log.join(" ")}`;
        return text(shown()) === text(want)
          ? undefined
          : `${where}\n  shows ${text(shown())}, wants ${text(want)}`;
      } finally {
        mounted.view.dispose();
        viewer.dispose();
      }
    },
  };
}

const SEEDS = Number(process.env.ORDER_SEEDS ?? 150);
for (const kind of ["Work", "epic", "detail"] as const)
  test(`${kind} ends as the hub does after any order of feed and answers`, async () => {
    const wrong = await Promise.all(
      Array.from({ length: SEEDS }, (_, seed) =>
        trial(seed + 1, kind)
          .run()
          .catch((error: Error) => error.message),
      ),
    );
    expect(wrong.filter(Boolean).slice(0, 3)).toEqual([]);
  }, 60_000);
