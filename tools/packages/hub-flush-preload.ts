// Scope: loaded into the installed Hub by tests of a slow, killed or cut disk.

/** Loaded into the Hub. From `FLUSH_FROM` on ("start" or "stop") it notes each
 * flush, delays it by `FLUSH_MS`, and kills the Hub at number `FLUSH_KILL`. A
 * commit or a checkpoint flushes inside SQLite, so the kill comes before it and
 * after it. The trigger file sends the stop signal from inside, once the Hub
 * listens for it, so the count begins with it. With `FLUSH_FOLD` the signal
 * waits for the next commit, whose log then counts as full, and comes in the
 * middle of its fold, which lasts so many milliseconds longer. */
export const FLUSH_PRELOAD = `
const fs = require("node:fs");
const { Database } = require("bun:sqlite");
const { basename } = require("node:path");
const { FLUSH_FROM: from, FLUSH_LOG: log, FLUSH_STOP: stop } = process.env;
const delay = Number(process.env.FLUSH_MS ?? 0);
const kill = Number(process.env.FLUSH_KILL ?? 0);
const fold = Number(process.env.FLUSH_FOLD ?? 0);
const { appendFileSync, existsSync, readlinkSync, statSync } = fs;
let armed = from === "start";
let seen = 0;
const at = (what) => {
  if (!armed) return;
  appendFileSync(log, what + "\\n");
  if (++seen === kill) process.kill(process.pid, "SIGKILL");
};
const named = (fd) => basename(readlinkSync("/proc/self/fd/" + fd));
const { fsync, fsyncSync } = fs;
fs.fsync = (fd, done) => {
  at(named(fd));
  if (armed && delay) setTimeout(() => fsync(fd, done), delay);
  else fsync(fd, done);
};
fs.fsyncSync = (fd) => {
  at("held " + named(fd));
  fsyncSync(fd);
};
for (const method of ["run", "query"]) {
  const call = Database.prototype[method];
  Database.prototype[method] = function (sql, ...rest) {
    const name = /^COMMIT$|wal_checkpoint/.exec(sql)?.[0];
    if (!name) return call.call(this, sql, ...rest);
    at("before " + name + " " + basename(this.filename));
    if (fold && name !== "COMMIT" && existsSync(stop)) {
      signal();
      Bun.sleepSync(fold);
    }
    const result = call.call(this, sql, ...rest);
    at("after " + name + " " + basename(this.filename));
    return result;
  };
}
function signal() {
  fs.rmSync(stop);
  armed = true;
  if (fold) at("SIGTERM");
  process.kill(process.pid, "SIGTERM");
}
if (fold)
  fs.statSync = (path, ...rest) => {
    const found = statSync(path, ...rest);
    if (found && /hub.sqlite-wal$/.test(path) && existsSync(stop))
      found.size = 2 ** 30;
    return found;
  };
else {
  const waiting = setInterval(() => {
    if (!process.listenerCount("SIGTERM") || !existsSync(stop)) return;
    clearInterval(waiting);
    signal();
  }, 2);
  waiting.unref();
}
`;
