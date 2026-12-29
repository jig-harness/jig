// Scope: the wrapper script the Hub README documents, run as the host runs its
// `gh`: an admitted call reaches the real `gh`, a refused one never does, and
// when the host kills the call no `gh` is left running.
import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ghCall } from "./gh-calls.ts";
import { WRAPPER_LIMIT } from "./gh-wrapper.ts";
import { runGh, ToolFailed } from "./host/process.ts";

const directory = mkdtempSync(join(tmpdir(), "gh-wrapper-exec-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const main = join(import.meta.dir, "main.ts");
const pidFile = join(directory, "gh.pid");
const realGh = join(directory, "real-gh");
const wrapper = join(directory, "gh");

// The real gh records its process id, answers at once for an issue read and
// hangs for a pull request read.
writeFileSync(
  realGh,
  [
    "#!/bin/sh",
    `pidTmp='${pidFile}.tmp'`,
    `echo $$ > "$pidTmp" && mv "$pidTmp" '${pidFile}'`,
    'case "$*" in *pulls*) exec sleep 120 ;; esac',
    'echo "real gh: $*"',
    "",
  ].join("\n"),
);
chmodSync(realGh, 0o755);
// As packages/hub/README.md § A credential wrapper for the host's gh shows it.
writeFileSync(
  wrapper,
  [
    "#!/bin/sh",
    `'${process.execPath}' --no-env-file --no-install '${main}' \\`,
    '  gh-wrapper -- "$@" || exit 1',
    `exec '${realGh}' "$@"`,
    "",
  ].join("\n"),
);
chmodSync(wrapper, 0o755);

const repo = "example-owner/example-repo";
const limits = (signal: AbortSignal) => ({ signal, timeoutMs: 60_000 });

function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
    return state !== "Z" && state !== "X";
  } catch {
    return false;
  }
}

async function until(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (done()) return true;
    await Bun.sleep(25);
  }
  return done();
}

function readPositivePid(path: string): number {
  if (!existsSync(path)) return 0;
  const text = readFileSync(path, "utf8").trim();
  return /^[1-9][0-9]*$/.test(text) ? Number(text) : 0;
}

test("an admitted call reaches the real gh through the wrapper", async () => {
  rmSync(pidFile, { force: true });
  rmSync(`${pidFile}.tmp`, { force: true });
  const printed = await runGh(
    wrapper,
    ghCall("issueRead", { repo, item: "12" }),
    limits(new AbortController().signal),
  );
  expect(printed).toBe(`real gh: api --method GET repos/${repo}/issues/12\n`);
}, 30_000);

test("a refused call never starts the real gh", async () => {
  rmSync(pidFile, { force: true });
  rmSync(`${pidFile}.tmp`, { force: true });
  const failure = await runGh(
    wrapper,
    // A vector outside the table, as a wrong release would build it.
    ["api", "user"] as unknown as ReturnType<typeof ghCall>,
    limits(new AbortController().signal),
  ).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ToolFailed);
  expect(String((failure as ToolFailed).message)).toContain(WRAPPER_LIMIT);
  expect(existsSync(pidFile)).toBe(false);
}, 30_000);

test("killing a hanging call leaves no real gh running", async () => {
  rmSync(pidFile, { force: true });
  rmSync(`${pidFile}.tmp`, { force: true });
  const stop = new AbortController();
  let ended = false;
  const settled = runGh(
    wrapper,
    ghCall("roundPullRead", { repo, pr: "41" }),
    limits(stop.signal),
  )
    .catch((error: unknown) => error)
    .finally(() => {
      ended = true;
    });
  try {
    let pid = 0;
    const ready = await until(() => {
      pid = readPositivePid(pidFile);
      return pid > 0 || ended;
    }, 20_000);
    if (pid === 0) pid = readPositivePid(pidFile);
    expect(ready).toBe(true);
    expect(ended).toBe(false);
    expect(existsSync(pidFile)).toBe(true);
    expect(pid).toBeGreaterThan(1);
    expect(alive(pid)).toBe(true);
    const stoppedAt = Date.now();
    stop.abort();
    await settled;
    expect(Date.now() - stoppedAt).toBeLessThan(5_000);
    expect(await until(() => !alive(pid), 5_000)).toBe(true);
  } finally {
    if (!ended) {
      stop.abort();
      await settled;
    }
  }
}, 40_000);
