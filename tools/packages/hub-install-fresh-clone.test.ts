// Scope: what installer commands say before writing anything from a clone
// where machine tools or generated files are missing.
import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";

import {
  AGENT_HOME,
  bubblewrapArgs,
  isolationProbeCommand,
  SETPRIV,
  systemMounts,
  systemTops,
} from "../../packages/harness/src/isolation-command.ts";
import { runCommand, type Runner } from "../hub-install/commands.ts";
import { prepareAccounts } from "../hub-install/hub.ts";
import {
  INSTALL_MARKER_TEXT,
  layoutWith,
  pathsOf,
} from "../hub-install/layout.ts";
import {
  BUBBLEWRAP,
  checkPrograms,
  SYSTEM_TOOLS,
} from "../hub-install/machine-tools.ts";
import { checkMachine } from "../hub-install/machine.ts";

const ROOT = join(import.meta.dir, "../..");
const LEFT_OUT = new Set(["generated", "node_modules", "__tests__", "dist"]);

/** A clone with its dependencies and without its generated files. */
function freshClone(): string {
  const clone = mkdtempSync(join(tmpdir(), "jig-fresh-clone-"));
  for (const part of [
    "lib",
    "package.json",
    "packages/dispatcher",
    "packages/hub",
    "packages/protocol",
    "plugin/shared",
    "tools/hub-install",
  ])
    cpSync(join(ROOT, part), join(clone, part), {
      recursive: true,
      filter: (path) => !LEFT_OUT.has(basename(path)),
    });
  mkdirSync(join(clone, "node_modules/@jig"), { recursive: true });
  symlinkSync(
    join(clone, "packages/protocol"),
    join(clone, "node_modules/@jig/protocol"),
  );
  return clone;
}

/** What the command says from this clone, without a command of its own. */
function ownerChores(cwd: string): string {
  const child = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "--no-install",
      "tools/hub-install/owner-chores.ts",
      "status",
    ],
    { cwd },
  );
  expectSpawnExit(child, 2);
  return `${child.stdout}${child.stderr}`;
}

test("owner-chores says what to run in a clone where nothing is generated", () => {
  const clone = freshClone();
  try {
    expect(ownerChores(clone)).toBe(
      "This clone has no generated files yet. Run `bun run generate` in it as its owner, without sudo, and then this command again.\n",
    );
    // With them, the command itself answers: here it misses an option.
    expect(ownerChores(ROOT)).toStartWith("usage: ");
  } finally {
    rmSync(clone, { recursive: true, force: true });
  }
});

test("preflight reports missing tools and independent path conflicts in one read-only run", () => {
  if (process.platform !== "linux") return;
  const dir = mkdtempSync(join(tmpdir(), "jig-machine-check-"));
  const layout = layoutWith({
    etcDir: join(dir, "etc"),
    hubHome: join(dir, "var/hub"),
    agentsHome: join(dir, "var/agents"),
    systemdDir: join(dir, "systemd"),
    tmpfilesDir: join(dir, "tmpfiles"),
    lockFile: join(dir, "lock"),
    marker: join(dir, "marker"),
  });
  const paths = pathsOf(layout);
  try {
    mkdirSync(layout.systemdDir);
    const emptyPath = join(dir, "bin");
    mkdirSync(emptyPath);
    writeFileSync(paths.hubUnit, "[Unit]\nDescription=Foreign hub\n");
    writeFileSync(paths.frontUnit, "[Unit]\nDescription=Foreign front\n");
    const snapshot = () => ({
      contents: readdirSync(dir, { recursive: true }).sort(),
      hub: readFileSync(paths.hubUnit, "utf8"),
      front: readFileSync(paths.frontUnit, "utf8"),
    });
    const before = snapshot();
    const machine = new URL("../hub-install/machine.ts", import.meta.url)
      .pathname;
    const ran = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "--no-install",
        "-e",
        `import { cli } from "./lib/cli.ts";
       import { checkMachine } from ${JSON.stringify(machine)};
       cli(() => { checkMachine({ layout: ${JSON.stringify(layout)} }); return 0; });`,
      ],
      {
        cwd: ROOT,
        env: { ...process.env, PATH: emptyPath },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expectSpawnExit(ran, 2);
    const said = ran.stderr.toString();
    expect(said).toContain("The Hub installer needs these prerequisites");
    for (const [name, step] of [
      ["sudo", "Install sudo"],
      ["git", "Install Git"],
      ["Tailscale", "Install Tailscale"],
      ["GitHub CLI (gh)", "Install GitHub CLI"],
      ["Agent CLI", "reinstall it system-wide"],
    ]) {
      const row = said
        .split("\n")
        .find((line) => line.startsWith(`  - ${name}:`));
      expect(row).toContain(step);
    }
    expect(said).toContain(`  - ${paths.hubUnit}:`);
    expect(said).toContain(`  - ${paths.frontUnit}:`);
    expect(snapshot()).toEqual(before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the machine prerequisites in the guide name the programs the installer checks", () => {
  const guide = readFileSync(
    join(import.meta.dir, "../hub-install/README.md"),
    "utf8",
  ).split("## Run the installer")[0];
  for (const program of [
    ...Object.keys(SYSTEM_TOOLS),
    "systemctl",
    "bun",
    "gh",
    "claude",
    "codex",
    "tailscale",
    BUBBLEWRAP,
  ])
    expect(guide).toContain(`\`${program}\``);
});

const testLinux = test.skipIf(process.platform !== "linux");
const TRUSTED_BUN = "/usr/bin/false";
const TRUSTED_AGENT = "/usr/bin/printf";
const ACCOUNTS = {
  hub: { name: "jig-hub", uid: 2101, gid: 3101, home: "/unused/hub" },
  agents: { name: "jig-agents", uid: 2102, gid: 3102, home: "/unused/agents" },
};

function mapRealpath(from: string, to: string, missing?: string) {
  const realpath = fs.realpathSync;
  return spyOn(fs, "realpathSync").mockImplementation(
    new Proxy(realpath, {
      apply(target, receiver, [file, ...options]) {
        return Reflect.apply(target, receiver, [
          file === from ? to : file === missing ? "/nonexistent" : file,
          ...options,
        ]);
      },
    }),
  );
}

function probePrograms({
  denied = "",
  bun = TRUSTED_BUN,
  outsideSudoPath = false,
} = {}) {
  const identities: string[] = [];
  const problems: string[] = [];
  // Represent a root-owned Bun symlink in a directory hidden by ProtectHome
  // without writing there or requiring the test process to own root files.
  using _path = mapRealpath("/home/fixture-bun", TRUSTED_BUN);
  using _which = spyOn(Bun, "which").mockImplementation((name) =>
    name === "claude" ? "/usr/local/bin/claude" : "/usr/bin/true",
  );
  const runner: Runner = (command, options) => {
    // Without -k, so that sudo can use the sign-in it remembers.
    expect(command.slice(0, 4)).toEqual(["sudo", "--", "/bin/sh", "-c"]);
    // Execute the check's shell loop. Model sudo's lookup and the two
    // service identities without running sudo or changing the host's IDs.
    const shell = `
command() {
  if [ "$2" = claude ]; then
    [ "$HIDE_CLAUDE" = no ] || return 1
    printf '%s\n' ${TRUSTED_AGENT}
  else
    printf '%s\n' /usr/bin/true
  fi
}
check_as() {
  printf '%s:%s:%s:%s\n' "$2" "$4" "$5" "$6" >&2
  uid=$2
  shift 8
  [ "$1" = -r ] && [ "$3" = -a ] && [ "$4" = -x ] && [ "$2" = "$5" ] &&
    [ "$uid:$2" != "$DENIED" ]
}
`;
    const script = command[4] ?? "";
    const ran = runCommand(
      [
        "/bin/sh",
        "-c",
        shell + script.replaceAll("/usr/bin/setpriv", "check_as"),
        ...command.slice(5),
      ],
      {
        ...options,
        env: { DENIED: denied, HIDE_CLAUDE: outsideSudoPath ? "yes" : "no" },
      },
    );
    identities.push(...ran.stderr.trim().split("\n").filter(Boolean));
    return ran;
  };

  const executable = process.execPath;
  process.execPath = bun;
  try {
    const { agents } = checkPrograms(
      runner,
      ACCOUNTS,
      "claude",
      (name, reason) => {
        if (reason !== undefined) problems.push(`${name}: ${reason}`);
      },
    );
    return { agents, problems, identities };
  } finally {
    process.execPath = executable;
  }
}

testLinux("preflight refuses an agent CLI that jig-agents cannot read", () => {
  const { agents, problems } = probePrograms({
    denied: `2102:${TRUSTED_AGENT}`,
  });
  expect(agents).toEqual([]);
  expect(problems.join("\n")).toContain(
    `at ${TRUSTED_AGENT} cannot be read and executed by jig-agents`,
  );
});

testLinux("preflight tries access under each service UID and GID", () => {
  const { agents, identities } = probePrograms();
  expect(agents).toEqual(["claude"]);
  const hub = "2101:3101:--clear-groups:--no-new-privs";
  const agent = "2102:3102:--clear-groups:--no-new-privs";
  expect(identities).toEqual([hub, agent, agent, agent, agent]);
});

testLinux("preflight reports which service account cannot read Bun", () => {
  const { problems } = probePrograms({ denied: `2101:${TRUSTED_BUN}` });
  expect(problems.join("\n")).toContain(
    `Bun: at ${TRUSTED_BUN} cannot be read and executed by jig-hub.`,
  );
});

testLinux("preflight refuses readable Bun hidden by ProtectHome", () => {
  const { problems } = probePrograms({ bun: "/home/fixture-bun" });
  expect(problems.join("\n")).toContain(
    "Bun: at /home/fixture-bun is hidden from the hub service by systemd's ProtectHome",
  );
});

testLinux(
  "preflight names a protected PATH location when sudo cannot find the agent CLI",
  () => {
    const { agents, problems } = probePrograms({ outsideSudoPath: true });
    expect(agents).toEqual([]);
    expect(problems.join("\n")).toContain(
      "at /usr/local/bin/claude is outside the protected install's PATH",
    );
    expect(problems.join("\n")).toContain("for example under /usr/bin");
  },
);

function isolationLayout(dir: string) {
  return layoutWith({
    etcDir: join(dir, "etc"),
    hubHome: join(dir, "hub"),
    agentsHome: join(dir, "agents"),
    systemdDir: join(dir, "systemd"),
    tmpfilesDir: join(dir, "tmpfiles"),
    lockFile: join(dir, "lock"),
    marker: join(dir, "marker"),
  });
}

testLinux("preflight reports the failure of the actual isolation probe", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-isolation-check-"));
  const layout = isolationLayout(dir);
  using _path = mapRealpath(BUBBLEWRAP, "/usr/bin/true");
  const runner: Runner = ([program]) => ({
    exitCode: 1,
    stdout: "",
    stderr: program === BUBBLEWRAP ? "namespace probe refused" : "",
  });
  try {
    writeFileSync(layout.marker, INSTALL_MARKER_TEXT);
    expect(() => checkMachine({ layout, runner })).toThrow(
      /Agent isolation: bubblewrap could not start the agent isolation \(namespace probe refused\).*tools\/hub-install\/README\.md/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

testLinux(
  "the isolation probe uses the managed attempt's namespace flags and mounts",
  () => {
    const { links, shown } = systemTops();
    const mounts = [
      ...shown,
      ...systemMounts(),
      { at: AGENT_HOME, access: "scratch" as const },
    ];
    expect(isolationProbeCommand()).toEqual([
      BUBBLEWRAP,
      ...bubblewrapArgs(links, mounts, "/"),
      "--",
      "/bin/true",
    ]);
  },
);

/** What preflight reports on a machine where only the installing person can
 * start the isolation, and the isolation commands it ran. */
function probeIsolation({
  hasAccount = true,
  hasSudo = true,
  missing = "",
  missingTool = "",
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jig-isolation-account-"));
  const layout = isolationLayout(dir);
  const probes: string[][] = [];
  using _path = mapRealpath(BUBBLEWRAP, "/usr/bin/true", missing);
  using _which = spyOn(Bun, "which").mockImplementation((name) =>
    name === missingTool ? null : "/usr/bin/true",
  );
  const runner: Runner = (command) => {
    const ran = (exitCode: number, stdout = "", stderr = "") => ({
      exitCode,
      stdout,
      stderr,
    });
    if (command.includes(BUBBLEWRAP)) {
      probes.push([...command]);
      return command[0] === "sudo"
        ? ran(1, "", "namespace limit of the account")
        : ran(0);
    }
    if (command[0] === "getent")
      return hasAccount && command.at(-1) === "jig-agents"
        ? ran(0, `jig-agents:x:2102:3102::${layout.agentsHome}:/bin/false\n`)
        : ran(2);
    if (command[0] === "sudo" && hasSudo)
      return ran(0, "ok /usr/bin/true\n".repeat((command.length - 6) / 4));
    return ran(1);
  };
  try {
    writeFileSync(layout.marker, INSTALL_MARKER_TEXT);
    let said = "";
    try {
      checkMachine({ layout, runner, agent: "claude" });
    } catch (error) {
      said = (error as Error).message;
    }
    return { said, probes };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Not every sudo policy searches the directory it is in.
const RUNUSER = Bun.which("runuser", { PATH: "/usr/sbin:/usr/bin" }) ?? "";

testLinux("preflight names a missing runuser once", () => {
  const { said, probes } = probeIsolation({ missingTool: "runuser" });
  expect(said).toContain("  - runuser: not found. Install util-linux");
  expect(said).not.toContain("Agent isolation:");
  expect(probes).toEqual([isolationProbeCommand()]);
});

testLinux("preflight tries the isolation as jig-agents once it exists", () => {
  const { said, probes } = probeIsolation();
  expect(probes).toEqual([
    [
      ...["sudo", "--", RUNUSER, "-u", "jig-agents", "--"],
      ...isolationProbeCommand(),
    ],
  ]);
  expect(said).toMatch(
    /Agent isolation: .*\(namespace limit of the account\)\. This was checked as jig-agents\./,
  );
});

testLinux(
  "preflight tries the isolation as the installing person while it cannot use the account",
  () => {
    for (const state of [{ hasAccount: false }, { hasSudo: false }]) {
      const { said, probes } = probeIsolation(state);
      expect(probes).toEqual([isolationProbeCommand()]);
      expect(said).not.toContain("Agent isolation:");
    }
  },
);

testLinux(
  "preflight wants setpriv at the one place where its checks and attempts use it",
  () => {
    const { said, probes } = probeIsolation({ missing: SETPRIV });
    expect(said).toContain(
      "  - setpriv: /usr/bin/setpriv does not exist or cannot be read. Install util-linux",
    );
    // The access check depends on it, so it does not blame the programs.
    expect(said).not.toContain("cannot be read and executed by");
    expect(said).not.toContain("Service account access");
    expect(probes).toEqual([isolationProbeCommand()]);
  },
);

testLinux(
  "a first install tries the isolation as jig-agents before it starts a service",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-isolation-first-"));
    const layout = isolationLayout(dir);
    const ids = `${process.getuid?.()}:${process.getgid?.()}`;
    const homes = new Map<string, string>();
    const steps: string[] = [];
    let refusal = "namespace limit of the account";
    let managerFails = false;
    using _path = mapRealpath(BUBBLEWRAP, "/usr/bin/true");
    const runner: Runner = (command) => {
      const ran = (exitCode: number, stdout = "", stderr = "") => ({
        exitCode,
        stdout,
        stderr,
      });
      const name = command.at(-1) ?? "";
      if (command[0] === "getent") {
        const home = homes.get(name);
        return home === undefined
          ? ran(2)
          : ran(0, `${name}:x:${ids}::${home}:/usr/sbin/nologin\n`);
      }
      if (command.includes(BUBBLEWRAP)) {
        expect(command.join(" ")).toContain("runuser -u jig-agents -- ");
        steps.push("isolation");
        return ran(refusal === "" ? 0 : 1, "", refusal);
      }
      steps.push(command.slice(0, 2).join(" "));
      if (command[0] === "systemctl") {
        expect(command[2]).toBe(`user@${process.getuid?.()}.service`);
        if (managerFails) return ran(1, "", "the manager was refused");
      }
      if (command[0] === "useradd")
        homes.set(name, command[command.indexOf("--home-dir") + 1] ?? "");
      return ran(0, "yes\n");
    };
    try {
      expect(() => prepareAccounts(runner, layout)).toThrow(
        /\(namespace limit of the account\)\. This was checked as jig-agents\..*This run started no Jig service\./,
      );
      expect(steps).toEqual([
        "useradd --system",
        "useradd --system",
        "loginctl enable-linger",
        "loginctl show-user",
        // Its processes count towards the account's limits.
        "systemctl start",
        "isolation",
      ]);
      managerFails = true;
      steps.length = 0;
      expect(() => prepareAccounts(runner, layout)).toThrow(
        /user manager of jig-agents did not start \(the manager was refused\)\..*This run started no Jig service\./,
      );
      expect(steps.at(-1)).toBe("systemctl start");
      managerFails = false;
      // Once the machine allows it, the same command goes on from there.
      refusal = "";
      expect(prepareAccounts(runner, layout).agents.name).toBe("jig-agents");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
