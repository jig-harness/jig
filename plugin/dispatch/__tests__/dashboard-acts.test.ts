/**
 * The dashboard's act route (`dashboard.acts`): absent unless the machine
 * file sets it and absent on the TCP address whatever it sets; on the
 * private socket, a plan then a send through `jig send`, refused (403, and a
 * line in the act log) for a foreign origin, a missing `Sec-Fetch-Site`, a
 * body that is not a JSON object, a reused nonce, a stale digest and an
 * ungranted login; limited to ten sends a minute and one act per target at
 * a time; `merge` refused. One check runs a real child as `jig send` to see
 * the command line it is given and the environment it runs in.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { ok } from "../../shared/outcome.ts";
import { currentMs } from "../../shared/time.ts";
import { type Dashboard, serveDashboard } from "../dashboard.ts";
import {
  type ActLine,
  actLogPath,
  readActs,
} from "../lib/dashboard-act-log.ts";
import type { ActsOptions } from "../lib/dashboard-acts.ts";
import type { ActRunner, SendRun } from "../lib/dashboard-act-send.ts";

const LISTEN = { host: "127.0.0.1", port: null } as const;
const FRONT = "https://host.example.ts.net:8443/";
const ORIGIN = "https://host.example.ts.net:8443";
const LOGIN = "me@example.com";
const ADDRESS = "drive@owner/repo#12";
const GRANT = JSON.stringify({
  "jig-harness.dev/cap/dashboard": [{ acts: true }],
});
const PLAN = [
  `jig send ${ADDRESS} answer (dry run)`,
  "  repository owner/repo",
  "  writes as  octocat, the login the forge client here is signed in as",
  "  undo       answer again; each person's latest answer counts,",
  "             so a later answer replaces this one",
  "dry run: nothing was written.",
].join("\n");

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-dash-acts-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Call {
  argv: readonly string[];
  env: Record<string, string>;
}

/** A stand-in for `jig send` that prints the plan; `hold` keeps each run open until released. */
function fakeRunner(hold = false) {
  const calls: Call[] = [];
  const pending: Array<() => void> = [];
  const run: ActRunner = async (argv, env) => {
    calls.push({ argv, env });
    if (hold) await new Promise<void>((settle) => pending.push(settle));
    const dryRun = argv.includes("--dry-run");
    const result: SendRun = {
      exit: 0,
      stdout: dryRun
        ? PLAN
        : `${PLAN.replace(" (dry run)", "").replace("\ndry run: nothing was written.", "")}\n  sent       https://example.test/c/1`,
      stderr: "",
    };
    return ok(result);
  };
  return {
    run,
    calls,
    release: () => {
      for (const settle of pending.splice(0)) settle();
    },
  };
}

interface World {
  socket: string;
  root: string;
  served: Dashboard;
  clock: { ms: number };
}

function world(
  acts: Partial<Omit<ActsOptions, "root" | "now">> | null = {},
): World {
  const dir = scratch();
  const socket = join(dir, "d.sock");
  const root = join(dir, "state");
  const clock = { ms: currentMs() };
  const served = serveDashboard({
    listen: LISTEN,
    port: 0,
    root,
    token: "fixture-token",
    socket,
    now: () => clock.ms,
    ...(acts === null
      ? {}
      : { acts: { logins: [LOGIN], front: FRONT, ...acts } }),
  });
  cleanups.push(() => served.stop());
  return { socket, root, served, clock };
}

type Headers = Record<string, string | null>;

function headers(over: Headers): Record<string, string> {
  const all: Headers = {
    origin: ORIGIN,
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
    "tailscale-user-login": "Me@Example.com",
    "tailscale-app-capabilities": GRANT,
    "x-forwarded-for": "100.64.0.9",
    ...over,
  };
  return Object.fromEntries(
    Object.entries(all).filter((e): e is [string, string] => e[1] !== null),
  );
}

function post(w: World, path: string, body: unknown, over: Headers = {}) {
  return fetch(`http://dashboard${path}`, {
    unix: w.socket,
    method: "POST",
    headers: headers(over),
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const PLAN_BODY = {
  address: ADDRESS,
  verb: "answer",
  args: ["k", "--approve"],
};

async function planned(w: World, body: unknown = PLAN_BODY) {
  const response = await post(w, "/act/plan", body);
  expect(response.status).toBe(200);
  const answer = (await response.json()) as {
    value: { plan: string; digest: string; nonce: string; exit: number };
  };
  return answer.value;
}

function acts(w: World): ActLine[] {
  const read = readActs(actLogPath(w.root));
  expect(read.ok).toBe(true);
  return read.ok ? read.value.acts : [];
}

async function expectRefused(
  response: Response,
  w: World,
  code: string,
  status = 403,
) {
  expect(response.status).toBe(status);
  const body = (await response.json()) as { failure: { code: string } };
  expect(body.failure.code).toBe(code);
  const last = acts(w).at(-1);
  expect(last?.outcome).toBe("refused");
  expect(last?.code).toBe(code);
  expect(last?.exit).toBeNull();
}

describe("where the act route exists", () => {
  it("is absent on the socket when dashboard.acts is unset", async () => {
    const w = world(null);
    expect((await post(w, "/act/plan", PLAN_BODY)).status).toBe(405);
    expect((await post(w, "/act/send", { nonce: "n" })).status).toBe(405);
    const list = await fetch("http://dashboard/acts", { unix: w.socket });
    expect(list.status).toBe(404);
    expect(existsSync(actLogPath(w.root))).toBe(false);
  });

  it("is absent on the TCP address whatever the setting", async () => {
    const fake = fakeRunner();
    const w = world({ run: fake.run });
    const base = new URL(w.served.url);
    const token = base.searchParams.get("token") ?? "";
    const at = (path: string) => `${base.origin}${path}?token=${token}`;
    const plan = await fetch(at("/act/plan"), {
      method: "POST",
      headers: headers({}),
      body: JSON.stringify(PLAN_BODY),
    });
    expect(plan.status).toBe(405);
    const list = await fetch(at("/acts"), { headers: headers({}) });
    expect(list.status).toBe(404);
    expect(fake.calls).toEqual([]);
  });
});

describe("a plan, then a send", () => {
  it("plans and sends an acceptance request through the pickup address", async () => {
    const fake = fakeRunner();
    const w = world({ run: fake.run });
    const address = "pickup@owner/repo#14";
    const plan = await planned(w, { address, verb: "accept" });
    const sent = await post(w, "/act/send", {
      nonce: plan.nonce,
      digest: plan.digest,
    });
    expect(sent.status).toBe(200);
    expect(fake.calls.map(({ argv }) => argv.slice(4))).toEqual([
      ["send", "--dry-run", address, "accept"],
      ["send", "--dry-run", address, "accept"],
      ["send", address, "accept"],
    ]);
    expect(acts(w).at(-1)).toMatchObject({
      verb: "accept",
      address,
      outcome: "sent",
    });
  });

  it("plans with a dry run, then sends that command once, without --dry-run, and logs it", async () => {
    const fake = fakeRunner();
    const w = world({
      run: fake.run,
      entry: "/plugin/jig.ts",
      environment: () => ({ PATH: "/bin", JIG_LAUNCH: "l-1", DRIVE_PR_X: "1" }),
    });
    const plan = await planned(w);
    expect(plan.plan).toBe(PLAN);
    expect(plan.digest).toBe(
      `sha256:${createHash("sha256").update(PLAN).digest("hex")}`,
    );
    expect(plan.nonce.length).toBeGreaterThan(20);
    expect(fake.calls[0]?.argv.slice(3)).toEqual([
      "/plugin/jig.ts",
      "send",
      "--dry-run",
      ADDRESS,
      "answer",
      "k",
      "--approve",
    ]);
    // A successful plan writes nothing, so it is not logged.
    expect(acts(w)).toEqual([]);

    const sent = await post(w, "/act/send", {
      nonce: plan.nonce,
      digest: plan.digest,
    });
    expect(sent.status).toBe(200);
    const answer = (await sent.json()) as {
      value: { exit: number; output: string; undo: string };
    };
    expect(answer.value.exit).toBe(0);
    expect(answer.value.undo).toBe(
      "answer again; each person's latest answer counts,\nso a later answer replaces this one",
    );
    expect(fake.calls).toHaveLength(3);
    expect(fake.calls[1]?.argv).toContain("--dry-run");
    const call = fake.calls[2] as Call;
    expect(call.argv).not.toContain("--dry-run");
    expect(call.argv.slice(4)).toEqual([
      "send",
      ADDRESS,
      "answer",
      "k",
      "--approve",
    ]);
    expect(call.env).toEqual({ PATH: "/bin", JIG_SEND_VIA: "hub" });
    const [begun, line] = acts(w);
    expect(begun).toMatchObject({ act: "send", outcome: "started" });
    expect(line).toMatchObject({
      act: "send",
      outcome: "sent",
      tailnetLogin: "Me@Example.com",
      device: "100.64.0.9",
      forgeLogin: "octocat",
      verb: "answer",
      address: ADDRESS,
      args: ["k", "--approve"],
      digest: plan.digest,
      exit: 0,
    });
    expect(line?.undo).toBe(answer.value.undo);
    expect(statSync(actLogPath(w.root)).mode & 0o777).toBe(0o600);
    expect(statSync(join(w.root, "dashboard")).mode & 0o777).toBe(0o700);
  });

  it("answers a dry run that exits non-zero with its output and no nonce", async () => {
    const w = world({
      run: async () => ok({ exit: 1, stdout: "", stderr: "refused: no" }),
    });
    const response = await post(w, "/act/plan", PLAN_BODY);
    expect(response.status).toBe(200);
    const { value } = (await response.json()) as {
      value: Record<string, unknown>;
    };
    expect(value).toEqual({ plan: "", output: "refused: no", exit: 1 });
  });

  it("reads the capability when the front encodes it as RFC 2047 words", async () => {
    const fake = fakeRunner();
    const w = world({ run: fake.run });
    const encoded = `=?utf-8?q?${GRANT.replace(/[=?_ "]/g, (c) => `=${c.charCodeAt(0).toString(16).toUpperCase()}`)}?=`;
    const response = await post(w, "/act/plan", PLAN_BODY, {
      "tailscale-app-capabilities": encoded,
    });
    expect(response.status).toBe(200);
  });
});

describe("the guard", () => {
  const cases: Array<[string, Headers, unknown, string]> = [
    [
      "another origin",
      { origin: "https://evil.example" },
      PLAN_BODY,
      "origin-refused",
    ],
    ["no origin", { origin: null }, PLAN_BODY, "origin-refused"],
    [
      "no Sec-Fetch-Site",
      { "sec-fetch-site": null },
      PLAN_BODY,
      "origin-refused",
    ],
    [
      "a cross-site fetch",
      { "sec-fetch-site": "cross-site" },
      PLAN_BODY,
      "origin-refused",
    ],
    ["a body that is not JSON", {}, "address=x", "body-refused"],
    ["a JSON body that is not an object", {}, "[1]", "body-refused"],
    [
      "a form's content type",
      { "content-type": "text/plain" },
      PLAN_BODY,
      "body-refused",
    ],
    [
      "a login not listed",
      { "tailscale-user-login": "other@example.com" },
      PLAN_BODY,
      "login-refused",
    ],
    ["no login", { "tailscale-user-login": null }, PLAN_BODY, "login-refused"],
    [
      "a listed login with no capability",
      { "tailscale-app-capabilities": null },
      PLAN_BODY,
      "login-refused",
    ],
    [
      "a listed login whose capability does not grant acts",
      {
        "tailscale-app-capabilities": JSON.stringify({
          "jig-harness.dev/cap/dashboard": [{ acts: false }],
        }),
      },
      PLAN_BODY,
      "login-refused",
    ],
  ];
  for (const [what, over, body, code] of cases)
    it(`refuses a plan with ${what} and logs the refusal`, async () => {
      const fake = fakeRunner();
      const w = world({ run: fake.run });
      await expectRefused(await post(w, "/act/plan", body, over), w, code);
      expect(fake.calls).toEqual([]);
    });

  it("refuses a send with another origin, before the nonce is spent", async () => {
    const fake = fakeRunner();
    const w = world({ run: fake.run });
    const plan = await planned(w);
    const body = { nonce: plan.nonce, digest: plan.digest };
    await expectRefused(
      await post(w, "/act/send", body, { "sec-fetch-site": null }),
      w,
      "origin-refused",
    );
    expect((await post(w, "/act/send", body)).status).toBe(200);
  });

  it("refuses a reused nonce", async () => {
    const fake = fakeRunner();
    const w = world({ run: fake.run });
    const plan = await planned(w);
    const body = { nonce: plan.nonce, digest: plan.digest };
    expect((await post(w, "/act/send", body)).status).toBe(200);
    await expectRefused(await post(w, "/act/send", body), w, "nonce-refused");
    expect(fake.calls).toHaveLength(3);
  });

  it("refuses a send whose plan changed since it was confirmed", async () => {
    let dry = 0;
    const run: ActRunner = async (argv) =>
      ok({
        exit: 0,
        stdout: argv.includes("--dry-run")
          ? `${PLAN}${dry++ === 0 ? "" : "\n  writes as  other"}`
          : "sent",
        stderr: "",
      });
    const w = world({ run });
    const plan = await planned(w);
    const sent = await post(w, "/act/send", {
      nonce: plan.nonce,
      digest: plan.digest,
    });
    expect(sent.status).toBe(409);
    expect(await sent.text()).toContain("plan-changed");
    expect(acts(w).map((l) => l.outcome)).toEqual(["started", "refused"]);
  });

  it("refuses an unknown or expired nonce", async () => {
    const fake = fakeRunner();
    const w = world({ run: fake.run });
    await expectRefused(
      await post(w, "/act/send", { nonce: "made-up", digest: "sha256:0" }),
      w,
      "nonce-refused",
    );
    const plan = await planned(w);
    w.clock.ms += 5 * 60_000;
    await expectRefused(
      await post(w, "/act/send", { nonce: plan.nonce, digest: plan.digest }),
      w,
      "nonce-refused",
    );
  });

  it("refuses a nonce sent by another login", async () => {
    const fake = fakeRunner();
    const w = world({ run: fake.run, logins: [LOGIN, "two@example.com"] });
    const plan = await planned(w);
    await expectRefused(
      await post(
        w,
        "/act/send",
        { nonce: plan.nonce, digest: plan.digest },
        { "tailscale-user-login": "two@example.com" },
      ),
      w,
      "nonce-refused",
    );
  });

  it("refuses a stale digest and spends the nonce", async () => {
    const fake = fakeRunner();
    const w = world({ run: fake.run });
    const plan = await planned(w);
    await expectRefused(
      await post(w, "/act/send", { nonce: plan.nonce, digest: "sha256:00" }),
      w,
      "digest-refused",
    );
    expect(acts(w).at(-1)?.address).toBe(ADDRESS);
    await expectRefused(
      await post(w, "/act/send", { nonce: plan.nonce, digest: plan.digest }),
      w,
      "nonce-refused",
    );
    expect(fake.calls).toHaveLength(1);
  });

  it("refuses merge, an unknown verb, an address without its repository and too many arguments", async () => {
    const fake = fakeRunner();
    const w = world({ run: fake.run });
    const plan = (body: unknown) => post(w, "/act/plan", body);
    await expectRefused(
      await plan({ address: ADDRESS, verb: "merge" }),
      w,
      "merge-refused",
    );
    expect(acts(w).at(-1)?.reason).toContain("terminal");
    await expectRefused(
      await plan({ address: ADDRESS, verb: "squash" }),
      w,
      "verb-refused",
      400,
    );
    await expectRefused(
      await plan({ address: "drive#12", verb: "drive" }),
      w,
      "address-refused",
      400,
    );
    await expectRefused(
      await plan({ ...PLAN_BODY, args: Array(17).fill("a") }),
      w,
      "args-refused",
      400,
    );
    await expectRefused(
      await plan({ ...PLAN_BODY, args: ["--", "--dry-run"] }),
      w,
      "args-refused",
      400,
    );
    await expectRefused(
      await post(
        w,
        "/act/plan",
        JSON.stringify({ ...PLAN_BODY, pad: "x".repeat(17_000) }),
      ),
      w,
      "body-too-large",
      413,
    );
    expect(fake.calls).toEqual([]);
  });

  it("answers GET /acts to a granted login alone, skipping a line that does not read", async () => {
    const fake = fakeRunner();
    const w = world({ run: fake.run });
    await post(w, "/act/plan", PLAN_BODY, { origin: null });
    appendFileSync(actLogPath(w.root), "not json\n");
    const list = (over: Headers) =>
      fetch("http://dashboard/acts", {
        unix: w.socket,
        headers: headers(over),
      });
    const granted = await list({});
    expect(granted.status).toBe(200);
    const body = (await granted.json()) as {
      value: { acts: ActLine[]; skipped: number };
    };
    expect(body.value.acts.map((a) => a.code)).toEqual(["origin-refused"]);
    expect(body.value.skipped).toBe(1);
    expect((await list({ "tailscale-app-capabilities": null })).status).toBe(
      403,
    );
    expect(
      (await list({ "tailscale-user-login": "x@example.com" })).status,
    ).toBe(403);
  });

  it("answers an act with the failure when its log cannot be written", async () => {
    const fake = fakeRunner();
    const w = world({ run: fake.run });
    const plan = await planned(w);
    // A file where the log's directory should be: the append fails.
    mkdirSync(w.root, { recursive: true });
    writeFileSync(join(w.root, "dashboard"), "");
    const sent = await post(w, "/act/send", {
      nonce: plan.nonce,
      digest: plan.digest,
    });
    expect(sent.status).toBe(500);
    const body = (await sent.json()) as { failure: { code: string } };
    expect(body.failure.code).toBe("act-log-unwritable");
  });
});

describe("the limits", () => {
  it("refuses the eleventh send in a minute and the eleventh plan", async () => {
    const fake = fakeRunner();
    const w = world({ run: fake.run });
    const plans = [];
    for (let i = 0; i < 10; i++) plans.push(await planned(w));
    await expectRefused(
      await post(w, "/act/plan", PLAN_BODY),
      w,
      "act-rate-limited",
      429,
    );
    w.clock.ms += 61_000;
    plans.push(await planned(w));
    for (const plan of plans.slice(0, 10))
      expect(
        (await post(w, "/act/send", { nonce: plan.nonce, digest: plan.digest }))
          .status,
      ).toBe(200);
    const last = plans[10] as (typeof plans)[number];
    await expectRefused(
      await post(w, "/act/send", { nonce: last.nonce, digest: last.digest }),
      w,
      "act-rate-limited",
      429,
    );
    // A refused-for-rate send keeps its nonce: a minute later it goes.
    w.clock.ms += 61_000;
    expect(
      (await post(w, "/act/send", { nonce: last.nonce, digest: last.digest }))
        .status,
    ).toBe(200);
  });

  it("refuses a second act on a target while one runs", async () => {
    const fake = fakeRunner(true);
    const w = world({ run: fake.run });
    const first = post(w, "/act/plan", PLAN_BODY);
    const deadline = currentMs() + 10_000;
    while (fake.calls.length === 0 && currentMs() < deadline)
      await Bun.sleep(10);
    expect(fake.calls).toHaveLength(1);
    await expectRefused(
      await post(w, "/act/plan", PLAN_BODY),
      w,
      "act-in-flight",
      409,
    );
    // Another target is not held.
    const other = post(w, "/act/plan", {
      ...PLAN_BODY,
      address: "drive@owner/repo#13",
    });
    while (fake.calls.length < 2 && currentMs() < deadline) await Bun.sleep(10);
    expect(fake.calls).toHaveLength(2);
    fake.release();
    expect((await first).status).toBe(200);
    expect((await other).status).toBe(200);
  });
});

describe("the real jig send child", () => {
  it("runs with no shell, without JIG_LAUNCH, with --dry-run on the plan alone", async () => {
    const dir = scratch();
    const out = join(dir, "calls.json");
    const entry = join(dir, "jig.ts");
    writeFileSync(
      entry,
      `const fs = require("node:fs");
const out = process.env.FAKE_OUT;
const calls = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : [];
calls.push({ argv: process.argv.slice(2), launch: process.env.JIG_LAUNCH ?? null, drive: process.env.DRIVE_PR_X ?? null, via: process.env.JIG_SEND_VIA ?? null });
fs.writeFileSync(out, JSON.stringify(calls));
console.log(${JSON.stringify(PLAN)});
`,
    );
    const w = world({
      entry,
      environment: () => ({
        ...process.env,
        FAKE_OUT: out,
        JIG_LAUNCH: "launch-1",
        DRIVE_PR_X: "1",
      }),
    });
    const args = ["k", "$(touch PWNED)", "a; touch PWNED2"];
    const plan = await planned(w, { ...PLAN_BODY, args });
    expectSpawnExit({ exitCode: plan.exit, stdout: plan.plan, stderr: "" }, 0);
    expect(plan.plan).toBe(`${PLAN}\n`);
    const sent = await post(w, "/act/send", {
      nonce: plan.nonce,
      digest: plan.digest,
    });
    const answer = (await sent.json()) as {
      value: { exit: number; output: string };
    };
    expectSpawnExit(
      { exitCode: answer.value.exit, stdout: answer.value.output, stderr: "" },
      0,
    );
    const calls = JSON.parse(readFileSync(out, "utf8")) as Array<{
      argv: string[];
      launch: string | null;
      drive: string | null;
      via: string | null;
    }>;
    expect(calls).toEqual([
      {
        argv: ["send", "--dry-run", ADDRESS, "answer", ...args],
        launch: null,
        drive: null,
        via: "hub",
      },
      {
        argv: ["send", "--dry-run", ADDRESS, "answer", ...args],
        launch: null,
        drive: null,
        via: "hub",
      },
      {
        argv: ["send", ADDRESS, "answer", ...args],
        launch: null,
        drive: null,
        via: "hub",
      },
    ]);
    expect(existsSync(join(process.cwd(), "PWNED"))).toBe(false);
    expect(existsSync(join(process.cwd(), "PWNED2"))).toBe(false);
  });
});
