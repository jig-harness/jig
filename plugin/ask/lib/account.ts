/** The newest tick's credential need for a provider account on this host. */
import { readLine } from "../../dispatch/lib/line-store.ts";
import { personWait } from "./answer.ts";
import type { machineFile } from "./local.ts";
import { type AskContext, nothing, type StationAnswer } from "./station.ts";
import { personAct } from "./waiting.ts";

export function askAccount(
  ctx: AskContext,
  machine: ReturnType<typeof machineFile>,
): StationAnswer {
  if (!machine.ok) {
    return {
      ...nothing("unknown", machine.failure.reason),
      found: true,
    };
  }
  const name = ctx.address.key;
  const account = machine.value?.accounts.find(
    (entry) => entry.name === name && entry.provider !== undefined,
  );
  if (account === undefined)
    return nothing(
      "unknown account",
      `no provider account named ${name} in the local dispatch file`,
    );

  const line = readLine();
  ctx.reading.note({
    record: "tick line",
    read: line.ok && line.value !== null,
    local: true,
    ...(!line.ok ? { detail: line.failure.reason } : {}),
  });
  if (!line.ok)
    return { ...nothing("unknown", line.failure.reason), found: true };

  const need = line.value?.needs.find(
    (entry) =>
      entry.repo === "host" &&
      entry.target === `account ${account.name}` &&
      (entry.cause === "account-credential-command" ||
        entry.cause === "account-sign-in"),
  );
  if (need === undefined)
    return {
      ...nothing(
        "idle",
        line.value === null
          ? "no tick has recorded this account's credential status yet"
          : "the newest tick's line has no credential need for this account",
      ),
      found: true,
    };
  return {
    ...nothing("needs attention", need.reason),
    found: true,
    waitsOn: personWait(personAct(need.cause), need.reason),
    entries: need.decisions.map((decision) => ({
      at: need.since,
      kind: "question",
      from: "this host",
      to: ctx.name,
      text: decision.lines.join("\n"),
      record: { kind: "tick line" },
      local: true,
    })),
  };
}
