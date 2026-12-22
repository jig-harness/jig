import { expect, test } from "bun:test";
import {
  ConnectionWord,
  type Connection,
  OLD_MS,
  QUIET_MS,
} from "../connection-word.ts";
import { LAG_MS } from "../viewer-rules.ts";

const AT = Date.UTC(2026, 0, 5, 3, 2);
const live: Connection = {
  phase: "live",
  hasRows: true,
  current: true,
  confirmedAtMs: AT,
};
const returning: Connection = {
  ...live,
  phase: "catching-up",
  current: false,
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

test("a return that takes a moment says nothing and does not dim the rows", () => {
  const { word, pass } = clocked();
  word.update(live);
  expect(word.update(returning)).toEqual({ text: "", mark: "quiet" });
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
  expect(word.update({ ...live, phase: "catching-up" }).text).toBe("Live");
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

test("a long update on a working connection stays live for a while", () => {
  const { word, pass } = clocked();
  word.update(live);
  const updating = { ...live, phase: "catching-up" } as const;
  expect(word.update(updating)).toEqual({ text: "Live", mark: "live" });
  pass(LAG_MS - 1);
  expect(word.update(updating).text).toBe("Live");
  pass(1);
  expect(word.update(updating).text).toMatch(/^Syncing · as of /);
  word.dispose();
});

test("old rows say their age at once, before any word about the connection", () => {
  const { word } = clocked();
  const old = { ...returning, confirmedAtMs: AT - OLD_MS };
  expect(word.update(old)).toEqual({
    text: expect.stringMatching(/^As of \d\d:\d\d$/),
    mark: "quiet",
  });
  const night = word.update({ ...old, confirmedAtMs: AT - 86_400_000 }).text;
  // Another day needs its date, or 03:02 would read as today's.
  expect(night).toMatch(/^As of .*\d.*, \d\d:\d\d$/);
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
  let painted = 0;
  const word = new ConnectionWord(() => {
    painted += 1;
  });
  word.update({ ...returning, confirmedAtMs: Date.now() });
  const deadline = performance.now() + QUIET_MS + 3_000;
  while (!painted && performance.now() < deadline) await Bun.sleep(20);
  expect(painted).toBe(1);
  expect(word.update({ ...returning, confirmedAtMs: Date.now() }).mark).toBe(
    "catching-up",
  );
  word.dispose();
});
