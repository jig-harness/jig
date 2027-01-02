import { expect, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import {
  endKeeping,
  keepingHere,
  keepsView,
  refuseKeeping,
  setKeeping,
} from "../device-keep.ts";
import {
  type KeptHead,
  type KeptRecords,
  type KeptView,
  keptView,
  ViewStore,
} from "../view-store.ts";
import {
  BatchAssembly,
  type CommittedView,
  SnapshotAssembly,
} from "../viewer-state.ts";
import {
  checking,
  firstPart,
  hello,
  NOW,
  ready,
  snapshot,
} from "./fixtures.ts";

const DAY = 86_400_000;

/** An icon of its own text, as the Hub sends one. */
const iconOf = (title: string) =>
  `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><title>${title}</title></svg>`, "utf8").toString("base64")}`;

/** One origin's database, as the page sees it through its steps. */
function memoryRecords() {
  let head: KeptHead | undefined;
  const rows = new Map<string, ViewerRowUpdate>();
  const key = (gen: string, id: string) => `${gen}\n${id}`;
  const steps: string[] = [];
  let stall: ((step: string) => Promise<void> | undefined) | undefined;
  const records: KeptRecords = {
    read: () => {
      steps.push("read");
      if (!head) return Promise.resolve(undefined);
      const gen = head.gen;
      const own = [...rows]
        .filter(([k]) => k.startsWith(`${gen}\n`))
        .map(([, row]) => row);
      return Promise.resolve({ head, rows: own });
    },
    async stage(gen, put) {
      steps.push(`stage ${put.length}`);
      await stall?.("stage");
      for (const row of put) rows.set(key(gen, row.workId), row);
    },
    async apply(next, put, remove, owner) {
      steps.push(`apply ${put.length}+${remove.length}`);
      await stall?.("apply");
      if (owner && (head?.gen !== owner.gen || head.writer !== owner.writer))
        return false;
      for (const id of remove) rows.delete(key(next.gen, id));
      for (const row of put) rows.set(key(next.gen, row.workId), row);
      head = structuredClone(next);
      return true;
    },
    sweep(gen) {
      steps.push("sweep");
      for (const k of rows.keys())
        if (!k.startsWith(`${gen}\n`)) rows.delete(k);
      return Promise.resolve();
    },
    dropList() {
      steps.push("dropList");
      head = undefined;
      rows.clear();
      return Promise.resolve();
    },
    clear() {
      steps.push("clear");
      head = undefined;
      rows.clear();
      return Promise.resolve();
    },
    exclusive: (task) => task(),
  };
  return {
    records,
    steps,
    get head() {
      return head;
    },
    set head(next: KeptHead | undefined) {
      head = next;
    },
    rows,
    stallOn(fn: typeof stall) {
      stall = fn;
    },
  };
}

function rowsOf(count: number, base = ready): Map<string, ViewerRowUpdate> {
  const rows = new Map<string, ViewerRowUpdate>();
  for (let i = 0; i < count; i += 1) {
    const row = {
      ...base,
      workId: `w${i}`,
      prNumber: i + 1,
      updatedAtMs: NOW - i,
    };
    rows.set(row.workId, row);
  }
  return rows;
}

function viewOf(
  rows: ReadonlyMap<string, ViewerRowUpdate>,
  cursor = "feed-start",
): CommittedView {
  return {
    cursor,
    streamSeq: snapshot.streamSeq,
    rows,
    inbox: new Map(),
    health: snapshot.health,
  };
}

function keptOf(
  view: CommittedView,
  principalId = hello.principalId,
): KeptView {
  return {
    scope: {
      instanceId: hello.instanceId,
      principalId,
      grantRevision: hello.grantRevision,
      scopeDigest: hello.scopeDigest,
      grantExpiresAtMs: NOW + 30 * DAY,
    },
    view,
    confirmedAtMs: NOW,
    serverTimeMs: NOW,
  };
}

const store = (records: KeptRecords, now = NOW) =>
  new ViewStore(records, { writeMs: 60_000, now: () => now });

test("the saved active roster replaces backlog rows and restores its own cursor", async () => {
  const db = memoryRecords();
  const first = store(db.records);
  const backlog = rowsOf(4500);
  first.keep(keptOf(viewOf(backlog)));
  await first.flush();
  expect(db.rows.size).toBe(4500);
  first.keep(keptOf({ ...viewOf(rowsOf(2), "active-work"), activeWork: true }));
  await first.flush();
  const reopened = await store(db.records).load();
  expect(reopened?.view).toMatchObject({
    activeWork: true,
    cursor: "active-work",
  });
  expect(reopened?.view.rows.size).toBe(2);
  expect(db.rows.size).toBe(2);
});

test("a kept list comes back newest first with its cursor", async () => {
  const db = memoryRecords();
  const rows = rowsOf(3);
  const reversed = new Map([...rows].reverse());
  const first = store(db.records);
  // Times as a page's clocks give them, with a fraction.
  first.keep({ ...keptOf(viewOf(reversed)), serverTimeMs: NOW + 0.25 });
  await first.flush();
  const kept = await store(db.records, NOW + 60_000).load();
  expect(kept?.view.cursor).toBe("feed-start");
  expect([...(kept?.view.rows.keys() ?? [])]).toEqual(["w0", "w1", "w2"]);
  expect(kept?.view.rows.get("w1")).toEqual(rows.get("w1") ?? ready);
  expect(kept?.scope.principalId).toBe(hello.principalId);
});

test("a whole list is written in bounded steps, and a few changes in one", async () => {
  const db = memoryRecords();
  const rows = rowsOf(600);
  const page = store(db.records);
  page.keep(keptOf(viewOf(rows)));
  await page.flush();
  expect(db.steps).toEqual([
    "stage 250",
    "stage 250",
    "stage 100",
    "apply 0+0",
    "sweep",
  ]);
  const changed = new Map(rows);
  changed.set("w3", { ...checking, workId: "w3", updatedAtMs: NOW + 5 });
  changed.delete("w4");
  db.steps.length = 0;
  page.keep(keptOf(viewOf(changed, "feed-next")));
  await page.flush();
  expect(db.steps).toEqual(["apply 1+1"]);
  const kept = await store(db.records).load();
  expect(kept?.view.rows.size).toBe(599);
  expect(kept?.view.rows.get("w3")?.state).toBe("checking");
  expect(kept?.view.cursor).toBe("feed-next");
});

test("changes wait for the next write instead of each being written", async () => {
  const db = memoryRecords();
  const page = store(db.records);
  const rows = rowsOf(2);
  page.keep(keptOf(viewOf(rows)));
  page.keep(keptOf(viewOf(new Map(rows), "feed-next")));
  page.keep(keptOf(viewOf(new Map(rows), "feed-later")));
  expect(db.steps).toEqual([]);
  await page.flush();
  expect(db.steps.filter((step) => step.startsWith("apply"))).toHaveLength(1);
  expect(db.head?.cursor).toBe("feed-later");
});

test("a page that ends in the middle of a write leaves the last whole list", async () => {
  const db = memoryRecords();
  const before = store(db.records);
  before.keep(keptOf(viewOf(rowsOf(300))));
  await before.flush();
  const stalled = store(db.records);
  // The second step of the new generation never finishes: the page is gone.
  let stages = 0;
  db.stallOn((step) =>
    step === "stage" && ++stages === 2
      ? new Promise<void>(() => {
          // The page is gone: the step never ends.
        })
      : undefined,
  );
  stalled.keep(keptOf(viewOf(rowsOf(400), "feed-next")));
  void stalled.flush();
  await Promise.resolve();
  db.stallOn(undefined);
  const kept = await store(db.records).load();
  expect(kept?.view.cursor).toBe("feed-start");
  expect(kept?.view.rows.size).toBe(300);
});

test("a head without all of its rows is removed, not shown", async () => {
  const db = memoryRecords();
  const page = store(db.records);
  page.keep(keptOf(viewOf(rowsOf(5))));
  await page.flush();
  db.rows.delete([...db.rows.keys()][2] ?? "");
  expect(await store(db.records).load()).toBeUndefined();
  expect(db.head).toBeUndefined();
});

test("a list an earlier release kept, whole Health and all, is removed unread", async () => {
  const db = memoryRecords();
  const page = store(db.records);
  page.keep(keptOf(viewOf(rowsOf(2))));
  await page.flush();
  if (!db.head) throw new Error("Nothing was kept");
  db.head = { ...db.head, format: 1 };
  expect(await store(db.records).load()).toBeUndefined();
  expect(db.head).toBeUndefined();
  expect(db.rows.size).toBe(0);
});

test("a row in another release's shape is refused", async () => {
  const db = memoryRecords();
  const page = store(db.records);
  page.keep(keptOf(viewOf(rowsOf(2))));
  await page.flush();
  const [first] = db.rows.keys();
  const row = db.rows.get(first ?? "");
  db.rows.set(first ?? "", { ...row, laterField: 1 } as ViewerRowUpdate);
  expect(await store(db.records).load()).toBeUndefined();
  expect(db.head).toBeUndefined();
  const again = store(db.records);
  again.keep(keptOf(viewOf(rowsOf(2))));
  await again.flush();
  const head = db.head;
  if (!head) throw new Error("head expected");
  db.head = { ...head, format: head.format + 1 };
  expect(await store(db.records).load()).toBeUndefined();
});

test("a list too old, past its grant, or from a clock set back is not shown", () => {
  const head: KeptHead = {
    format: 3,
    gen: "g",
    writer: "p",
    signIn: "",
    scope: keptOf(viewOf(new Map())).scope,
    cursor: "feed-start",
    streamSeq: 1,
    rowCount: 0,
    inbox: [],
    health: snapshot.health,
    confirmedAtMs: NOW,
    serverTimeMs: NOW,
  };
  expect(keptView(head, [], NOW + 6 * DAY)).toBeDefined();
  expect(keptView(head, [], NOW + 8 * DAY)).toBeUndefined();
  expect(keptView(head, [], NOW - 10 * 60_000)).toBeUndefined();
  const short = {
    ...head,
    scope: { ...head.scope, grantExpiresAtMs: NOW + DAY },
  };
  expect(keptView(short, [], NOW + DAY / 2)).toBeDefined();
  expect(keptView(short, [], NOW + 2 * DAY)).toBeUndefined();
});

test("two pages never mix their rows in one generation", async () => {
  const db = memoryRecords();
  const a = store(db.records);
  const b = store(db.records);
  const rows = rowsOf(4);
  a.keep(keptOf(viewOf(rows)));
  await a.flush();
  const other = new Map(rows);
  other.delete("w0");
  b.keep(keptOf(viewOf(other, "feed-b")));
  await b.flush();
  const later = new Map(rows);
  later.set("w1", { ...checking, workId: "w1", updatedAtMs: NOW + 9 });
  a.keep(keptOf(viewOf(later, "feed-a")));
  await a.flush();
  const kept = await store(db.records).load();
  expect(kept?.view.cursor).toBe("feed-a");
  expect([...(kept?.view.rows.keys() ?? [])].sort()).toEqual([
    "w0",
    "w1",
    "w2",
    "w3",
  ]);
  expect(kept?.view.rows.get("w1")?.state).toBe("checking");
});

test("a device that may keep nothing keeps nothing, and clearing drops what waits", async () => {
  const db = memoryRecords();
  let allowed = false;
  const page = new ViewStore(db.records, {
    signIn: () => (allowed ? "one" : undefined),
    writeMs: 60_000,
    now: () => NOW,
  });
  page.keep(keptOf(viewOf(rowsOf(2))));
  await page.flush();
  expect(db.head).toBeUndefined();
  allowed = true;
  page.keep(keptOf(viewOf(rowsOf(2))));
  await page.clear();
  await page.flush();
  expect(db.head).toBeUndefined();
});

test("a write the disk refuses leaves the page working without a kept list", async () => {
  const db = memoryRecords();
  const page = store(db.records);
  db.stallOn((step) =>
    step === "stage"
      ? Promise.reject(new Error("QuotaExceededError"))
      : undefined,
  );
  page.keep(keptOf(viewOf(rowsOf(3))));
  await page.flush();
  db.stallOn(undefined);
  page.keep(keptOf(viewOf(rowsOf(3), "feed-next")));
  await page.flush();
  expect(db.head).toBeUndefined();
  expect(db.steps.at(-1)).toBe("dropList");
});

test.each([
  ["the own one, too old", "one", "dropList"],
  ["that of another sign-in", "two", "clear"],
])("a start that may not show the list removes %s", async (_, now, step) => {
  const db = memoryRecords();
  const signIn = { signIn: () => "one", now: () => NOW };
  const page = new ViewStore(db.records, signIn);
  page.keep(keptOf(viewOf(rowsOf(2))));
  await page.flush();
  const next = new ViewStore(db.records, {
    signIn: () => now,
    now: () => NOW + 8 * 86_400_000,
  });
  expect(await next.load()).toBeUndefined();
  await next.flush();
  expect(db.steps.at(-1)).toBe(step);
});

function flags() {
  const set = new Map<string, string>();
  return {
    getItem: (key: string) => set.get(key) ?? null,
    setItem: (key: string, value: string) => void set.set(key, value),
    removeItem: (key: string) => void set.delete(key),
  };
}

test("a list the browser will not remove is shown no more, and kept no more", async () => {
  const db = memoryRecords();
  const storage = flags();
  const page = new ViewStore(db.records, {
    signIn: keepingHere(storage),
    refuse: () => refuseKeeping(storage),
    writeMs: 60_000,
    now: () => NOW,
  });
  page.keep(keptOf(viewOf(rowsOf(2))));
  await page.flush();
  const clear = db.records.clear;
  db.records.clear = () => Promise.reject(new Error("UnknownError"));
  // A removal the viewer asks for by itself, as when the grant ends.
  expect(
    await page.clear().then(
      () => "cleared",
      () => "failed",
    ),
  ).toBe("failed");
  expect(db.head).toBeDefined();
  expect(await page.load()).toBeUndefined();
  page.keep(keptOf(viewOf(rowsOf(2), "feed-next")));
  await page.flush();
  expect(db.head?.cursor).toBe("feed-start");
  // Keeping again waits until the old list is gone.
  expect(await setKeeping(storage, true, () => page.clear())).toBe(false);
  expect(keepsView(storage)).toBe(false);
  db.records.clear = clear;
  expect(await setKeeping(storage, true, () => page.clear())).toBe(true);
  expect(keepsView(storage)).toBe(true);
  expect(db.head).toBeUndefined();
});

test("a sign-out in one tab stops every other tab keeping", async () => {
  const db = memoryRecords();
  const storage = flags();
  const other = new ViewStore(db.records, {
    signIn: keepingHere(storage),
    writeMs: 60_000,
    now: () => NOW,
  });
  // Its write waits for the lock while the other tab signs out.
  db.records.exclusive = (task) => {
    endKeeping(storage);
    return task();
  };
  other.keep(keptOf(viewOf(rowsOf(2))));
  await other.flush();
  expect(db.head).toBeUndefined();
  expect(await other.load()).toBeUndefined();
});

test("a list read while another tab signs out is not shown", async () => {
  const db = memoryRecords();
  const storage = flags();
  const page = new ViewStore(db.records, {
    signIn: keepingHere(storage),
    writeMs: 60_000,
    now: () => NOW,
  });
  page.keep(keptOf(viewOf(rowsOf(2))));
  await page.flush();
  const read = db.records.read;
  db.records.read = () => {
    endKeeping(storage);
    return read();
  };
  expect(await page.load()).toBeUndefined();
});

test("a list of an ended sign-in is not read, though a writer still holds the lock", async () => {
  const db = memoryRecords();
  const storage = flags();
  let last = Promise.resolve();
  db.records.exclusive = (task) => {
    const run = last.then(task);
    last = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  let refused = 0;
  const open = () =>
    new ViewStore(db.records, {
      signIn: keepingHere(storage),
      refuse: () => (refused += 1),
      writeMs: 60_000,
      now: () => NOW,
    });
  const alice = open();
  alice.keep(keptOf(viewOf(rowsOf(2)), "alice"));
  await alice.flush();
  expect((await open().load())?.scope.principalId).toBe("alice");
  // Her page stops in the middle of the next write, with the lock.
  const writing = Promise.withResolvers<void>();
  const going = Promise.withResolvers<void>();
  db.stallOn((step) => {
    if (step !== "stage") return undefined;
    writing.resolve();
    return going.promise;
  });
  alice.keep(keptOf(viewOf(rowsOf(600), "feed-next"), "alice"));
  const written = alice.flush();
  await writing.promise;
  const signer = open();
  endKeeping(storage);
  const cleared = signer.clear();
  const bob = open();
  expect(await bob.load()).toBeUndefined();
  expect(db.head?.scope.principalId).toBe("alice");
  going.resolve();
  await Promise.all([written, cleared, bob.flush()]);
  expect(db.head).toBeUndefined();
  expect(db.rows.size).toBe(0);
  expect(refused).toBe(0);
  // What is kept under the new sign-in comes back in it.
  bob.keep(keptOf(viewOf(rowsOf(2)), "bob"));
  await bob.flush();
  expect((await open().load())?.scope.principalId).toBe("bob");
});

test("a removal another page holds up counts as refused, so a sign-out ends", async () => {
  const { records } = memoryRecords();
  let refused = 0;
  const store = new ViewStore(
    { ...records, exclusive: () => new Promise<never>(() => undefined) },
    { clearMs: 20, refuse: () => (refused += 1) },
  );
  expect(await store.clear().catch((error: Error) => error.message)).toBe(
    "blocked",
  );
  expect(refused).toBe(1);
});

test("a sign-out stops the other tabs and forgetting holds where the browser's storage is full", () => {
  const kept = new Map<string, string>();
  let room = Number.POSITIVE_INFINITY;
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => {
      const others = [...kept].filter(([name]) => name !== key).flat();
      if ([...others, key, value].join("").length > room)
        throw new DOMException("full", "QuotaExceededError");
      kept.set(key, value);
    },
    removeItem: (key: string) => void kept.delete(key),
  };
  const other = keepingHere(storage);
  const third = keepingHere(storage);
  expect(other()).toBeString();
  expect(third()).toBeString();
  room = [...kept].flat().join("").length;
  refuseKeeping(storage);
  expect(keepsView(storage)).toBe(false);
  kept.clear();
  room = Number.POSITIVE_INFINITY;
  const tab = keepingHere(storage);
  expect(tab()).toBeString();
  room = 0;
  endKeeping(storage);
  expect(tab()).toBeUndefined();
  // Nothing could tell a page opened now of a sign-out, so it keeps nothing.
  expect(keepingHere(storage)()).toBeUndefined();
});

test("kept icons come back, a carried one with its time and none carried for a day", async () => {
  const uri = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>', "utf8").toString("base64")}`;
  const db = memoryRecords();
  const first = store(db.records);
  first.keep(
    keptOf({
      ...viewOf(rowsOf(1)),
      repoIcons: new Map([
        ["example/app", uri],
        ["example/old", uri],
      ]),
      repoIconsAt: new Map([
        ["example/app", NOW - 60_000.5],
        ["example/old", NOW - DAY + 30_000],
      ]),
    }),
  );
  await first.flush();
  const kept = await store(db.records, NOW + 60_000).load();
  expect(Object.fromEntries(kept?.view.repoIcons ?? [])).toEqual({
    "example/app": uri,
  });
  expect(kept?.view.repoIconsAt?.get("example/app")).toBe(NOW - 60_001);
  // An icon without a time, as an earlier release kept them all, is the
  // Hub's own: shown whatever the list's age, until the Hub leaves it out.
  const head = db.head;
  if (!head) throw new Error("nothing kept");
  db.head = { ...head, repoIcons: [["example/app", uri]] };
  const older = await store(db.records, NOW + 3 * DAY).load();
  expect(older?.view.repoIcons?.get("example/app")).toBe(uri);
  expect(older?.view.repoIconsAt).toBeUndefined();
});

test("a kept list writes changed icons and their carried times when only they moved", async () => {
  const [uri, other] = [iconOf("app"), iconOf("other")];
  const base = viewOf(rowsOf(1));
  // A replaced icon is kept even when the rows and cursor did not move.
  const replaced = memoryRecords();
  const page = store(replaced.records);
  page.keep(keptOf({ ...base, repoIcons: new Map([["example/app", uri]]) }));
  await page.flush();
  page.keep(keptOf({ ...base, repoIcons: new Map([["example/app", other]]) }));
  await page.flush();
  expect(
    (await store(replaced.records).load())?.view.repoIcons?.get("example/app"),
  ).toBe(other);

  // An icon the Hub leaves out keeps the time from which it may stand.
  const carried = memoryRecords();
  const first = store(carried.records);
  const icons = new Map([["example/app", uri]]);
  first.keep(keptOf({ ...base, repoIcons: icons }));
  await first.flush();
  first.keep(
    keptOf({
      ...base,
      repoIcons: icons,
      repoIconsAt: new Map([["example/app", NOW]]),
    }),
  );
  await first.flush();
  const later = await store(carried.records, NOW + DAY).load();
  expect(later?.view.cursor).toBe("feed-start");
  expect(later?.view.repoIcons?.get("example/app")).toBeUndefined();
});

test("a view confirmed while a write is under way is written after it", async () => {
  const [a, b] = [iconOf("a"), iconOf("b")];
  const base = viewOf(rowsOf(1));
  const db = memoryRecords();
  const page = store(db.records);
  page.keep(keptOf({ ...base, repoIcons: new Map([["example/app", a]]) }));
  await page.flush();
  // The write of icon B waits for the disk; the next confirmed view is A again.
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  db.stallOn((step) => (step === "apply" ? held : undefined));
  page.keep(keptOf({ ...base, repoIcons: new Map([["example/app", b]]) }));
  const writing = page.flush();
  await Promise.resolve();
  db.stallOn(undefined);
  page.keep(keptOf({ ...base, repoIcons: new Map([["example/app", a]]) }));
  release();
  await writing;
  await page.flush();
  const kept = await store(db.records).load();
  expect(kept?.view.repoIcons?.get("example/app")).toBe(a);
});

test("icons that come in parts of a snapshot or a batch are kept", async () => {
  const [a, b] = [iconOf("a"), iconOf("b")];
  const pages = new SnapshotAssembly();
  pages.add({
    ...snapshot,
    repoIcons: { "example/app": a },
    page: { ...snapshot.page, hasMore: true, nextCursor: "snapshot-next" },
  });
  const second = { ...checking, workId: "w-second" };
  const whole = pages.add({ ...snapshot, streamSeq: 21, rows: [second] });
  if (typeof whole === "string") throw new Error("snapshot did not commit");
  const db = memoryRecords();
  const page = store(db.records);
  page.keep(keptOf(whole));
  await page.flush();
  expect(
    (await store(db.records).load())?.view.repoIcons?.get("example/app"),
  ).toBe(a);
  // A batch whose second part only names a new icon leaves the rows as they were.
  const batch = new BatchAssembly(whole);
  batch.add({ ...firstPart, updates: [] });
  const next = batch.add({
    ...firstPart,
    batchPart: 2,
    streamSeq: 22,
    cursor: "feed-next",
    updates: [],
    repoIcons: { "example/app": b },
  });
  if (!("rows" in next)) throw new Error("batch did not commit");
  expect(next.rows).toBe(whole.rows);
  page.keep(keptOf({ ...next, cursor: whole.cursor }));
  await page.flush();
  const kept = await store(db.records).load();
  expect(kept?.view.repoIcons?.get("example/app")).toBe(b);
  expect(kept?.view.rows.size).toBe(2);
});
