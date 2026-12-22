import { expect, test } from "bun:test";
import {
  ConnectionWord,
  type Connection,
  QUIET_MS,
} from "../connection-word.ts";

const AT = Date.UTC(2026, 0, 5, 3, 2);
const live: Connection = {
  phase: "live",
  hasRows: true,
  confirmedAtMs: AT,
};
const returning: Connection = {
  ...live,
  phase: "catching-up",
};

function clocked() {
  let mark = 0;
  let due = 0;
  const word = new ConnectionWord(
    () => {
      due += 1;
    },
    () => mark,
    () => AT + mark,
  );
  return {
    word,
    pass: (ms: number) => {
      mark += ms;
    },
    due: () => due,
  };
}

test("a return that takes a moment says only when the rows were confirmed", () => {
  const { word, pass } = clocked();
  word.update(live);
  const said = {
    text: expect.stringMatching(/^as of \d\d:\d\d$/),
    mark: "quiet",
  } as const;
  expect(word.update(returning)).toEqual(said);
  expect(word.update({ ...returning, phase: "offline" })).toEqual(said);
  pass(QUIET_MS - 1);
  expect(word.update(returning).mark).toBe("quiet");
  expect(word.update({ ...returning, phase: "connecting" }).mark).toBe("quiet");
  expect(word.update(live)).toEqual({ text: "Live", mark: "live" });
  word.dispose();
});

test("time nobody looked at the page is no wait", () => {
  const { word, pass } = clocked();
  word.update(live);
  word.update({ ...returning, phase: "offline" });
  pass(60_000);
  word.looked();
  expect(word.update({ ...returning, phase: "connecting" }).mark).toBe("quiet");
  word.dispose();
});

test("a wait begins when it does, however long the page was live before", () => {
  const { word, pass } = clocked();
  word.update(live);
  pass(30_000);
  expect(word.update({ ...live, phase: "catching-up" }).mark).toBe("quiet");
  word.update(live);
  pass(30_000);
  expect(word.update({ ...returning, phase: "offline" }).mark).toBe("quiet");
  pass(QUIET_MS);
  expect(word.update({ ...returning, phase: "offline" }).mark).toBe("offline");
  word.dispose();
});

test("a wait that lasts says so, with the age of what is shown", () => {
  const { word, pass } = clocked();
  word.update(live);
  word.update({ ...returning, phase: "connecting" });
  pass(QUIET_MS);
  const said = word.update(returning);
  expect(said.mark).toBe("catching-up");
  expect(said.text).toMatch(/^Syncing · as of \d\d:\d\d$/);
  expect(word.update({ ...returning, phase: "offline" }).text).toMatch(
    /^Offline · as of /,
  );
  word.dispose();
});

test("an update in parts does not say Live before its rows are confirmed", () => {
  const { word, pass } = clocked();
  word.update(live);
  const updating = { ...live, phase: "catching-up" } as const;
  expect(word.update(updating).text).toMatch(/^as of /);
  pass(QUIET_MS);
  expect(word.update(updating).text).toMatch(/^Syncing · as of /);
  word.dispose();
});

test("rows of another day say their date, and no rows say no time", () => {
  const { word } = clocked();
  // Another day needs its date, or 03:02 would read as today's.
  const night = { ...returning, confirmedAtMs: AT - 86_400_000 };
  expect(word.update(night).text).toMatch(/^as of .*\d.*, \d\d:\d\d$/);
  const none = { ...returning, hasRows: false };
  expect(word.update(none)).toEqual({ text: "", mark: "quiet" });
  word.dispose();
});

test("a lost right to read is said at once", () => {
  const { word } = clocked();
  word.update(live);
  expect(word.update({ ...returning, phase: "unavailable" }).text).toBe(
    "Access unavailable",
  );
  word.dispose();
});

test("the word asks to be painted again when its quiet time is over", async () => {
  let mark = "";
  const word = new ConnectionWord(() => paint());
  // A timer may fire just before its time, and the page then paints twice.
  const paint = () => {
    ({ mark } = word.update({ ...returning, confirmedAtMs: Date.now() }));
  };
  paint();
  expect(mark).toBe("quiet");
  const deadline = performance.now() + QUIET_MS + 3_000;
  while (mark === "quiet" && performance.now() < deadline) await Bun.sleep(20);
  expect(mark).toBe("catching-up");
  word.dispose();
});
