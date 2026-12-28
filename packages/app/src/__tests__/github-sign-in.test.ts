// Scope: signing in to GitHub through the Hub's GitHub App: the device code,
// the renewal of the token from its refresh token, and what every act does
// once GitHub no longer accepts the sign-in.
import { expect, test } from "bun:test";
import { CredentialVault, type VaultHost } from "../credential-vault.ts";
import { CredentialsView } from "../credentials-view.ts";
import { GitHubError, gitHubReason } from "../github.ts";
import type { FrontFetch } from "../github-sign-in.ts";
import { openDocument, until } from "./dom.ts";
import { hello } from "./fixtures.ts";
import {
  newCredential,
  REPO,
  TOKEN,
  vaultFixture,
} from "./personal-fixtures.ts";

const HOUR = 3_600_000;
const choice = { owners: "", dispatchTo: "factory" };

/** One lock at a time by name, as every tab of a browser shares them. */
function browserLocks(): LockManager {
  let last: Promise<unknown> = Promise.resolve();
  return {
    request: (_name: string, _options: LockOptions, work: () => unknown) => {
      const turn = last.then(work);
      last = turn.catch(() => undefined);
      return turn;
    },
  } as unknown as LockManager;
}

/** The front as the page sees it, standing in for GitHub's device flow. */
class FakeFront {
  /** How many token questions answer "pending" first. */
  pending = 1;
  /** GitHub took the App's access back. */
  revoked = false;
  issued = 0;
  readonly asked: { path: string; body: Record<string, string> }[] = [];
  /** Holds each renewal's answer back until it resolves. */
  gate: Promise<void> | undefined;
  readonly #used = new Set<string>();
  /** Every refresh token given out and not taken back yet. */
  readonly #live = new Set<string>();

  token = () => `ghu_${String(this.issued).padStart(36, "t")}`;

  readonly fetch: FrontFetch = async (path, init) => {
    const body = JSON.parse(String(init.body)) as Record<string, string>;
    this.asked.push({ path, body });
    if (path === "/github/device/code")
      return Response.json({
        device_code: "device1",
        user_code: "WDJB-MJHT",
        verification_uri: "https://github.com/login/device",
        expires_in: 900,
        interval: 5,
      });
    if (body.grant_type !== "refresh_token" && this.pending > 0) {
      this.pending -= 1;
      return Response.json({ error: "authorization_pending" });
    }
    if (body.grant_type === "refresh_token") {
      const refresh = body.refresh_token ?? "";
      if (this.revoked || !this.#live.has(refresh) || this.#used.has(refresh))
        return Response.json({ error: "bad_refresh_token" });
      this.#used.add(refresh);
      if (this.gate !== undefined) {
        // The page hangs up when its request is aborted.
        const { signal } = init;
        await Promise.race([
          this.gate,
          new Promise((_, reject) =>
            signal?.addEventListener("abort", () => reject(signal.reason)),
          ),
        ]);
      }
    }
    this.issued += 1;
    const issued = `ghr_${String(this.issued).padStart(76, "r")}`;
    this.#live.add(issued);
    return Response.json({
      access_token: this.token(),
      expires_in: 28_800,
      refresh_token: issued,
      refresh_token_expires_in: 15_811_200,
      token_type: "bearer",
    });
  };
}

function signInFixture(host: Partial<VaultHost> = {}) {
  const front = new FakeFront();
  const held: { github?: ReturnType<typeof vaultFixture>["github"] } = {};
  /** GitHub refuses a token of a sign-in it took back. */
  const transport: NonNullable<VaultHost["transport"]> = async (url, init) => {
    const github = held.github;
    if (!github) throw new Error("no GitHub yet");
    const bearer = new Headers(init.headers).get("authorization") ?? "";
    if (front.revoked && bearer.includes("ghu_")) {
      github.calls.push({ method: init.method ?? "GET", url, init });
      return Response.json({ message: "Bad credentials" }, { status: 401 });
    }
    return github.fetch(url, init);
  };
  const fixture = vaultFixture({
    front: front.fetch,
    sleep: async () => undefined,
    transport,
    phone: () => false,
    ...host,
  });
  held.github = fixture.github;
  /** The same browser's second tab. */
  const secondTab = () =>
    new CredentialVault({
      storage: fixture.storage,
      unlock: fixture.unlock,
      phone: () => false,
      address: () => ({ protocol: "https:", hostname: "relay.example" }),
      transport,
      front: front.fetch,
      wall: () => fixture.time.wall,
      elapsed: () => fixture.time.elapsed,
      ...host,
    });
  return { front, secondTab, ...fixture };
}

const bearers = (calls: { init: RequestInit }[]) =>
  calls.map(({ init }) => new Headers(init.headers).get("authorization"));

const renewals = (front: FakeFront) =>
  front.asked.filter(({ body }) => body.grant_type === "refresh_token").length;

/** The settings as a page shows them, painted again with each change. */
function shown(vault: CredentialVault) {
  const view = new CredentialsView(vault, () => false);
  vault.subscribe(() => view.update());
  const button = (words: string) => {
    const found = [...view.root.querySelectorAll("button")].find(
      ({ textContent }) => textContent === words,
    );
    if (!found) throw new Error(`No button "${words}"`);
    return found;
  };
  return { root: view.root, button };
}

async function signedIn(host: Partial<VaultHost> = {}, unlock = true) {
  const fixture = signInFixture(host);
  fixture.vault.bind(hello);
  await fixture.vault.setUnlock(unlock);
  const code = await fixture.vault.startSignIn();
  if (!code) throw new Error(String(fixture.vault.state.problem));
  expect(await fixture.vault.finishSignIn(code, choice)).toBe(true);
  return fixture;
}

test("a person signs in with a code at GitHub, without making a token", async () => {
  const { vault, front, storage, github } = await signedIn();
  expect(front.asked.map(({ path }) => path)).toEqual([
    "/github/device/code",
    "/github/access-token",
    "/github/access-token",
  ]);
  // The page never names the App: the front does.
  expect(front.asked.every(({ body }) => body.client_id === undefined)).toBe(
    true,
  );
  expect(vault.accountFor(REPO)?.login).toBe("Person");
  expect(bearers(github.calls)).toEqual([`Bearer ${front.token()}`]);
  // Both tokens are kept encrypted, like a pasted one.
  expect(storage.text).toContain("sealed");
  expect(storage.text).not.toContain("ghu_");
  expect(storage.text).not.toContain("ghr_");
  expect(JSON.stringify(vault.state)).not.toContain("ghu_");
});

test("the token renews from its refresh token without a new sign-in, once for acts at the same time", async () => {
  const { vault, front, time, github } = await signedIn();
  const first = front.token();
  // Hours later the person unlocks the kept tokens again.
  time.wall += 8 * HOUR - 4 * 60_000;
  await vault.unlock();
  const account = vault.accountFor(REPO);
  await Promise.all([account?.door.pull(REPO, 8), account?.door.pull(REPO, 8)]);
  expect(
    front.asked.filter(({ body }) => body.grant_type === "refresh_token"),
  ).toHaveLength(1);
  const renewed = front.token();
  expect(renewed).not.toBe(first);
  expect(bearers(github.calls).slice(-2)).toEqual([
    `Bearer ${renewed}`,
    `Bearer ${renewed}`,
  ]);
  // The renewed pair is what the next unlock opens.
  vault.lock();
  await vault.unlock();
  await vault.accountFor(REPO)?.door.pull(REPO, 8);
  expect(bearers(github.calls).at(-1)).toBe(`Bearer ${renewed}`);
  expect(
    front.asked.filter(({ body }) => body.grant_type === "refresh_token"),
  ).toHaveLength(1);
});

test("once GitHub takes the sign-in back, every act stops with a plain message and none writes as anyone else", async () => {
  const fixture = await signedIn();
  const { vault, front, github } = fixture;
  // A pasted token answers for every other owner.
  github.user = { id: 42, login: "Other" };
  expect(await vault.add({ ...newCredential, owners: "", token: TOKEN })).toBe(
    false,
  );
  expect(
    await vault.add({ ...newCredential, owners: "another", token: TOKEN }),
  ).toBe(true);
  front.revoked = true;
  const before = github.calls.length;
  const act = vault.accountFor(REPO)?.door.postComment(REPO, 8, "Done.");
  const refused = await act?.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(refused).toBeInstanceOf(GitHubError);
  expect((refused as GitHubError).code).toBe("signed-out");
  expect(gitHubReason(refused as GitHubError)).toContain(
    "Sign in with GitHub again",
  );
  // Only the refused request went out, with the sign-in's own token.
  expect(bearers(github.calls.slice(before))).toEqual([
    `Bearer ${front.token()}`,
  ]);
  expect(github.writes.length).toBeLessThanOrEqual(1);
  expect(github.comments).toEqual([]);

  // When the token has to be renewed, the refused renewal sends nothing.
  fixture.time.wall += 8 * HOUR;
  await vault.unlock();
  const after = github.calls.length;
  await expect(
    vault.accountFor(REPO)?.door.pull(REPO, 8),
  ).rejects.toMatchObject({
    code: "signed-out",
  });
  expect(github.calls.length).toBe(after);
});

test("a lock or a forget during a renewal keeps nothing and opens nothing", async () => {
  for (const end of ["lock", "forget"] as const) {
    const { vault, front, time, storage } = await signedIn();
    time.wall += 8 * HOUR;
    await vault.unlock();
    const kept = storage.text;
    const gate = Promise.withResolvers<void>();
    front.gate = gate.promise;
    const act = vault.accountFor(REPO)?.door.pull(REPO, 8);
    const refused = expect(act).rejects.toThrow();
    while (renewals(front) === 0) await Bun.sleep(1);
    vault[end]();
    gate.resolve();
    await refused;
    await Bun.sleep(5);
    expect(vault.state.status).toBe(end === "lock" ? "locked" : "empty");
    expect(vault.accountFor(REPO)).toBeUndefined();
    if (end === "lock") expect(storage.text).toBe(kept);
    else expect(storage.text).not.toContain("sealed");
  }
});

test("a lock or a forget while the renewed pair is sealed stores nothing", async () => {
  for (const end of ["lock", "forget"] as const) {
    const { vault, time, storage, unlock } = await signedIn();
    const sealing = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const open = unlock.open.bind(unlock);
    unlock.open = async (handle) => {
      const key = await open(handle);
      return {
        open: key.open,
        seal: async (plain, context) => {
          sealing.resolve();
          await gate.promise;
          return await key.seal(plain, context);
        },
      };
    };
    time.wall += 8 * HOUR;
    await vault.unlock();
    const kept = storage.text;
    const refused = expect(
      vault.accountFor(REPO)?.door.pull(REPO, 8),
    ).rejects.toThrow();
    await sealing.promise;
    vault[end]();
    gate.resolve();
    await refused;
    expect(vault.state.status).toBe(end === "lock" ? "locked" : "empty");
    expect(vault.accountFor(REPO)).toBeUndefined();
    if (end === "lock") expect(storage.text).toBe(kept);
    else expect(storage.text).not.toContain("sealed");
  }
});

test("two accounts that renew at the same time both keep their new tokens", async () => {
  const { vault, front, time, github } = await signedIn();
  github.user = { id: 42, login: "Other" };
  const code = await vault.startSignIn();
  if (!code) throw new Error(String(vault.state.problem));
  expect(await vault.finishSignIn(code, { ...choice, owners: "another" })).toBe(
    true,
  );
  const act = () =>
    Promise.all(vault.state.accounts.map(({ door }) => door.pull(REPO, 8)));
  for (const passes of [1, 2]) {
    time.wall += 8 * HOUR;
    await vault.unlock();
    await act();
    expect(renewals(front)).toBe(2 * passes);
    vault.lock();
  }
});

test("two tabs renew a sign-in once, and both use the new token", async () => {
  for (const unlock of [false, true]) {
    const { vault, front, time, github, storage, secondTab } = await signedIn(
      { locks: browserLocks() },
      unlock,
    );
    const other = secondTab();
    other.bind(hello);
    time.wall += 8 * HOUR;
    if (unlock) for (const tab of [vault, other]) await tab.unlock();
    // A browser tells every tab but the writing one, as soon as it is written.
    const setItem = storage.setItem;
    let events = 0;
    storage.setItem = (key, value) => {
      setItem(key, value);
      events += 1;
      queueMicrotask(() => other.storageChanged(key));
    };
    await Promise.all(
      [vault, other].map((tab) => tab.accountFor(REPO)?.door.pull(REPO, 8)),
    );
    expect(events).toBe(1);
    expect(renewals(front)).toBe(1);
    expect(bearers(github.calls).slice(-2)).toEqual([
      `Bearer ${front.token()}`,
      `Bearer ${front.token()}`,
    ]);
    expect(other.state.status).toBe("open");
    // Any other change of the list still closes the second tab's session.
    const before = other.state.accounts[0]?.revision;
    expect(before).toBeDefined();
    await vault.add({ ...newCredential, owners: "another", token: TOKEN });
    storage.setItem = setItem;
    await until(
      () =>
        unlock
          ? other.state.status === "locked"
          : other.state.status === "open" &&
            other.state.accounts[0]?.revision !== undefined &&
            other.state.accounts[0]?.revision !== before,
      2_000,
    );
    expect(other.state.status).toBe(unlock ? "locked" : "open");
  }
});

test("a renewed sign-in that the browser refuses to store works on and says so", async () => {
  const { vault, front, time, github, storage } = await signedIn({}, false);
  const setItem = storage.setItem.bind(storage);
  storage.setItem = () => {
    throw new Error("quota");
  };
  for (const _ of [1, 2]) {
    time.wall += 8 * HOUR;
    await vault.accountFor(REPO)?.door.pull(REPO, 8);
    expect(bearers(github.calls).at(-1)).toBe(`Bearer ${front.token()}`);
    expect(vault.state.problem).toContain("sign in with GitHub again");
  }
  expect(renewals(front)).toBe(2);
  storage.setItem = setItem;
});

test("a phone is refused the sign-in, whose token may be able to merge", async () => {
  const { vault, front } = signInFixture({ phone: () => true });
  vault.bind(hello);
  expect(await vault.signInOffered()).toBe(false);
  expect(await vault.startSignIn()).toBeUndefined();
  expect(vault.state.problem).toContain("A phone cannot sign in");
  expect(front.asked).toEqual([]);
});

test("the sign-in is offered only when the front knows the App", async () => {
  for (const [answer, offered] of [
    [Response.json({ signIn: true }), true],
    [Response.json({ signIn: false }), false],
    [new Response("Not found.", { status: 404 }), false],
  ] as const) {
    const { vault } = signInFixture({ front: async () => answer });
    expect(await vault.signInOffered()).toBe(offered);
  }
});

test("the form takes what a sign-in is for first, then shows its code apart", async () => {
  const close = openDocument();
  try {
    const { promise: entered, resolve: enter } = Promise.withResolvers<void>();
    const front = new FakeFront();
    const { vault } = signInFixture({
      front: async (path, init) =>
        path === "/github/app"
          ? Response.json({ signIn: true })
          : front.fetch(path, init),
      sleep: () => entered,
    });
    vault.bind(hello);
    const { root, button } = shown(vault);
    const signIn = button("Sign in with GitHub");
    await until(() => !signIn.hidden);
    const page = root.textContent ?? "";
    const places = [
      "Act for these owners",
      "Assign dispatched issues to",
      "Sign in with GitHub",
      "GitHub token",
      "Test and keep",
    ].map((words) => page.lastIndexOf(words));
    expect(places).toEqual(places.toSorted((a, b) => a - b));
    expect(places).not.toContain(-1);

    signIn.click();
    await until(() => root.querySelector(".sign-in-code strong") !== null);
    expect(root.querySelector(".sign-in-code strong")?.textContent).toBe(
      "WDJB-MJHT",
    );
    expect(root.textContent).toContain("Signing in with GitHub…");
    expect(root.textContent).not.toContain("your device's prompts");

    enter();
    await until(() => vault.state.accounts.length === 1);
    await until(() => !root.querySelector(".sign-in-code")?.hasChildNodes());
    // The next thing that asks the device is not a sign-in.
    const asked = vault.setUnlock(true);
    expect(root.textContent).toContain("Follow your device's prompts…");
    await asked;
  } finally {
    await close();
  }
});
