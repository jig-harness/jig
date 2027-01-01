// Scope: the bounded fields a source diagnostic may expose to the operator.
import { createHash } from "node:crypto";
import type {
  LogEventRegistry,
  LogField,
  LogInput,
} from "../core/log-record.ts";
import type { BoundedLogger } from "../core/logger.ts";
import { safeIdentifier } from "../core/redact.ts";
import type { IntakeDefect } from "../intake/index.ts";
import type { Config } from "./config.ts";
import { type CredentialChange, JIRA_SIGN_IN } from "./credential-refusals.ts";
import { type BreakerKeyWarning, breakerRegistry } from "./source-breakers.ts";
import { parseTarget } from "../intake/targets.ts";
import { commitSha, stableId } from "../intake/values.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { parseStoredJson } from "../storage/records.ts";
import { warnOfUnknownPayers } from "./payer.ts";

const FAMILY: Readonly<Record<string, string>> = {
  repo: "repository",
  tracker: "tracker",
};

/** The leading codes of a cause, never the prose behind them. */
export function faultFields(cause: string) {
  const [fault = "", detail = ""] = cause.split(/[\s:]+/);
  return { fault, ...(detail === "" ? {} : { detail }) };
}

/** The kind of a partition, which says nothing about the repository itself. */
export const familyOf = (partition: string) =>
  FAMILY[partition.split(":")[0] ?? ""] ?? "work";

export const SOURCE_LOG_EVENTS = {
  "hub.source": {
    stage: {
      codes: ["delivery", "drain", "read", "refresh", "repair", "scope"],
    },
    family: { labels: ["repository", "tracker", "work"] },
    fault: "identifier",
    detail: "identifier",
    sourceId: "identifier",
    namespace: "identifier",
    targetKind: { labels: ["pull", "commit", "issue", "pulls", "issues"] },
    itemId: "identifier",
  },
  "hub.source-credential": {
    source: {
      labels: ["github", "registry", "linear", "jira", "jira-sign-in"],
    },
    ownerId: "identifier",
    state: { codes: ["refused", "answered"] },
    action: { codes: ["replace-token", "read-sign-in-status"] },
    sinceMs: "finite",
  },
  "hub.source-breaker-key": {
    declaredKey: "identifier",
    activeKey: "identifier",
    state: { codes: ["applied", "ignored"] },
  },
} satisfies LogEventRegistry;

/** A source began or stopped refusing one of the Hub's credentials, with
 * what the operator does about it. It names no token or file. */
export function sourceCredential({
  source,
  ownerId,
  refused,
  sinceMs,
}: CredentialChange): LogInput {
  return {
    level: refused ? "warn" : "info",
    event: "hub.source-credential",
    fields: {
      source,
      ...(ownerId === null ? {} : { ownerId }),
      state: refused ? "refused" : "answered",
      ...(refused
        ? {
            action:
              source === JIRA_SIGN_IN ? "read-sign-in-status" : "replace-token",
          }
        : {}),
      sinceMs,
    },
  };
}

/** Preserve a readable identifier when the shared logger accepts it, or emit a
 * bounded deterministic digest for valid stable IDs the scrubber rejects. */
function logRef(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return (
    safeIdentifier(value) ??
    `sha256:${createHash("sha256").update(value).digest("hex").slice(0, 16)}`
  );
}

/** Use the coordinates of the read. The source reply never supplies a log field. */
function targetFields(
  partition: string,
  target: NonNullable<IntakeDefect["target"]>,
): Record<string, LogField> {
  const [, prefix = "", key = ""] =
    /^(repo|tracker):(.*)$/.exec(partition) ?? [];
  const identity: unknown = prefix === "repo" ? parseStoredJson(key) : [key];
  const [source, repository] = Array.isArray(identity) ? identity : [];
  const sourceId = logRef(stableId(source));
  const item =
    typeof target === "string" ? parseTarget({ partition, target }) : target;
  const namespace = logRef(
    stableId(
      item?.kind === "issue" || item?.kind === "issues"
        ? item.namespace
        : repository,
    ),
  );
  let itemId: string | undefined;
  switch (item?.kind) {
    case "pull":
      itemId = stableId(item.prNumber);
      break;
    case "commit":
      itemId = commitSha(item.headSha)?.slice(0, 12);
      break;
    case "issue":
      itemId = logRef(stableId(item.itemId));
      break;
  }
  return {
    ...(sourceId === undefined ? {} : { sourceId }),
    ...(namespace === undefined ? {} : { namespace }),
    ...(item === undefined ? {} : { targetKind: item.kind }),
    ...(itemId === undefined ? {} : { itemId }),
  };
}

export function sourceDefect({
  stage,
  partition,
  cause,
  target,
}: IntakeDefect): LogInput {
  return {
    level: "error",
    event: "hub.source",
    fields: {
      stage,
      family: familyOf(partition),
      ...faultFields(cause),
      ...(target === undefined ? {} : targetFields(partition, target)),
    },
  };
}

/** Say whether GitHub is asked to send the deliveries this Hub missed again. */
/** An operator-configured Jira breaker key was legacy or from another site. */
export function sourceBreakerKeyWarning({
  key,
  activeKey,
  applied,
}: BreakerKeyWarning): LogInput {
  return {
    level: "warn",
    event: "hub.source-breaker-key",
    fields: {
      declaredKey: key,
      activeKey,
      state: applied ? "applied" : "ignored",
    },
  };
}

/** What a start has to say of the Hub's settings. */
export function logStartSettings(
  logger: Pick<BoundedLogger, "log">,
  { sources, storage }: Pick<Config, "sources" | "storage">,
  authority: Pick<RecoveredHubStorage, "accountReports">,
  nowMs: number,
) {
  warnOfUnknownPayers(storage.payingAccounts, authority, nowMs, (input) =>
    logger.log(input),
  );
  if (sources?.github)
    logger.log({
      level: "info",
      event: "hub.delivery-repair",
      fields: { state: sources.github.app ? "on" : "off" },
    });
  if (sources?.jira)
    breakerRegistry(sources, (warning) =>
      logger.log(sourceBreakerKeyWarning(warning)),
    );
}
