// An account wait is filed under the file that a sign-in path leads to. When
// the owner points the path at another file with the same sign-in, the next
// process takes the wait along. Only a digest of the sign-in is written.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { readPrivate, writePrivate } from "../private-file.ts";
import type { AccountRefusal, AccountWaits } from "./account-waits.ts";
import type { HostConfig, Runner } from "./config.ts";
import { accountDigest, accountWaitKey } from "./quotas.ts";

type Storage = Pick<HostConfig, "state" | "instance">;
type Fields = Readonly<Record<string, unknown>>;

/** One runner's use of an account: where it signs in and reads its quota. */
export interface AccountUse {
  readonly runner: Runner;
  readonly credential: string | undefined;
  readonly key: string;
  readonly source: string;
}

/** Where a wait went, so that a refusal still held in a slot can follow it. */
interface Move {
  readonly from: string;
  readonly fromRevision: number;
  readonly to: string;
  readonly toRevision: number;
  /** The quota sources that moved with the sign-in, old to new. */
  readonly sources: Readonly<Record<string, string>>;
}

interface Binding {
  readonly key: string;
  readonly signIn: string;
  /** The quota source of each runner that signs in through this path. */
  readonly sources: Readonly<Record<string, string>>;
  readonly moved?: Move;
}

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

const fieldsOf = (value: unknown): Fields =>
  value && typeof value === "object" ? (value as Fields) : {};

const textOf = (value: unknown) =>
  typeof value === "string" && value ? value : undefined;

function jsonOf(text: string): Fields {
  try {
    return fieldsOf(JSON.parse(text));
  } catch (error) {
    // A parse error can include the credential file's contents.
    if (error instanceof SyntaxError) return {};
    throw error;
  }
}

/** The ChatGPT account and user, which a renewal of the tokens keeps. */
function codexLogin(text: string): string | undefined {
  const tokens = fieldsOf(jsonOf(text).tokens);
  const payload = textOf(tokens.id_token)?.split(".")[1] ?? "";
  const claims = fieldsOf(
    jsonOf(Buffer.from(payload, "base64url").toString("utf8"))[
      "https://api.openai.com/auth"
    ],
  );
  const account = textOf(tokens.account_id);
  const user = textOf(claims.chatgpt_user_id) ?? textOf(claims.user_id);
  return account && user && JSON.stringify([account, user]);
}

function googleLogin(text: string): string | undefined {
  const saved = jsonOf(text);
  return (
    textOf(saved.refresh_token) ?? textOf(fieldsOf(saved.token).refresh_token)
  );
}

/** The part of a sign-in file that stays when its tokens are renewed. */
function lastingPart(kind: Runner["kind"], text: string): string | undefined {
  switch (kind) {
    case "codex":
      return codexLogin(text);
    case "antigravity":
      return googleLogin(text);
    case "claude":
      return /^CLAUDE_CODE_OAUTH_TOKEN=(.+)$/m.exec(text)?.[1]?.trim();
    case "opencode":
      return text.split(/\r?\n/, 1)[0]?.trim();
  }
}

function signInDigest(kind: Runner["kind"], file: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8").trim();
  } catch (error) {
    if (error instanceof Error && "code" in error) return undefined;
    throw error;
  }
  return text
    ? sha256(JSON.stringify([kind, lastingPart(kind, text) ?? text]))
    : undefined;
}

function targetOf(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if (error instanceof Error && "code" in error) return resolve(path);
    throw error;
  }
}

export function accountUses(
  runners: readonly Runner[],
  unitSignIn: Readonly<Record<string, string>>,
  credentialOf: (runner: Runner) => string | undefined,
): AccountUse[] {
  return runners.map((runner) => {
    const credential = credentialOf(runner);
    return {
      runner,
      credential,
      key: accountWaitKey(runner, credential),
      source: accountDigest(runner, unitSignIn),
    };
  });
}

/** A reading of the same sign-in under its new path can still end the wait. A
 * separate quota sign-in is not the one that moved. */
function movedSources(prior: Binding, members: readonly AccountUse[]) {
  return Object.fromEntries(
    members.flatMap(({ runner, source }) => {
      const old = prior.sources[runner.name];
      return old && !runner.quotaSource ? [[old, source]] : [];
    }),
  );
}

const renamed = (move: Pick<Move, "sources">, source: string | undefined) =>
  source && (move.sources[source] ?? source);

interface Link {
  readonly file: string;
  readonly kind: Runner["kind"];
  readonly target: string;
  readonly key: string;
  readonly members: readonly AccountUse[];
  readonly prior: Binding | undefined;
  readonly signIn: string | undefined;
}

function openLinks(storage: Storage, uses: readonly AccountUse[]): Link[] {
  const byPath = Map.groupBy(uses, ({ runner, credential }) =>
    credential ? `${runner.kind}:${resolve(credential)}` : undefined,
  );
  return [...byPath].flatMap(([path, members]) => {
    const [first] = members;
    if (!path || !first?.credential) return [];
    const { key, credential, runner } = first;
    const file = join(
      storage.state,
      `${storage.instance}.account-path-${sha256(path)}`,
    );
    const raw = readPrivate(file);
    const target = targetOf(credential);
    return [
      {
        file,
        kind: runner.kind,
        target,
        key,
        members,
        prior: raw ? (JSON.parse(raw) as Binding) : undefined,
        signIn: signInDigest(runner.kind, target),
      },
    ];
  });
}

function bind({ file, key, members }: Link, signIn: string, moved?: Move) {
  const next: Binding = {
    key,
    signIn,
    sources: Object.fromEntries(
      members.map(({ runner, source }) => [runner.name, source]),
    ),
    ...(moved && { moved }),
  };
  const text = JSON.stringify(next);
  if (readPrivate(file) !== text) writePrivate(file, text);
}

/** Take each account's wait along to the file its sign-in path leads to now.
 * The caller holds the dispatcher's host lock. */
export function followSignIns(
  storage: Storage | undefined,
  waits: AccountWaits,
  uses: readonly AccountUse[],
) {
  const links = storage ? openLinks(storage, uses) : [];
  const moves = new Map<Link, Move>();
  const left = new Set<string>();
  for (const link of links) {
    const { key, prior, signIn, members } = link;
    // A file that cannot be read says nothing yet: keep what was known.
    if (!signIn) continue;
    let moved = prior?.key === key ? prior.moved : undefined;
    if (prior && prior.key !== key && prior.signIn === signIn) {
      const sources = movedSources(prior, members);
      const state = waits.get(prior.key);
      moved = {
        from: prior.key,
        fromRevision: state.revision,
        to: key,
        toRevision: waits.carry(key, state, (source) =>
          renamed({ sources }, source),
        ),
        sources,
      };
      left.add(prior.key);
    }
    if (moved) moves.set(link, moved);
    bind(link, signIn, moved);
  }
  for (const { key } of uses) left.delete(key);
  // Coming back to the old file later must not revive its old wait.
  for (const key of left) waits.reset(key);

  return {
    /** The refusal, and the same one under each path its sign-in moved to. */
    forward(saved: AccountRefusal): AccountRefusal[] {
      const followed = [...moves.values()]
        .filter(
          (move) =>
            move.from === saved.key && move.fromRevision === saved.revision,
        )
        .map((move) => {
          const { source: old, ...rest } = saved;
          const source = renamed(move, old);
          return {
            ...rest,
            key: move.to,
            revision: move.toRevision,
            ...(source && { source }),
          };
        });
      const byKey = new Map(
        [saved, ...followed].map((refusal) => [refusal.key, refusal]),
      );
      return [...byKey.values()];
    },

    /** Note which sign-in the account's files hold when a wait is learned. */
    remember(key: string) {
      for (const link of links) {
        if (link.key !== key) continue;
        const signIn = signInDigest(link.kind, link.target);
        if (signIn) bind(link, signIn, moves.get(link));
      }
    },
  };
}
