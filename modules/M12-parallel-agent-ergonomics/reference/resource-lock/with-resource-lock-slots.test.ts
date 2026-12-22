import { afterAll, expect, test } from "bun:test";
import {
  expectSpawnExit,
  expectSpawnExited,
} from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  appendFileSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A lock is a symlink that names a pid, so it dangles: existsSync would follow it.
const exists = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};
const scratch = mkdtempSync(join(tmpdir(), "jig-lock-slots-test-")),
  gate = join(import.meta.dir, "with-resource-lock.ts");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
// A file, not `bun -e`, so Bun passes on `--exclusive` rather than reading it.
const wrapper = join(scratch, "probed-lock.ts");
// The lock with the host's reading replaced by PROBE: a HostLoad as JSON, or
// "throw" for a reading that fails.
const probed = `import {main} from ${JSON.stringify(gate)};
const probe = () => { if (process.env.PROBE === "throw") throw new Error("no reading"); return JSON.parse(process.env.PROBE); };
try { process.exitCode = await main(process.argv.slice(2), process.env, process.platform, probe); }
catch (error) { console.error("ERROR: " + error.message); process.exitCode = 2; }`;
// ERRLOG also gets every line the lock says, so a test can see a wait begin.
const probedWithLog = probed.replace(
  "const probe",
  `if (process.env.ERRLOG) { const say = console.error; console.error = (...a) => { require("node:fs").appendFileSync(process.env.ERRLOG, a.join(" ") + "\\n"); say(...a); }; }\nconst probe`,
);
writeFileSync(wrapper, probedWithLog);
const idle = JSON.stringify({ load1: 0, cores: 64, availableBytes: 2 ** 40 });
const busy = JSON.stringify({ load1: 100, cores: 4, availableBytes: 2 ** 40 });
const environment = (extra: Record<string, string>) => ({
  ...process.env,
  HOME: scratch,
  USERPROFILE: scratch,
  CI: "",
  RESOURCE_LOCK_BYPASS: "",
  LOCK_ROOT: scratch,
  LOCK_TIMEOUT: "10",
  LOCK_POLL: "0.02",
  LOCK_SLOTS: "",
  LOCK_STATIC_SLOTS: "",
  LOCK_RUN_COST: "",
  LOCK_TARGET_UTIL: "",
  LOCK_MIN_MEM_GB: "",
  ERRLOG: "",
  PROBE: idle,
  ...extra,
});
const spawn = (args: string[], env: Record<string, string>) =>
  Bun.spawn([process.execPath, wrapper, ...args], {
    env: environment(env),
    stdout: "pipe",
    stderr: "pipe",
  });
const run = async (args: string[], env: Record<string, string>) => {
  const proc = spawn(args, env);
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
};
const lockFile = (name: string) => join(scratch, `jig-lock.${name}`);
/** Hold `path` the way a holder publishes it, owned by this live process. */
const hold = (path: string) => {
  if (process.platform === "win32") writeFileSync(path, String(process.pid));
  else symlinkSync(String(process.pid), path);
};
const owner = (path: string) =>
  process.platform === "win32"
    ? readFileSync(path, "utf8")
    : readlinkSync(path);
/** The lock files `name` left behind: none once every holder has gone. */
const leftovers = (name: string) =>
  readdirSync(scratch).filter((file) => file.startsWith(`jig-lock.${name}`));
/** The most ENTER lines open at once in `log`. */
function widest(log: string): number {
  let inside = 0,
    most = 0;
  for (const line of log.trim().split("\n")) {
    if (line.startsWith("ENTER")) most = Math.max(most, ++inside);
    if (line.startsWith("EXIT")) inside--;
  }
  return most;
}
// Inside the lock: log ENTER, then stay until the GATE file exists, then log
// EXIT. The test opens the gate once the contender it watches has waited.
const barrier = `const fs=require('node:fs');fs.appendFileSync(process.env.LOG,'ENTER '+process.argv[1]+'\\n');const end=Date.now()+20000;while(Date.now()<end&&!fs.existsSync(process.env.GATE))await Bun.sleep(20);fs.appendFileSync(process.env.LOG,'EXIT '+process.argv[1]+'\\n');`;
const logged = (sleepMs: number) =>
  `const fs=require('node:fs');fs.appendFileSync(process.env.LOG,'ENTER '+process.argv[1]+'\\n');await Bun.sleep(${sleepMs});fs.appendFileSync(process.env.LOG,'EXIT '+process.argv[1]+'\\n');`;
/** Poll until `done` holds, failing past the deadline. */
async function until(done: () => boolean, what: string, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

test("runs up to the slot ceiling hold the lock at once, and one beyond waits for a free slot", async () => {
  const log = join(scratch, "ceiling.log"),
    gateFile = join(scratch, "ceiling.gate"),
    waits = join(scratch, "ceiling.waits");
  appendFileSync(log, "");
  appendFileSync(waits, "");
  const start = (id: string, extra: Record<string, string> = {}) =>
    spawn([process.execPath, "-e", barrier, id], {
      LOCK_NAME: "ceiling",
      LOCK_SLOTS: "2",
      LOCK_STATIC_SLOTS: "1",
      LOG: log,
      GATE: gateFile,
      ...extra,
    });
  const entered = () => readFileSync(log, "utf8").match(/ENTER/g)?.length ?? 0;
  const children = [start("A"), start("B")];
  await until(() => entered() === 2, "two runs inside the lock");
  children.push(start("C", { ERRLOG: waits }));
  await until(
    () => readFileSync(waits, "utf8").includes("waiting for 'ceiling'"),
    "the third run to wait",
  );
  expect(entered()).toBe(2);
  appendFileSync(gateFile, "");
  await Promise.all(
    children.map((c, i) => expectSpawnExited(c, 0, `child ${i}`)),
  );
  const text = readFileSync(log, "utf8");
  expect(text.match(/ENTER/g)?.length).toBe(3);
  expect(widest(text)).toBe(2);
  expect(leftovers("ceiling")).toEqual([]);
});

test("with the predicted load above the target a run waits beside free slots, naming the load and the holder", async () => {
  hold(lockFile("loaded"));
  try {
    const r = await run([process.execPath, "-e", ""], {
      LOCK_NAME: "loaded",
      LOCK_SLOTS: "4",
      LOCK_TIMEOUT: "1",
      PROBE: busy,
    });
    expectSpawnExit(r, 3);
    // The holder started just now, so its cost counts on top of the load.
    expect(r.stderr).toContain(
      "predicted load 104.0 + 4 for one more run exceeds 3.4",
    );
    expect(r.stderr).toContain(`pid ${process.pid}`);
    expect(exists(lockFile("loaded-slot-1"))).toBe(false);
  } finally {
    rmSync(lockFile("loaded"));
  }
  // The first run is admitted however loaded the host is.
  const first = await run([process.execPath, "-e", "console.log('ran')"], {
    LOCK_NAME: "loaded",
    LOCK_SLOTS: "4",
    LOCK_TIMEOUT: "0",
    PROBE: busy,
  });
  expectSpawnExit(first, 0);
  expect(first.stdout.trim()).toBe("ran");
});

// Each admission test bounds its children by LOCK_TIMEOUT and `until`; this
// covers those deadlines and the cleanup after them on a slow machine.
const ADMISSION_TEST_MS = 60_000;
const idleCores = (cores: number) =>
  JSON.stringify({ load1: 0, cores, availableBytes: 2 ** 40 });

test(
  "a fresh heavy run counts at its own recorded cost against a discounted run",
  async () => {
    const log = join(scratch, "mixed-full.log"),
      gateFile = join(scratch, "mixed-full.gate");
    appendFileSync(log, "");
    // A cost of 8 is not the fallback (4), under which 4 + 0.25 would fit 6.8.
    const holder = spawn([process.execPath, "-e", barrier, "full"], {
      LOCK_NAME: "mixed-full",
      LOCK_SLOTS: "4",
      LOCK_RUN_COST: "8",
      PROBE: idleCores(8),
      LOG: log,
      GATE: gateFile,
    });
    try {
      await until(
        () => readFileSync(log, "utf8").includes("ENTER full"),
        "full holder to enter",
      );
      const small = await run([process.execPath, "-e", ""], {
        LOCK_NAME: "mixed-full",
        LOCK_SLOTS: "4",
        LOCK_RUN_COST: "0.25",
        LOCK_TIMEOUT: "1",
        PROBE: idleCores(8),
      });
      expectSpawnExit(small, 3);
      expect(small.stderr).toContain(
        "predicted load 8.0 + 0.25 for one more run exceeds 6.8",
      );
    } finally {
      appendFileSync(gateFile, "");
      await expectSpawnExited(holder, 0, "full holder");
    }
    expect(leftovers("mixed-full")).toEqual([]);
  },
  ADMISSION_TEST_MS,
);

test(
  "two fresh small runs both count, each at its own recorded cost, against a full run",
  async () => {
    const log = join(scratch, "mixed-small.log"),
      gateFile = join(scratch, "mixed-small.gate");
    appendFileSync(log, "");
    const holders = ["S1", "S2"].map((id) =>
      spawn([process.execPath, "-e", barrier, id], {
        LOCK_NAME: "mixed-small",
        LOCK_SLOTS: "4",
        LOCK_RUN_COST: "0.25",
        PROBE: idleCores(8),
        LOG: log,
        GATE: gateFile,
      }),
    );
    const full = (extra: Record<string, string>) =>
      run([process.execPath, "-e", "console.log('ran')"], {
        LOCK_NAME: "mixed-small",
        LOCK_SLOTS: "4",
        LOCK_RUN_COST: "4",
        PROBE: idleCores(8),
        ...extra,
      });
    try {
      await until(
        () => (readFileSync(log, "utf8").match(/ENTER/g)?.length ?? 0) === 2,
        "two small holders to enter",
      );
      // 0.25 + 0.25 + 4 = 4.5 is over 8 × 0.55 = 4.4; with either cost
      // dropped, 4.25 would fit.
      const over = await full({ LOCK_TARGET_UTIL: "0.55", LOCK_TIMEOUT: "1" });
      expectSpawnExit(over, 3);
      expect(over.stderr).toContain(
        "predicted load 0.5 + 4 for one more run exceeds 4.4",
      );
      // The same 4.5 fits 8 × 0.85 = 6.8; the fallback for both would not.
      const fits = await full({});
      expectSpawnExit(fits, 0);
      expect(fits.stdout.trim()).toBe("ran");
    } finally {
      appendFileSync(gateFile, "");
      await Promise.all(
        holders.map((c, i) => expectSpawnExited(c, 0, `small holder ${i}`)),
      );
    }
    expect(leftovers("mixed-small")).toEqual([]);
  },
  ADMISSION_TEST_MS,
);

test(
  "a holder with no current recorded cost counts at the default or the caller's cost, whichever is greater",
  async () => {
    const record = `${lockFile("older-cost")}.holder`;
    const older = {
      hostId: "",
      host: "",
      bootId: "",
      pid: process.pid,
      start: "",
      workspace: scratch,
    };
    const denied = async (cost: string, cores: number) => {
      const r = await run([process.execPath, "-e", ""], {
        LOCK_NAME: "older-cost",
        LOCK_SLOTS: "4",
        LOCK_RUN_COST: cost,
        LOCK_TIMEOUT: "1",
        PROBE: idleCores(cores),
      });
      expectSpawnExit(r, 3);
      return r.stderr;
    };
    hold(lockFile("older-cost"));
    try {
      writeFileSync(record, JSON.stringify(older));
      expect(await denied("0.25", 4)).toContain(
        "predicted load 4.0 + 0.25 for one more run exceeds 3.4",
      );
      expect(await denied("8", 16)).toContain(
        "predicted load 8.0 + 8 for one more run exceeds 13.6",
      );
      // A record written before the lock is another holder's, whatever its cost.
      writeFileSync(record, JSON.stringify({ ...older, runCost: 0.25 }));
      const earlier = new Date(Date.now() - 60_000);
      utimesSync(record, earlier, earlier);
      expect(await denied("0.25", 4)).toContain(
        "predicted load 4.0 + 0.25 for one more run exceeds 3.4",
      );
    } finally {
      rmSync(record, { force: true });
      rmSync(lockFile("older-cost"), { force: true });
    }
  },
  ADMISSION_TEST_MS,
);

test(
  "admission counts a fresh holder above the arriving run's slot ceiling",
  async () => {
    const name = "mixed-ceilings";
    const first = lockFile(name);
    const second = `${first}-slot-1`;
    const log = `${first}.log`;
    const gateFile = `${first}.gate`;
    hold(first);
    hold(second);
    appendFileSync(log, "");
    const heavy = spawn([process.execPath, "-e", barrier, "heavy"], {
      LOCK_NAME: name,
      LOCK_SLOTS: "4",
      LOCK_RUN_COST: "8",
      LOG: log,
      GATE: gateFile,
    });
    try {
      await until(
        () => readFileSync(log, "utf8").includes("ENTER heavy"),
        "heavy holder",
      );
      rmSync(second);
      const arriving = await run([process.execPath, "-e", ""], {
        LOCK_NAME: name,
        LOCK_SLOTS: "2",
        LOCK_RUN_COST: "0.25",
        LOCK_TIMEOUT: "0",
        PROBE: idleCores(8),
      });
      expectSpawnExit(arriving, 3);
      expect(arriving.stderr).toContain("predicted load 12.0 + 0.25");
    } finally {
      appendFileSync(gateFile, "");
      rmSync(first, { force: true });
      rmSync(second, { force: true });
      await expectSpawnExited(heavy, 0, "heavy holder");
    }
  },
  ADMISSION_TEST_MS,
);

// The probed lock with `node:fs` patched by `patch` before the lock loads it.
const patched = (file: string, patch: string) => {
  const path = join(scratch, file);
  writeFileSync(
    path,
    `const fs = require("node:fs");\n${patch}\n${probed.replace(/^import \{main\} from (.*);$/m, "const {main} = await import($1);")}`,
  );
  return path;
};
const runWrapper = (path: string, env: Record<string, string>) =>
  Bun.spawnSync([process.execPath, path, process.execPath, "-e", ""], {
    env: environment(env),
  });

// Another run tries for a slot at the two instants the holder's cost could be
// missed: right after its slot appears, and right after it lets the admission
// lock go. The holder is stopped meanwhile, so neither attempt is a race.
const boundary = patched(
  "boundary-lock.ts",
  `const slot = process.env.WATCHED;
const attempt = (when) => {
  const r = Bun.spawnSync([process.execPath, ${JSON.stringify(wrapper)}, process.execPath, "-e", ""], { env: { ...process.env, LOCK_SLOTS: "4", LOCK_RUN_COST: "0.25", LOCK_TIMEOUT: "0", PROBE: ${JSON.stringify(idleCores(8))} } });
  fs.appendFileSync(process.env.LOG, JSON.stringify({ when, code: r.exitCode, said: r.stderr.toString() }) + "\\n");
};
for (const name of ["symlinkSync", "linkSync"]) {
  const publish = fs[name];
  fs[name] = (from, to) => { publish(from, to); if (to === slot) attempt("published"); };
}
const remove = fs.rmSync;
let released = false;
fs.rmSync = (path, options) => {
  remove(path, options);
  if (!released && path === process.env.ADMISSION) { released = true; attempt("released"); }
};`,
);
for (const { title, name, slots, taken } of [
  { title: "slot 0", name: "edge-first", slots: "4", taken: "" },
  { title: "the single slot", name: "edge-single", slots: "1", taken: "" },
  { title: "slot 1", name: "edge-next", slots: "4", taken: "-slot-1" },
])
  test(
    `a run arriving as a heavy run takes ${title} never misses its cost`,
    () => {
      const log = join(scratch, `${name}.log`);
      // Slot 1 is only tried while another run holds slot 0.
      if (taken) {
        hold(lockFile(name));
        writeFileSync(
          `${lockFile(name)}.holder`,
          JSON.stringify({
            host: "",
            start: "",
            pid: process.pid,
            runCost: 0.25,
          }),
        );
      }
      try {
        const heavy = runWrapper(boundary, {
          LOCK_NAME: name,
          LOCK_SLOTS: slots,
          LOCK_RUN_COST: "8",
          WATCHED: `${lockFile(name)}${taken}`,
          ADMISSION: `${lockFile(name)}.admission`,
          LOG: log,
        });
        expectSpawnExit(heavy, 0);
      } finally {
        if (taken) {
          rmSync(`${lockFile(name)}.holder`);
          rmSync(lockFile(name));
        }
      }
      const attempts = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      // Counted at the fallback cost instead, the heavy run would leave room.
      expect(attempts).toMatchObject([
        { when: "published", code: 3 },
        {
          when: "released",
          code: 3,
          said: expect.stringContaining(
            `predicted load ${taken ? "8.3" : "8.0"} + 0.25 for one more run exceeds 6.8`,
          ),
        },
      ]);
      expect(leftovers(name)).toEqual([]);
    },
    ADMISSION_TEST_MS,
  );

test(
  "a holder record that can be neither written nor cleaned up leaves the admission lock free",
  () => {
    const broken = patched(
      "broken-record-lock.ts",
      `const fail = (path) => { if (path.includes(".admission.holder")) throw Object.assign(new Error("EIO"), { code: "EIO" }); };
const write = fs.writeFileSync, remove = fs.rmSync;
fs.writeFileSync = (path, ...rest) => { fail(String(path)); write(path, ...rest); };
fs.rmSync = (path, options) => { fail(String(path)); remove(path, options); };`,
    );
    hold(lockFile("unrecorded"));
    try {
      const r = runWrapper(broken, {
        LOCK_NAME: "unrecorded",
        LOCK_SLOTS: "4",
      });
      expectSpawnExit(r, 0);
      expect(leftovers("unrecorded")).toEqual(["jig-lock.unrecorded"]);
    } finally {
      for (const file of leftovers("unrecorded")) rmSync(join(scratch, file));
    }
  },
  ADMISSION_TEST_MS,
);

test(
  "with no load average no holder's cost is read",
  () => {
    const log = join(scratch, "no-load.log");
    const watched = patched(
      "watched-lock.ts",
      `const open = fs.openSync;
fs.openSync = (path, ...rest) => { if (path === process.env.WATCHED) fs.appendFileSync(process.env.LOG, "read\\n"); return open(path, ...rest); };`,
    );
    // The first sweep also judges slot 0 by its record, so count the reads.
    const reads = (load1: number | null) => {
      writeFileSync(log, "");
      hold(lockFile("no-load"));
      try {
        const r = runWrapper(watched, {
          LOCK_NAME: "no-load",
          LOCK_SLOTS: "4",
          WATCHED: `${lockFile("no-load")}.holder`,
          LOG: log,
          PROBE: JSON.stringify({ load1, cores: 64, availableBytes: 2 ** 40 }),
        });
        expectSpawnExit(r, 0);
      } finally {
        rmSync(lockFile("no-load"));
      }
      return readFileSync(log, "utf8").match(/read/g)?.length ?? 0;
    };
    expect(reads(0) - reads(null)).toBe(1);
  },
  ADMISSION_TEST_MS,
);

test("a load reading that fails admits, so the slot ceiling decides", async () => {
  hold(lockFile("broken"));
  try {
    const r = await run(
      [
        process.execPath,
        "-e",
        `require('node:fs').lstatSync(${JSON.stringify(lockFile("broken-slot-1"))});console.log('slot 1 held')`,
      ],
      {
        LOCK_NAME: "broken",
        LOCK_SLOTS: "2",
        LOCK_TIMEOUT: "2",
        PROBE: "throw",
      },
    );
    expectSpawnExit(r, 0);
    expect(r.stdout.trim()).toBe("slot 1 held");
  } finally {
    rmSync(lockFile("broken"));
  }
  expect(leftovers("broken")).toEqual([]);
});

test("a lock an earlier version took under the lock's own name keeps slot 0, and the next run takes slot 1", async () => {
  hold(lockFile("earlier"));
  try {
    const r = await run(
      [
        process.execPath,
        "-e",
        `const fs=require('node:fs');console.log(['earlier','earlier-slot-1'].map(n=>{try{fs.lstatSync(${JSON.stringify(scratch)}+'/jig-lock.'+n);return n}catch{return '-'}}).join(' '))`,
      ],
      { LOCK_NAME: "earlier", LOCK_SLOTS: "4" },
    );
    expectSpawnExit(r, 0);
    expect(r.stdout.trim()).toBe("earlier earlier-slot-1");
    expect(owner(lockFile("earlier"))).toBe(String(process.pid));
    expect(exists(lockFile("earlier-slot-1"))).toBe(false);
  } finally {
    rmSync(lockFile("earlier"));
  }
});

test("a dead holder of a slot, of the admission lock or of an exclusive announcement is reclaimed, never wedging the queue", async () => {
  const dead = Bun.spawn([process.execPath, "-e", ""], {
    stdout: "ignore",
    stderr: "ignore",
  });
  await dead.exited;
  hold(lockFile("stale"));
  const leftover = (path: string) =>
    process.platform === "win32"
      ? writeFileSync(path, String(dead.pid))
      : symlinkSync(String(dead.pid), path);
  try {
    for (const file of ["stale.exclusive", "stale.admission", "stale-slot-1"])
      leftover(lockFile(file));
    const r = await run(
      [
        process.execPath,
        "-e",
        `require('node:fs').lstatSync(${JSON.stringify(lockFile("stale-slot-1"))});console.log('slot 1 held')`,
      ],
      { LOCK_NAME: "stale", LOCK_SLOTS: "2", LOCK_TIMEOUT: "5" },
    );
    expectSpawnExit(r, 0);
    expect(r.stdout.trim()).toBe("slot 1 held");
    expect(leftovers("stale")).toEqual(["jig-lock.stale"]);
  } finally {
    rmSync(lockFile("stale"));
    for (const file of ["stale.exclusive", "stale.admission", "stale-slot-1"])
      rmSync(lockFile(file), { force: true });
  }
});

test("an exclusive holder waits for every slot and, given up on, leaves none taken", async () => {
  hold(lockFile("gc-slot-3"));
  try {
    const r = await run(["--exclusive", "--", process.execPath, "-e", ""], {
      LOCK_NAME: "gc",
      LOCK_TIMEOUT: "0",
    });
    expectSpawnExit(r, 3);
    expect(r.stderr).toContain(
      `could not acquire lock 'gc' within 0s (held by pid ${process.pid}`,
    );
    expect(leftovers("gc")).toEqual(["jig-lock.gc-slot-3"]);
  } finally {
    rmSync(lockFile("gc-slot-3"));
  }
});

test("an exclusive holder holds every slot while it runs, and a run started meanwhile waits for it", async () => {
  const log = join(scratch, "exclusive.log"),
    inside = join(scratch, "exclusive.inside");
  appendFileSync(log, "");
  const collector = spawn(
    [
      "--exclusive",
      "--",
      process.execPath,
      "-e",
      `const fs=require('node:fs');fs.appendFileSync(process.env.LOG,'ENTER X\\n');fs.writeFileSync(${JSON.stringify(inside)}+'.part',['x','x-slot-63','x.exclusive'].map(n=>{try{fs.lstatSync(${JSON.stringify(scratch)}+'/jig-lock.'+n);return n}catch{return '-'}}).join(' '));fs.renameSync(${JSON.stringify(inside)}+'.part',${JSON.stringify(inside)});await Bun.sleep(800);fs.appendFileSync(process.env.LOG,'EXIT X\\n');`,
    ],
    { LOCK_NAME: "x", LOG: log },
  );
  await until(() => exists(inside), "the exclusive holder to start");
  expect(readFileSync(inside, "utf8")).toBe("x x-slot-63 x.exclusive");
  const suite = await run([process.execPath, "-e", logged(0), "S"], {
    LOCK_NAME: "x",
    LOG: log,
  });
  await expectSpawnExited(collector, 0, "exclusive holder");
  expectSpawnExit(suite, 0);
  expect(suite.stderr).toContain("an exclusive holder takes every slot");
  expect(readFileSync(log, "utf8")).toBe("ENTER X\nEXIT X\nENTER S\nEXIT S\n");
  expect(leftovers("x")).toEqual([]);
});

test("two exclusive holders take turns rather than deadlock", async () => {
  const log = join(scratch, "turns.log");
  appendFileSync(log, "");
  const children = ["A", "B"].map((id) =>
    spawn(["--exclusive", "--", process.execPath, "-e", logged(200), id], {
      LOCK_NAME: "turns",
      LOG: log,
    }),
  );
  await Promise.all(
    children.map((c, i) => expectSpawnExited(c, 0, `holder ${i}`)),
  );
  expect(widest(readFileSync(log, "utf8"))).toBe(1);
  expect(leftovers("turns")).toEqual([]);
});

for (const env of [
  { LOCK_SLOTS: "0" },
  { LOCK_SLOTS: "65" },
  { LOCK_SLOTS: "two" },
  { LOCK_STATIC_SLOTS: "yes" },
  { LOCK_TARGET_UTIL: "0" },
  { LOCK_TARGET_UTIL: "5" },
  { LOCK_RUN_COST: "-1" },
  { LOCK_MIN_MEM_GB: "lots" },
] as Record<string, string>[])
  test(`usage ${JSON.stringify(env)}`, async () =>
    expectSpawnExit(await run([process.execPath, "-e", ""], env), 2));
