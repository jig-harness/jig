/**
 * The wake preserves installed context and budgets a fallback from the
 * machine file. A systemd job is run as systemd runs it, its drop-ins
 * applied: a drop-in's credential wrapper is what the woken tick runs, and a
 * drop-in the waiter cannot reproduce leaves the tick unstarted.
 */
import { expect, it } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import type { tickCall, wakeDoctorCheck } from "../lib/wake-tick.ts";

function call(
  files: Record<string, string | null>,
  launcher: Record<string, string | null> = {},
  dropIns: Array<{ path: string; text: string }> = [],
): Awaited<ReturnType<typeof tickCall>> {
  return scenario(files, launcher, dropIns, "plan");
}

function scenario<T>(
  files: Record<string, string | null>,
  launcher: Record<string, string | null>,
  dropIns: Array<{ path: string; text: string }>,
  mode: "plan" | "doctor" | "wait",
  credential?: string | null | { text: string; mode: number },
  waitOverrides?: {
    systemdRun?: string;
    wrapper?: string | null;
    reason?: string;
    requester?: string;
  },
): T {
  const home = mkdtempSync(join(tmpdir(), "wake-call-"));
  try {
    if (mode === "wait") {
      if (credential === null) mkdirSync(join(home, "tracker.cred"));
      else if (typeof credential === "string")
        writeFileSync(join(home, "tracker.cred"), credential);
      else if (credential !== undefined) {
        writeFileSync(join(home, "tracker.cred"), credential.text);
        chmodSync(join(home, "tracker.cred"), credential.mode);
      }
      writeFileSync(
        join(home, "systemd-run"),
        waitOverrides?.systemdRun ?? SYSTEMD_RUN,
        { mode: 0o700 },
      );
      if (waitOverrides?.wrapper !== null)
        writeFileSync(
          join(home, "wrapper"),
          waitOverrides?.wrapper ?? WRAPPER,
          { mode: 0o700 },
        );
    }
    const source = [
      'import { mock } from "bun:test";',
      'import { mkdirSync, readFileSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'mkdirSync(process.env.HOME + "/.jig");',
      'writeFileSync(process.env.HOME + "/.jig/dispatch.yaml", "repositories: []\\nworkspace_timeout: 4h\\nruntime_timeout: 1m\\n");',
      "const scheduler = await import(" +
        JSON.stringify(resolve(import.meta.dir, "../../runtime/scheduler.ts")) +
        ");",
      "mock.module(" +
        JSON.stringify(resolve(import.meta.dir, "../../runtime/scheduler.ts")) +
        ", () => ({",
      "...scheduler,",
      'detectScheduler: () => ({ ok: true, value: "systemd" }),',
      "snapshotScheduler: async (_, spec) => ({ ok: true, value: { scheduler: 'systemd', spec, files: " +
        JSON.stringify(files) +
        ", launcher: Object.fromEntries(Object.entries(" +
        JSON.stringify(launcher) +
        ").map(([name, text]) => [join(scheduler.launcherDirectory(spec), name), text])) } }),",
      "}));",
      "const dropIns = await import(" +
        JSON.stringify(
          resolve(import.meta.dir, "../../runtime/systemd-dropins.ts"),
        ) +
        ");",
      "mock.module(" +
        JSON.stringify(
          resolve(import.meta.dir, "../../runtime/systemd-dropins.ts"),
        ) +
        ", () => ({",
      "...dropIns,",
      "readDropIns: async () => ({ ok: true, value: " +
        JSON.stringify(
          dropIns.map(({ path, text }) => ({
            path,
            text: text.replaceAll("/fixture-home", home),
          })),
        ) +
        " }),",
      `userSpecifiers: (unit) => ({ home: ${mode === "wait" ? "process.env.HOME" : '"/home/someone"'}, user: "someone", uid: "1000", unit }),`,
      "}));",
      "const { tickCall, wakeDoctorCheck, wakeTickHere, tickWakeDir } = await import(" +
        JSON.stringify(resolve(import.meta.dir, "../lib/wake-tick.ts")) +
        ");",
      mode === "plan"
        ? 'console.log(JSON.stringify(await tickCall("/repo")));'
        : mode === "doctor"
          ? "console.log(JSON.stringify(await wakeDoctorCheck()));"
          : [
              'const dir = tickWakeDir("/repo");',
              'writeFileSync(join(process.env.HOME, "wake-dir.txt"), dir);',
              `const result = await wakeTickHere("/repo", ${JSON.stringify(waitOverrides?.reason ?? "fixture")}, ${JSON.stringify(waitOverrides?.requester ?? "wake")});`,
              "const { pendingRequests } = await import(" +
                JSON.stringify(
                  resolve(import.meta.dir, "../../shared/wake.ts"),
                ) +
                ");",
              'const turnsPath = join(process.env.HOME, "turns.log");',
              'const turns = (() => { try { return readFileSync(turnsPath, "utf8").trim().split("\\n"); } catch { return []; } })();',
              'console.log(JSON.stringify({ result, pending: pendingRequests(dir).length, log: readFileSync(join(dir, "last-run.log"), "utf8"), turns }));',
            ].join("\n"),
    ].join("\n");
    const result = Bun.spawnSync([process.execPath, "-e", source], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        JIG_HOME: join(home, ".jig"),
        JIG_WAKE_COMMAND: "",
        PATH:
          mode === "wait" ? `${home}:${process.env.PATH}` : process.env.PATH,
      },
      timeout: 10_000,
    });
    expectSpawnExit(result, 0);
    return JSON.parse(result.stdout.toString());
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// Model the manager boundary: only a credential property makes the file
// visible inside the service, and a missing source leaves it unavailable.
const SYSTEMD_RUN = `#!/bin/sh
set -eu
started_by=
wake_pulls=
while [ "$1" != -- ]; do
  case "$1" in
    --setenv=JIG_STARTED_BY) started_by="$JIG_STARTED_BY" ;;
    --setenv=JIG_WAKE_PULLS) wake_pulls="$JIG_WAKE_PULLS" ;;
    --property=LoadCredentialEncrypted=tracker:*)
      export CREDENTIALS_DIRECTORY="$HOME/credentials"
      rm -rf "$CREDENTIALS_DIRECTORY"
      mkdir "$CREDENTIALS_DIRECTORY"
      source=${"$"}{1#--property=LoadCredentialEncrypted=tracker:}
      if [ -f "$source" ]; then
        cp "$source" "$CREDENTIALS_DIRECTORY/tracker"
      fi
      ;;
  esac
  shift
done
shift
export JIG_STARTED_BY="$started_by"
if [ -n "$wake_pulls" ]; then
  export JIG_WAKE_PULLS="$wake_pulls"
else
  unset JIG_WAKE_PULLS
fi
exec "$@"
`;

const WRAPPER = `#!/bin/sh
set -eu
[ "$#" -eq 4 ]
[ "$1" = dispatch ]
[ "$2" = --apply ]
[ "$3" = --repo ]
[ "$4" = /repo ]
[ "$JIG_STARTED_BY" = wake ]
[ "$(cat "$CREDENTIALS_DIRECTORY/tracker")" = fixture-only ]
`;

it("keeps a partial timer installation unstarted", () => {
  const result = call({
    "jig-dispatch.service": "[Service]\nExecStart=/broken\n",
    "jig-dispatch.timer": null,
  });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.failure.reason).toContain("installed timer");
});

it.each(["launcher.ts", "bunfig.toml"])(
  "keeps a timer missing %s unstarted",
  (missing) => {
    const result = call(
      {
        "jig-dispatch.service":
          '[Unit]\nDescription=Dispatch\n[Service]\nExecStart="/bun" "/launcher/launcher.ts" "--" "dispatch" "--apply"\n',
        "jig-dispatch.timer": "[Timer]\nOnUnitActiveSec=5min\n",
      },
      {
        "launcher.ts": "launcher",
        "bunfig.toml": "preload = []",
        [missing]: null,
      },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.reason).toContain("installed timer");
  },
);

it("gives a timer-free tick the configured workspace and runtime budget", () => {
  const result = call({
    "jig-dispatch.service": null,
    "jig-dispatch.timer": null,
  });
  expect(result).toMatchObject({ ok: true });
  // Four launch opens and the follow-ups' two, of four hours each, eight runtime calls and a minute's grace.
  if (result.ok)
    expect(result.value.timeoutSec).toBe((4 + 2) * 4 * 3600 + 8 * 60 + 60);
});

it("runs a complete installed timer", () => {
  const result = call(
    {
      "jig-dispatch.service":
        '[Unit]\nDescription=Dispatch\n[Service]\nExecStart="/bun" "/launcher/launcher.ts" "--" "dispatch" "--apply"\n',
      "jig-dispatch.timer": "[Timer]\nOnUnitActiveSec=5min\n",
    },
    { "launcher.ts": "launcher", "bunfig.toml": "preload = []" },
  );
  expect(result.ok).toBe(true);
  if (result.ok)
    expect(result.value.argv).toEqual([
      "/bun",
      "/launcher/launcher.ts",
      "--",
      "dispatch",
      "--apply",
      "--repo",
      "/repo",
    ]);
});

const UNIT =
  '[Unit]\nDescription=Dispatch\n[Service]\nExecStart="/bun" "/launcher/launcher.ts" "--" "dispatch" "--apply"\nEnvironment="JIG_LAUNCHER_DEADLINE_SEC=600"\n';
const TIMER = "[Timer]\nOnUnitActiveSec=5min\n";
const LAUNCHER = { "launcher.ts": "launcher", "bunfig.toml": "preload = []" };
const conf = (text: string) => ({
  path: "/home/someone/.config/systemd/user/jig-dispatch.service.d/secrets.conf",
  text,
});

it("runs the command a drop-in puts in place of the timer's, with the tick's arguments", () => {
  const result = call(
    { "jig-dispatch.service": UNIT, "jig-dispatch.timer": TIMER },
    LAUNCHER,
    [
      conf(
        "[Service]\nExecStart=\nExecStart=%h/bin/with-op --set jig-dispatch -- %h/.local/bin/jig dispatch --apply\nEnvironment=EXTRA=1\n",
      ),
    ],
  );
  expect(result).toMatchObject({ ok: true });
  if (result.ok) {
    expect(result.value.argv).toEqual([
      "/home/someone/bin/with-op",
      "--set",
      "jig-dispatch",
      "--",
      "/home/someone/.local/bin/jig",
      "dispatch",
      "--apply",
      "--repo",
      "/repo",
    ]);
    expect(result.value.env).toMatchObject({
      EXTRA: "1",
      JIG_LAUNCHER_DEADLINE_SEC: "600",
      JIG_LAUNCHER_ROLE: "wake",
      // A command the drop-in names may set its own role: the tick still learns the wake waiter started it.
      JIG_STARTED_BY: "wake",
    });
    expect(result.value.timeoutSec).toBe(660);
  }
});

it.each([
  [
    "it cannot reproduce",
    "[Service]\nEnvironmentFile=/etc/dispatch.env\n",
    "EnvironmentFile=",
  ],
  [
    "whose command does not end with the job's arguments",
    "[Service]\nExecStart=\nExecStart=/bin/with-op /home/someone/.local/bin/jig dispatch\n",
    "does not end with the job's 2 arguments",
  ],
])(
  "starts no tick for a drop-in %s, and leaves the request for the timer",
  (_, text, reason) => {
    const result = call(
      { "jig-dispatch.service": UNIT, "jig-dispatch.timer": TIMER },
      LAUNCHER,
      [conf(text)],
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.reason).toContain(reason);
      expect(result.failure.reason).toContain("left for the timer's next tick");
    }
  },
);

it("plans a systemd wake for a timer's file-backed credential and wrapper", () => {
  const result = call(
    { "jig-dispatch.service": UNIT, "jig-dispatch.timer": TIMER },
    LAUNCHER,
    [
      conf(
        "[Service]\nLoadCredentialEncrypted=tracker:/etc/tracker.cred\nExecStart=\nExecStart=/bin/wrapper dispatch --apply\n",
      ),
    ],
  );
  expect(result).toMatchObject({
    ok: true,
    value: {
      argv: ["/bin/wrapper", "dispatch", "--apply", "--repo", "/repo"],
      credentials: [
        {
          id: "tracker",
          directive: "LoadCredentialEncrypted",
          source: "/etc/tracker.cred",
        },
      ],
    },
  });
});

it("accepts portable characters in a literal credential source path", () => {
  const result = call(
    { "jig-dispatch.service": UNIT, "jig-dispatch.timer": TIMER },
    LAUNCHER,
    [
      conf(
        "[Service]\nLoadCredentialEncrypted=tracker:/etc/credential+production@host.cred\nExecStart=\nExecStart=/bin/wrapper dispatch --apply\n",
      ),
    ],
  );
  expect(result).toMatchObject({
    ok: true,
    value: {
      credentials: [{ source: "/etc/credential+production@host.cred" }],
    },
  });
});

it.skipIf(process.platform === "win32").each([
  ["%h/tracker.cred", 0, "taking 1 requests"],
  ["/fixture-home/%Q/tracker.cred", 1, "the specifier %Q"],
])("handles credential source specifiers in %s", (source, pending, note) => {
  const result = scenario<{ pending: number; log: string }>(
    { "jig-dispatch.service": UNIT, "jig-dispatch.timer": TIMER },
    LAUNCHER,
    [
      conf(
        `[Service]\nLoadCredentialEncrypted=tracker:${source}\nExecStart=\nExecStart=/fixture-home/wrapper dispatch --apply\n`,
      ),
    ],
    "wait",
    "fixture-only",
  );
  expect(result.pending).toBe(pending);
  expect(result.log).toContain(note);
});

it.skipIf(process.platform === "win32").each([
  ["fixture-only", 0, "taking 1 requests"],
  [undefined, 1, "left for the timer's next tick"],
  [null, 1, "LoadCredentialEncrypted= requires a regular file"],
  [
    { text: "fixture-only", mode: 0o000 },
    1,
    "LoadCredentialEncrypted= credential source is unavailable",
  ],
])(
  "runs the wrapper through systemd only with its credential (%s)",
  (credential, pending, note) => {
    const result = scenario<{ pending: number; log: string }>(
      { "jig-dispatch.service": UNIT, "jig-dispatch.timer": TIMER },
      LAUNCHER,
      [
        conf(
          "[Service]\nLoadCredentialEncrypted=tracker:/fixture-home/tracker.cred\nExecStart=\nExecStart=/fixture-home/wrapper dispatch --apply\n",
        ),
      ],
      "wait",
      credential,
    );
    expect(result.pending).toBe(pending);
    expect(result.log).toContain(note);
  },
);

it("reports unreadable credential metadata separately from a nonregular source", () => {
  const result = scenario<Awaited<ReturnType<typeof wakeDoctorCheck>>>(
    { "jig-dispatch.service": UNIT, "jig-dispatch.timer": TIMER },
    LAUNCHER,
    [
      conf(
        "[Service]\nLoadCredentialEncrypted=tracker:/dev/null/credential\nExecStart=\nExecStart=/bin/wrapper dispatch --apply\n",
      ),
    ],
    "doctor",
  );
  expect(result).toMatchObject({ id: "dispatch:wake", status: "warn" });
  expect(result.detail).toContain("credential source metadata is unavailable");
  expect(result.detail).not.toContain("requires a regular file");
});

it("reports what disabled wakes in the dispatch health check", () => {
  const result = scenario<Awaited<ReturnType<typeof wakeDoctorCheck>>>(
    { "jig-dispatch.service": UNIT, "jig-dispatch.timer": TIMER },
    LAUNCHER,
    [
      conf(
        "[Service]\nLoadCredentialEncrypted=tracker:/etc/tracker.cred\nEnvironmentFile=/etc/dispatch.env\n",
      ),
    ],
    "doctor",
  );
  expect(result).toMatchObject({ id: "dispatch:wake", status: "warn" });
  expect(result.detail).toContain("waking is off");
  expect(result.detail).toContain("EnvironmentFile=");
});

it.skipIf(process.platform === "win32")(
  "leaves a wake pending and logs the unsupported service setting",
  () => {
    const result = scenario<{ pending: number; log: string }>(
      { "jig-dispatch.service": UNIT, "jig-dispatch.timer": TIMER },
      LAUNCHER,
      [
        conf(
          "[Service]\nLoadCredentialEncrypted=tracker:/fixture-home/tracker.cred\nTimeoutStartSec=10\n",
        ),
      ],
      "wait",
      "fixture-only",
    );
    expect(result.pending).toBe(1);
    expect(result.log).toContain("TimeoutStartSec=");
    expect(result.log).toContain("left for the timer's next tick");
  },
);

it.skipIf(process.platform === "win32")(
  "retries a retained wake on the next turn through an actual credential-backed waiter after a non-zero tick exit",
  () => {
    const retryWrapper = `#!/bin/sh
set -eu
[ "$(cat "$CREDENTIALS_DIRECTORY/tracker")" = fixture-only ]
[ "$JIG_WAKE_PULLS" = "example-org/example-repo#19" ]
printf '%s %s\\n' "$JIG_STARTED_BY" "$JIG_WAKE_PULLS" >> "$HOME/turns.log"
dir="$(cat "$HOME/wake-dir.txt")"
if [ ! -f "$HOME/turn1-done" ]; then
  : > "$HOME/turn1-done"
  mkdir -p "$dir/pending"
  printf 'send: retry drive@example-org/example-repo#19\\nwake:retry' > "$dir/pending/999999999999999-retry"
  printf '0\\n' > "$dir/started"
  exit 1
fi
exit 0
`;
    const out = scenario<{
      result: { ok: boolean; value?: string };
      pending: number;
      turns: string[];
    }>(
      { "jig-dispatch.service": UNIT, "jig-dispatch.timer": TIMER },
      LAUNCHER,
      [
        conf(
          "[Service]\nLoadCredentialEncrypted=tracker:/fixture-home/tracker.cred\nExecStart=\nExecStart=/fixture-home/wrapper dispatch --apply\n",
        ),
      ],
      "wait",
      "fixture-only",
      {
        wrapper: retryWrapper,
        reason: "send: drive drive@example-org/example-repo#19",
        requester: "wake:send",
      },
    );
    expect(out.result).toEqual({ ok: true, value: "idle" });
    expect(out.pending).toBe(0);
    expect(out.turns).toEqual([
      "wake:send example-org/example-repo#19",
      "wake:retry example-org/example-repo#19",
    ]);
  },
);

it.skipIf(process.platform === "win32").each([
  ["systemd-run fails before starting", { systemdRun: "#!/bin/sh\nexit 1\n" }],
  ["the wrapper is missing", { wrapper: null }],
])("keeps the wake pending when %s", (_, waitOverrides) => {
  const out = scenario<{
    result: { ok: boolean; value?: string };
    pending: number;
  }>(
    { "jig-dispatch.service": UNIT, "jig-dispatch.timer": TIMER },
    LAUNCHER,
    [
      conf(
        "[Service]\nLoadCredentialEncrypted=tracker:/fixture-home/tracker.cred\nExecStart=\nExecStart=/fixture-home/wrapper dispatch --apply\n",
      ),
    ],
    "wait",
    "fixture-only",
    waitOverrides,
  );
  expect(out.result).toEqual({ ok: true, value: "failed" });
  expect(out.pending).toBe(1);
});
