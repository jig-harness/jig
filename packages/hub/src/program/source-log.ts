// Scope: the bounded fields a source diagnostic may expose to the operator.
import type {
  LogEventRegistry,
  LogField,
  LogInput,
} from "../core/log-record.ts";
import type { IntakeDefect } from "../intake/index.ts";
import { parseTarget } from "../intake/targets.ts";
import { commitSha, stableId } from "../intake/values.ts";
import { parseStoredJson } from "../storage/records.ts";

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
} satisfies LogEventRegistry;

/** Use the coordinates of the read. The source reply never supplies a log field. */
function targetFields(
  partition: string,
  target: NonNullable<IntakeDefect["target"]>,
): Record<string, LogField> {
  const [, prefix = "", key = ""] =
    /^(repo|tracker):(.*)$/.exec(partition) ?? [];
  const identity: unknown = prefix === "repo" ? parseStoredJson(key) : [key];
  const [source, repository] = Array.isArray(identity) ? identity : [];
  const sourceId = stableId(source);
  const item =
    typeof target === "string" ? parseTarget({ partition, target }) : target;
  const namespace = stableId(
    item?.kind === "issue" || item?.kind === "issues"
      ? item.namespace
      : repository,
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
      itemId = stableId(item.itemId);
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
