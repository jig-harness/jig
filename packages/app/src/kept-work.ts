import { readReply } from "@jig/protocol/binding-runtime";
import { browser } from "@jig/protocol/bindings/browser";
import type { WorkListReply } from "@jig/protocol/contract";
import type { KeptScope } from "./view-store.ts";

type Page = WorkListReply["payload"];
export type KeptGroup = "active" | "pulls" | "queue";
export type KeptWorkScope = "mine" | "everyone";

export interface KeptWorkPage {
  readonly group: KeptGroup;
  readonly scope: KeptWorkScope;
  readonly readAtMs: number;
  readonly page: Page;
}

export interface KeptWork {
  readonly identified: boolean;
  readonly pages: readonly KeptWorkPage[];
}

const MAX_AGE_MS = 7 * 86_400_000;

export function eligibleWorkPage(entry: KeptWorkPage, now: number): boolean {
  const age = now - entry.readAtMs;
  return age >= 0 && age <= MAX_AGE_MS;
}

/** A saved answer belongs to the same grant and sign-in as its enclosing view. */
export function readKeptWork(
  value: KeptWork | undefined,
  grant: KeptScope,
  now: number,
) {
  if (
    !value ||
    typeof value.identified !== "boolean" ||
    !Array.isArray(value.pages) ||
    value.pages.length > 6
  )
    return undefined;
  const pages = value.pages.filter((entry: KeptWorkPage) => {
    if (
      !entry ||
      !["active", "pulls", "queue"].includes(entry.group) ||
      !["mine", "everyone"].includes(entry.scope) ||
      !Number.isSafeInteger(entry.readAtMs) ||
      !eligibleWorkPage(entry, now) ||
      entry.page?.groupCounts?.outsideProgress === undefined ||
      entry.page.scopeDigest !== grant.scopeDigest ||
      entry.page.grantRevision !== grant.grantRevision
    )
      return false;
    return readReply(
      browser,
      "work.list",
      JSON.stringify({
        kind: "work.list",
        v: 1,
        id: "kept",
        replyTo: "kept",
        payload: entry.page,
      }),
    ).ok;
  });
  return pages.length ? { identified: value.identified, pages } : undefined;
}
