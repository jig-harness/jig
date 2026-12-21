// Scope: where personal credentials live in this browser. With local unlock
// on they are stored only encrypted, and plaintext exists in this page's
// memory for one fixed session: a lock, its expiry or closing the page drops
// it. With unlock turned off by the person they are stored as they are. The
// Hub never receives any of it (ADR-0019, ADR-0023). A sign-in through the
// Hub's GitHub App keeps its refresh token here too, and renews its token in
// place before it ends.
import {
  type AppSignIn,
  credentialFor,
  isLogin,
  isToken,
  mappingFault,
  parseOwners,
  readCredentials,
  type StoredCredential,
  withCredential,
} from "./credentials.ts";
import { transportFault } from "./device.ts";
import {
  GitHubDoor,
  GitHubError,
  type GitHubFetch,
  gitHubReason,
  sameLogin,
  type TokenSource,
} from "./github.ts";
import {
  type DeviceCode,
  type FrontFetch,
  finishSignIn,
  RENEW_BEFORE_MS,
  renewSignIn,
  signInOffered,
  SignInEnded,
  SignInProblem,
  startSignIn,
} from "./github-sign-in.ts";
import {
  type LocalUnlock,
  type Sealed,
  UnlockError,
  type UnlockFault,
  type UnlockHandle,
  type UnlockKey,
} from "./local-unlock.ts";
import { randomHex } from "./protocol.ts";
import { deviceNow } from "./wall-time.ts";

export const CREDENTIALS_KEY = "jig-relay-credentials";
const UNLOCK_KEY = "jig-relay-unlock";
const PROBE_KEY = "jig-relay-probe";
const DEFAULT_MINUTES = 30;
export const MAX_MINUTES = 240;

export interface ViewerIdentity {
  readonly instanceId: string;
  readonly principalId: string;
}
export type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Stored =
  | (ViewerIdentity & { v: 1; kind: "plain"; credentials: unknown })
  | (ViewerIdentity & { v: 1; kind: "sealed"; handle: UnlockHandle } & Sealed);

/** One account as the page uses it. The token stays inside `door`. */
export interface Account {
  readonly login: string;
  readonly accountId: number;
  readonly owners: readonly string[];
  readonly dispatchTo: string;
  readonly revision: string;
  readonly door: GitHubDoor;
}
interface Session {
  readonly credentials: readonly StoredCredential[];
  readonly accounts: readonly Account[];
  readonly key: UnlockKey | undefined;
  readonly handle: UnlockHandle | undefined;
  readonly controller: AbortController;
  readonly wall: number;
  readonly elapsed: number;
  /** Fixed when the session opens; a longer setting waits for the next unlock. */
  readonly minutes: number;
}
export type VaultStatus =
  | "unavailable"
  | "empty"
  | "locked"
  | "open"
  | "other-viewer"
  | "damaged";
export interface VaultState {
  readonly status: VaultStatus;
  readonly unlock: boolean;
  readonly minutes: number;
  readonly accounts: readonly Account[];
  readonly problem: string | undefined;
  readonly busy: boolean;
}
export interface NewCredential extends NewSignIn {
  readonly token: string;
  /** The person states that this token cannot merge, which a phone requires. */
  readonly cannotMerge: boolean;
}
/** What the person chooses for a sign-in through the GitHub App. */
export interface NewSignIn {
  readonly owners: string;
  readonly dispatchTo: string;
}
export interface VaultHost {
  readonly storage: StorageLike;
  readonly unlock: LocalUnlock;
  readonly phone: () => boolean;
  readonly address: () => { protocol: string; hostname: string };
  readonly transport?: GitHubFetch;
  /** The page's own front, which passes GitHub's sign-in on. */
  readonly front?: FrontFetch;
  /** Waits between two questions of a sign-in. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** The browser's locks, which every tab of this origin shares. */
  readonly locks?: LockManager;
  readonly wall?: () => number;
  readonly elapsed?: () => number;
}

class VaultRefusal extends Error {}

function isHandle(value: unknown): value is UnlockHandle {
  if (typeof value !== "object" || value === null) return false;
  const { id, salt } = value as Record<string, unknown>;
  return typeof id === "string" && typeof salt === "string";
}

function isStored(value: unknown): value is Stored {
  if (typeof value !== "object" || value === null) return false;
  const read = value as Record<string, unknown>;
  if (
    read.v !== 1 ||
    typeof read.instanceId !== "string" ||
    typeof read.principalId !== "string"
  )
    return false;
  return (
    read.kind === "plain" ||
    (read.kind === "sealed" &&
      isHandle(read.handle) &&
      typeof read.iv === "string" &&
      typeof read.data === "string")
  );
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

/** Ties ciphertext to the Hub, the person and the device credential it was made for. */
function contextOf(viewer: ViewerIdentity, handle: UnlockHandle): string {
  return JSON.stringify([
    1,
    viewer.instanceId,
    viewer.principalId,
    handle.id,
    handle.salt,
  ]);
}

/** `kept` with each renewed pair that `held` has later: storage may have
 * refused it. */
function newest(
  kept: readonly StoredCredential[],
  held: readonly StoredCredential[],
): readonly StoredCredential[] {
  return kept.map(
    (one) =>
      held.find(
        ({ revision, app }) =>
          revision === one.revision &&
          (app?.expiresAtMs ?? 0) > (one.app?.expiresAtMs ?? 0),
      ) ?? one,
  );
}

function validMinutes(value: unknown): value is number {
  return (
    Number.isInteger(value) &&
    Number(value) >= 1 &&
    Number(value) <= MAX_MINUTES
  );
}

export class CredentialVault {
  readonly #host: VaultHost;
  readonly #listeners = new Set<() => void>();
  #viewer: ViewerIdentity | undefined;
  #session: Session | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #work: AbortController | undefined;
  #problem: string | undefined;

  constructor(host: VaultHost) {
    this.#host = host;
  }

  get state(): VaultState {
    this.check();
    return {
      status: this.#status(),
      unlock: this.#protecting(),
      minutes: this.#settings().minutes,
      accounts: this.#session?.accounts ?? [],
      problem: this.#problem,
      busy: this.#work !== undefined,
    };
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** The account that answers for `repo` now, or `undefined` while none is open. */
  accountFor(repo: string): Account | undefined {
    this.check();
    return this.#session && credentialFor(this.#session.accounts, repo);
  }

  /** Whose credentials may be used. Another person or Hub closes the session. */
  bind(viewer: ViewerIdentity | undefined): void {
    const same =
      viewer?.instanceId === this.#viewer?.instanceId &&
      viewer?.principalId === this.#viewer?.principalId;
    if (same) return;
    this.#viewer = viewer && {
      instanceId: viewer.instanceId,
      principalId: viewer.principalId,
    };
    this.#drop();
    this.#problem = undefined;
    this.resume();
  }

  /** Opens credentials the person chose to keep unencrypted. */
  resume(): void {
    const stored = this.#stored();
    if (!this.#session && stored?.kind === "plain" && this.#owns(stored)) {
      const credentials = readCredentials(stored.credentials);
      if (credentials) this.#start(credentials, undefined, undefined);
    }
    this.#changed();
  }

  /** Drops plaintext once the session's fixed time has passed on either clock. */
  check(): void {
    const session = this.#session;
    if (!session?.key) return;
    const wall = this.#wall() - session.wall;
    const limit = this.#limit(session);
    // A suspended page may stop the elapsed clock; a person may move the wall clock.
    if (wall < 0 || Math.max(wall, this.#elapsed() - session.elapsed) >= limit)
      this.lock("Unlock expired.");
  }

  #limit({ minutes }: Session): number {
    return Math.min(minutes, this.#settings().minutes) * 60_000;
  }

  lock(reason?: string): void {
    this.#drop();
    this.#problem = reason;
    this.#changed();
  }

  /** The page is closing or frozen: nothing readable may stay in its memory. */
  close(): void {
    this.lock();
  }

  async unlock(): Promise<void> {
    await this.#run(async (signal) => {
      const stored = this.#stored();
      if (stored?.kind !== "sealed" || !this.#owns(stored))
        throw new VaultRefusal("No encrypted credentials are kept here.");
      const key = await this.#host.unlock.open(stored.handle, signal);
      const text = await key
        .open(stored, contextOf(stored, stored.handle))
        .catch((cause: unknown) => {
          throw new UnlockError("damaged", cause);
        });
      signal.throwIfAborted();
      const credentials = readCredentials(parse(text));
      if (!credentials) throw new VaultRefusal("Kept credentials are damaged.");
      this.#start(credentials, key, stored.handle);
    });
  }

  /** Tests a token with GitHub, then keeps it under the current protection. */
  async add(input: NewCredential): Promise<boolean> {
    return this.#run(async (signal) => {
      if (this.#host.phone() && !input.cannotMerge)
        throw new VaultRefusal(
          "Use a token without merge rights on a phone, and confirm that it has none.",
        );
      this.#admit();
      const token = input.token.trim();
      if (!isToken(token))
        throw new VaultRefusal(
          "Use a fine-grained GitHub token (it starts with github_pat_).",
        );
      await this.#adopt(token, undefined, input, signal);
    });
  }

  /** Asks GitHub for a code the person enters at GitHub to sign in. */
  async startSignIn(): Promise<DeviceCode | undefined> {
    let code: DeviceCode | undefined;
    await this.#run(async (signal) => {
      this.#admitSignIn();
      code = await startSignIn(this.#front(), this.#wall(), signal);
    });
    return code;
  }

  /** Waits for the person to enter `code` at GitHub, tests the token it gives
   * and keeps both of its tokens like a pasted one. */
  async finishSignIn(code: DeviceCode, input: NewSignIn): Promise<boolean> {
    return this.#run(async (signal) => {
      this.#admitSignIn();
      const sleep =
        this.#host.sleep ??
        ((ms: number, abort: AbortSignal) =>
          new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, ms);
            abort.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(abort.reason);
            });
          }));
      const tokens = await finishSignIn(
        this.#front(),
        code,
        { now: () => this.#wall(), sleep: (ms) => sleep(ms, signal) },
        signal,
      );
      const { token, ...app } = tokens;
      await this.#adopt(token, app, input, signal);
    });
  }

  /** What every new credential must pass before anything is asked. */
  #admit(): void {
    const fault = transportFault(this.#host.address(), this.#host.phone());
    if (fault) throw new VaultRefusal(fault);
    this.#requireWritable();
    // A browser that blocks storage says so before the device asks anything.
    this.#write(PROBE_KEY, "1");
    this.#host.storage.removeItem(PROBE_KEY);
  }

  /** The App's token carries every permission of the App, so nobody can state
   * that it cannot merge, which a phone's credential must not. */
  #admitSignIn(): void {
    if (this.#host.phone())
      throw new VaultRefusal(
        "A phone cannot sign in through the GitHub App, whose token may be able to merge. Use a token without merge rights.",
      );
    this.#admit();
  }

  /** Whether this page can offer the sign-in: its front knows the App. */
  async signInOffered(): Promise<boolean> {
    return !this.#host.phone() && (await signInOffered(this.#front()));
  }

  async #adopt(
    token: string,
    app: AppSignIn | undefined,
    input: NewSignIn,
    signal: AbortSignal,
  ): Promise<void> {
    const owners = parseOwners(input.owners);
    const dispatchTo = input.dispatchTo.trim();
    if (!owners || (dispatchTo && !isLogin(dispatchTo)))
      throw new VaultRefusal("Use GitHub account or organization names.");
    const door = new GitHubDoor(token, signal, this.#host.transport);
    const { id, login } = await door.account();
    const added = {
      token,
      login,
      accountId: id,
      owners,
      dispatchTo,
      revision: randomHex(16),
      ...(app ? { app } : {}),
    };
    await this.#keep(
      (kept) => withCredential(kept, added),
      this.#protecting(),
      signal,
    );
  }

  #front(): FrontFetch {
    return this.#host.front ?? ((url, init) => fetch(url, init));
  }

  /** Runs after every earlier change of the kept list, in this tab and, where
   * the browser has locks, in every other one. */
  async #inTurn<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const admitted = async () => {
      signal.throwIfAborted();
      return await work();
    };
    const { locks } = this.#host;
    if (locks)
      return await locks.request(CREDENTIALS_KEY, { signal }, admitted);
    const turn = this.#turn.then(admitted);
    this.#turn = turn.then(
      () => undefined,
      () => undefined,
    );
    return await turn;
  }
  #turn: Promise<void> = Promise.resolve();

  /** The kept list as storage has it now. Another tab may have renewed a
   * sign-in since `session` read it. */
  async #latest(session: Session): Promise<readonly StoredCredential[]> {
    const stored = this.#stored();
    const { key, handle } = session;
    let read: unknown;
    if (stored && this.#owns(stored)) {
      if (stored.kind === "plain") read = key ? undefined : stored.credentials;
      else if (key && stored.handle.id === handle?.id)
        read = parse(await key.open(stored, contextOf(stored, stored.handle)));
    }
    const kept = readCredentials(read);
    if (!kept)
      throw new VaultRefusal(
        "The tokens kept here changed in another tab. Reload this page.",
      );
    return newest(kept, session.credentials);
  }

  /** Another tab stored the list. When it only renewed sign-ins, this session
   * takes the new pairs and stays open, with whatever act waits in it; any
   * other change closes it. */
  async #follow(session: Session): Promise<void> {
    const kept = await this.#latest(session).catch(() => undefined);
    const current = this.#session;
    if (!current || session.controller.signal.aborted) return;
    const same =
      kept?.length === current.credentials.length &&
      kept.every(
        ({ revision }, at) => revision === current.credentials[at]?.revision,
      );
    if (same)
      this.#session = {
        ...current,
        credentials: newest(kept, current.credentials),
      };
    else this.#reopen();
  }

  #reopen(): void {
    this.#drop();
    this.#problem = undefined;
    this.resume();
  }

  /** The sign-in of `login` as `kept` holds it, and whether it is due. */
  #signInOf(kept: readonly StoredCredential[], login: string) {
    const credential = kept.find((one) => sameLogin(one.login, login));
    if (!credential?.app) throw new SignInEnded("The sign-in is gone.");
    const { token, app } = credential;
    const due = app.expiresAtMs - this.#wall() <= RENEW_BEFORE_MS;
    if (due && app.refreshExpiresAtMs <= this.#wall())
      throw new SignInEnded("The sign-in has ended.");
    return { credential, token, app, due };
  }

  /** The token of a sign-in, renewed first when it ends within five minutes. */
  #tokenOf(login: string): TokenSource {
    return async () => {
      const session = this.#session;
      if (!session) throw new SignInProblem("The credentials are locked.");
      const { token, due } = this.#signInOf(session.credentials, login);
      if (!due) return token;
      const { signal } = session.controller;
      return await this.#inTurn(signal, () => this.#renew(login, signal));
    };
  }

  /** Trade the refresh token, which GitHub takes once, and keep the new pair
   * under the same protection. `signal` ends with the session, after which
   * nothing is kept or stored. */
  async #renew(login: string, signal: AbortSignal): Promise<string> {
    const session = this.#session;
    if (!session) throw new SignInProblem("The credentials are locked.");
    let credentials = await this.#latest(session);
    signal.throwIfAborted();
    const { credential, app, due, ...current } = this.#signInOf(
      credentials,
      login,
    );
    if (!due) {
      // Another act or tab renewed it meanwhile.
      this.#session = { ...session, credentials };
      return current.token;
    }
    const { token, ...renewed } = await renewSignIn(
      this.#front(),
      app.refreshToken,
      this.#wall(),
      signal,
    );
    signal.throwIfAborted();
    credentials = credentials.map((one) =>
      one === credential ? { ...one, token, app: renewed } : one,
    );
    // The old pair is spent, so this page uses the new one even when the
    // browser refuses to store it.
    this.#session = { ...session, credentials };
    try {
      await this.#store(credentials, session.key, session.handle, signal);
    } catch {
      signal.throwIfAborted();
      this.#problem =
        "This browser refused to keep the renewed GitHub sign-in. It works until this page locks or closes; then sign in with GitHub again.";
      this.#changed();
    }
    return token;
  }

  async remove(login: string): Promise<void> {
    const session = this.#session;
    // Without the readable list, removing one could delete them all.
    if (!session) return;
    const others = (kept: readonly StoredCredential[]) =>
      kept.filter((one) => !sameLogin(one.login, login));
    if (others(session.credentials).length === 0) return this.forget();
    await this.#run((signal) => this.#keep(others, this.#protecting(), signal));
  }

  /** Deletes every kept credential, readable or not. */
  forget(): void {
    this.#drop();
    this.#host.storage.removeItem(CREDENTIALS_KEY);
    this.#problem = undefined;
    this.#changed();
  }

  /**
   * Turns encryption at rest on or off. Only this explicit choice ever moves
   * a credential into plain storage, and a failed trial changes nothing.
   */
  async setUnlock(unlock: boolean): Promise<void> {
    await this.#run(async (signal) => {
      const { minutes } = this.#settings();
      if (this.#stored()) {
        this.#requireWritable();
        await this.#keep((kept) => kept, unlock, signal);
      }
      this.#write(UNLOCK_KEY, JSON.stringify({ unlock, minutes }));
    });
  }

  setMinutes(minutes: number): boolean {
    if (!validMinutes(minutes)) {
      this.#problem = `Choose between 1 and ${MAX_MINUTES} minutes.`;
      this.#changed();
      return false;
    }
    const unlock = this.#protecting();
    this.#problem = undefined;
    try {
      this.#write(UNLOCK_KEY, JSON.stringify({ unlock, minutes }));
    } catch (error) {
      this.#problem = vaultReason(error);
    }
    this.#schedule();
    this.#changed();
    return this.#problem === undefined;
  }

  /** Another tab changed or forgot the credentials this one may hold. */
  storageChanged(key: string | null): void {
    if (key !== null && key !== CREDENTIALS_KEY && key !== UNLOCK_KEY) return;
    const session = this.#session;
    if (key === CREDENTIALS_KEY && session && this.#stored())
      void this.#follow(session);
    else this.#reopen();
  }

  #wall(): number {
    return (this.#host.wall ?? deviceNow)();
  }

  #elapsed(): number {
    return this.#host.elapsed ? this.#host.elapsed() : performance.now();
  }

  #owns(stored: Stored): boolean {
    return (
      stored.instanceId === this.#viewer?.instanceId &&
      stored.principalId === this.#viewer.principalId
    );
  }

  #stored(): Stored | undefined {
    const value = parse(this.#host.storage.getItem(CREDENTIALS_KEY) ?? "null");
    return isStored(value) ? value : undefined;
  }

  #settings(): { unlock: boolean; minutes: number } {
    const text = this.#host.storage.getItem(UNLOCK_KEY);
    const kept = parse(text ?? "null");
    const read = (typeof kept === "object" && kept ? kept : {}) as Record<
      string,
      unknown
    >;
    // A choice that cannot be read may have been to encrypt.
    const standard = text !== null || this.#host.phone();
    return {
      unlock: typeof read.unlock === "boolean" ? read.unlock : standard,
      minutes: validMinutes(read.minutes) ? read.minutes : DEFAULT_MINUTES,
    };
  }

  #status(): VaultStatus {
    if (!this.#viewer) return "unavailable";
    if (this.#session) return "open";
    if (this.#host.storage.getItem(CREDENTIALS_KEY) === null) return "empty";
    const stored = this.#stored();
    if (!stored) return "damaged";
    if (!this.#owns(stored)) return "other-viewer";
    return stored.kind === "sealed" ? "locked" : "damaged";
  }

  /** Kept credentials keep their protection; the setting decides the first one. */
  #protecting(): boolean {
    const stored = this.#stored();
    return stored ? stored.kind === "sealed" : this.#settings().unlock;
  }

  #requireWritable(): void {
    const status = this.#status();
    if (status === "empty" || status === "open") return;
    throw new VaultRefusal(
      status === "locked"
        ? "Unlock your credentials first."
        : "Forget the credentials kept here first.",
    );
  }

  /** Changes the kept list as it is once its turn comes. */
  async #keep(
    change: (kept: readonly StoredCredential[]) => readonly StoredCredential[],
    unlock: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.#viewer) throw new VaultRefusal("Connect to the Hub first.");
    const changed = (kept: readonly StoredCredential[]) => {
      const credentials = change(kept);
      const fault = mappingFault(credentials);
      if (fault) throw new VaultRefusal(fault);
      return credentials;
    };
    // A change that cannot be kept asks the device nothing.
    changed(this.#session?.credentials ?? []);
    let key = unlock ? this.#session?.key : undefined;
    let handle = unlock ? this.#session?.handle : undefined;
    if (unlock && (!key || !handle))
      ({ key, handle } = await this.#host.unlock.enroll(signal));
    await this.#inTurn(signal, async () => {
      const session = this.#session;
      // Another tab may have kept the first one meanwhile.
      if (!session) this.#requireWritable();
      const credentials = changed(session ? await this.#latest(session) : []);
      await this.#store(credentials, key, handle, signal);
      const opened = this.#session?.key ? this.#session : undefined;
      this.#start(credentials, key, handle, opened);
    });
  }

  /** Write the list, sealed with `key` when there is one. */
  async #store(
    credentials: readonly StoredCredential[],
    key: UnlockKey | undefined,
    handle: UnlockHandle | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const viewer = this.#viewer;
    if (!viewer) throw new VaultRefusal("Connect to the Hub first.");
    let stored: Stored = { v: 1, kind: "plain", ...viewer, credentials };
    if (key && handle) {
      const sealed = await key.seal(
        JSON.stringify(credentials),
        contextOf(viewer, handle),
      );
      stored = { v: 1, kind: "sealed", ...viewer, handle, ...sealed };
    }
    signal.throwIfAborted();
    this.#write(CREDENTIALS_KEY, JSON.stringify(stored));
  }

  #write(key: string, value: string): void {
    const { storage } = this.#host;
    try {
      storage.setItem(key, value);
    } catch (cause) {
      throw new VaultRefusal(
        "This browser refused to keep the change. Check that it allows storage for this page.",
        {
          cause,
        },
      );
    }
    if (storage.getItem(key) !== value)
      throw new VaultRefusal(
        "This browser refused to keep the change. Check that it allows storage for this page.",
      );
  }

  /** `opened` keeps an unlocked session's start, so a change never extends it. */
  #start(
    credentials: readonly StoredCredential[],
    key: UnlockKey | undefined,
    handle: UnlockHandle | undefined,
    opened?: Session,
  ): void {
    const from = key ? opened : undefined;
    const times = {
      wall: from?.wall ?? this.#wall(),
      elapsed: from?.elapsed ?? this.#elapsed(),
      minutes: from?.minutes ?? this.#settings().minutes,
    };
    this.#session?.controller.abort();
    const controller = new AbortController();
    this.#session = {
      credentials,
      accounts: credentials.map(({ token, app, ...account }) => ({
        ...account,
        door: new GitHubDoor(
          app ? this.#tokenOf(account.login) : token,
          controller.signal,
          this.#host.transport,
        ),
      })),
      key,
      handle,
      controller,
      ...times,
    };
    this.#problem = undefined;
    this.#schedule();
  }

  #schedule(): void {
    clearTimeout(this.#timer);
    const session = this.#session;
    if (!session?.key) return;
    const spent = this.#wall() - session.wall;
    this.#timer = setTimeout(
      () => {
        this.check();
        this.#schedule();
      },
      Math.max(0, this.#limit(session) - spent),
    );
  }

  #drop(): void {
    clearTimeout(this.#timer);
    this.#work?.abort();
    this.#work = undefined;
    this.#session?.controller.abort();
    this.#session = undefined;
  }

  /** One change at a time; reports a closed reason and never a credential. */
  async #run(work: (signal: AbortSignal) => Promise<void>): Promise<boolean> {
    if (this.#work) return false;
    const controller = new AbortController();
    this.#work = controller;
    this.#problem = undefined;
    this.#changed();
    let problem: string | undefined;
    try {
      await work(controller.signal);
    } catch (error) {
      problem = vaultReason(error);
    }
    if (this.#work !== controller) return false;
    this.#work = undefined;
    this.#problem = problem;
    this.#changed();
    return problem === undefined;
  }

  #changed(): void {
    for (const listener of this.#listeners) listener();
  }
}

const unlockReasons: Record<UnlockFault, string> = {
  cancelled:
    "Unlock did not finish, and nothing was changed. If it never does, forget the tokens kept here and add them again.",
  unavailable:
    "Unlock unavailable. This browser or device cannot protect the credential, and nothing was stored.",
  damaged:
    "The tokens kept here could not be decrypted. Forget them, then add them again.",
};

function vaultReason(error: unknown): string {
  if (error instanceof VaultRefusal) return error.message;
  if (error instanceof GitHubError) return gitHubReason(error);
  if (error instanceof UnlockError) return unlockReasons[error.code];
  if (error instanceof SignInEnded || error instanceof SignInProblem)
    return error.message;
  // An unexpected failure stays visible to the page's error reporting.
  reportError(error);
  return "The change could not be completed.";
}
