// Scope: signing in to GitHub through the Hub's GitHub App: the device code,
// the renewal of the token from its refresh token, and what every act does
// once GitHub no longer accepts the sign-in.
import { expect, test } from "bun:test";
import type { VaultHost } from "../credential-vault.ts";
import { GitHubError, gitHubReason } from "../github.ts";
import type { FrontFetch } from "../github-sign-in.ts";
import { hello } from "./fixtures.ts";
import {
  newCredential,
  REPO,
  TOKEN,
  vaultFixture,
} from "./personal-fixtures.ts";

const HOUR = 3_600_000;
const choice = { owners: "", dispatchTo: "factory", cannotMerge: true };

/** The front as the page sees it, standing in for GitHub's device flow. */
class FakeFront {
  /** How many token questions answer "pending" first. */
  pending = 1;
  /** GitHub took the App's access back. */
  revoked = false;
  issued = 0;
  readonly asked: { path: string; body: Record<string, string> }[] = [];
  readonly #used = new Set<string>();
  #refresh = "";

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
      if (this.revoked || refresh !== this.#refresh || this.#used.has(refresh))
        return Response.json({ error: "bad_refresh_token" });
      this.#used.add(refresh);
    }
    this.issued += 1;
    this.#refresh = `ghr_${String(this.issued).padStart(76, "r")}`;
    return Response.json({
      access_token: this.token(),
      expires_in: 28_800,
      refresh_token: this.#refresh,
      refresh_token_expires_in: 15_811_200,
      token_type: "bearer",
    });
  };
}

function signInFixture() {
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
  });
  held.github = fixture.github;
  return { front, ...fixture };
}

const bearers = (calls: { init: RequestInit }[]) =>
  calls.map(({ init }) => new Headers(init.headers).get("authorization"));

async function signedIn() {
  const fixture = signInFixture();
  fixture.vault.bind(hello);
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
