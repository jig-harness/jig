/** The hub's Linear OAuth application uses the same governed HTTP transport as the tracker. */
import { lstatSync, readFileSync } from "node:fs";
import { isRecord } from "../../shared/guards.ts";
import { attempt, Defect, ok } from "../../shared/outcome.ts";
import {
  type BudgetGovernor,
  budgetGovernorWith,
} from "../../shared/outbound/budget-governor.ts";
import { sqliteBudgetStore } from "../../shared/outbound/budget.ts";
import { failureOf, outboundFailure } from "../../shared/outbound/failure.ts";
import { recordCall } from "../../shared/outbound/ledger.ts";
import { httpTransport } from "../../skills/do-item/scripts/lib/tracker/linear-transport.ts";
import type { OutboundPort } from "../core/outbound.ts";
import { exposure } from "./settings.ts";
import { classifyBunSqlite, sqliteUnavailable } from "./sqlite.ts";

const classifySqlite = classifyBunSqlite(() => false);

function applicationToken(path: string, uid: number) {
  const token = attempt(
    "unauthorized",
    "cannot read the hub's Linear application token",
    () => {
      const stat = lstatSync(path);
      if (!stat.isFile() || exposure(stat, { uid }, 0o600) !== null) return "";
      return readFileSync(path, "utf8").trim();
    },
  );
  if (!token.ok || token.value === "" || /\s/.test(token.value))
    return {
      ok: false as const,
      failure: outboundFailure(
        "unauthorized",
        "the hub's Linear application token file must hold one token and be readable by the hub user alone",
        token.ok ? {} : { cause: token.failure.cause },
      ),
    };
  return token;
}

export function linearAppOutbound(
  path: string | undefined,
  uid: number | undefined,
  ledger: string,
  fetchImpl: typeof fetch = fetch,
  listener = false,
): OutboundPort {
  const budget = budgetGovernorWith(
    sqliteBudgetStore(ledger, listener ? 0 : undefined),
    {
      share: () => 0.95,
    },
  );
  const governor: BudgetGovernor = listener
    ? {
        ...budget,
        admit: (adapter, key, options) =>
          budget.admit(adapter, key, { ...options, nonblocking: true }),
      }
    : budget;
  return {
    call: async (context, request) => {
      if (path === undefined || uid === undefined)
        return {
          ok: false,
          failure: outboundFailure(
            "unauthorized",
            "the hub has no Linear application token configured (webhooks.linear.token_file)",
          ),
        };
      if (
        request.path !== "/graphql" ||
        request.method !== "POST" ||
        request.system !== "linear"
      )
        return {
          ok: false,
          failure: outboundFailure(
            "invalid",
            "the Linear application only serves GraphQL",
          ),
        };
      const document = request.body;
      if (
        !request.read ||
        !isRecord(document) ||
        typeof document.query !== "string" ||
        !/^\s*query\b/.test(document.query) ||
        !isRecord(document.variables)
      )
        return {
          ok: false,
          failure: outboundFailure(
            "invalid",
            "no Linear GraphQL query and variables were given",
          ),
        };
      const token = applicationToken(path, uid);
      if (!token.ok) return token;
      const transport = httpTransport(
        `Bearer ${token.value}`,
        fetchImpl,
        governor,
        {
          record: (event) =>
            recordCall({
              ...event,
              caller: "hub",
              operation: request.operation,
              repository: request.repository,
              path: ledger,
            }),
        },
      );
      try {
        const body = await transport(
          document.query,
          document.variables,
          context.signal,
        );
        return ok({ status: 200, body, notModified: false });
      } catch (error) {
        if (
          error instanceof Defect ||
          (listener && sqliteUnavailable(classifySqlite(error)))
        )
          throw error;
        return { ok: false, failure: failureOf(error) };
      }
    },
  };
}
