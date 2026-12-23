/**
 * The pull request state label's forge side, through `ghCall`'s deadline:
 * the labels and head of a pull request on `slug`, and their edit, shared by
 * the drive and the follow-up.
 */
import { attempt, failed, ok } from "../../../../../plugin/shared/outcome.ts";
import { carriedLabel } from "../../../../../plugin/shared/pr-labels/projection.ts";
import { forge } from "../drive/forge.ts";
import type { OwnForge } from "./write.ts";

// A push or another writer can replace the addition before cleanup.
// GitHub's removal has no precondition, so check as late as possible.
function confirmReplacement(
  current: Awaited<ReturnType<OwnForge["labels"]>>,
  head: string | undefined,
  add: readonly string[],
) {
  if (!current.ok) return current;
  if (!head || current.value.head !== head)
    return failed(
      "refused",
      "its head changed or could not be verified after adding labels",
    );
  if (
    add.some((label) => carriedLabel(current.value.labels, label) === undefined)
  )
    return failed(
      "refused",
      "the replacement label is no longer present after adding labels",
    );
  return ok(undefined);
}

/** The labels and head of a pull request on `slug`, and their edit, through the governed transport. */
export function labelForge(slug: string): OwnForge {
  const operations: OwnForge = {
    async labels(pr) {
      const r = await forge([
        "pr",
        "view",
        String(pr),
        "--repo",
        slug,
        "--json",
        "labels,headRefOid",
      ]);
      if (!r.ok)
        return failed("unreadable", `its labels did not read: ${r.why}`);
      const parsed = attempt("unreadable", "its labels did not read", () =>
        JSON.parse(r.stdout),
      );
      if (!parsed.ok) return parsed;
      const value = parsed.value as { labels?: unknown; headRefOid?: unknown };
      if (!Array.isArray(value?.labels))
        return failed("unreadable", "its labels did not read: no label list");
      const names = value.labels.map(
        (l) => (l as { name?: unknown } | null)?.name,
      );
      if (!names.every((n): n is string => typeof n === "string"))
        return failed(
          "unreadable",
          "its labels did not read: a label has no name",
        );
      const labels = names;
      return ok(
        typeof value.headRefOid === "string"
          ? { labels, head: value.headRefOid }
          : { labels },
      );
    },
    async edit(pr, add, remove, head) {
      // `gh pr edit` applies additions and removals in independent goroutines:
      // a refused addition can leave the removal applied, dropping the state
      // the pull request carried. Add first, and remove only once the
      // additions succeeded.
      if (add.length > 0) {
        const r = await forge([
          "pr",
          "edit",
          String(pr),
          "--repo",
          slug,
          ...add.flatMap((l) => ["--add-label", l]),
        ]);
        if (!r.ok) return failed("refused", r.why);
      }
      if (remove.length > 0) {
        if (add.length > 0) {
          const confirmed = confirmReplacement(
            await operations.labels(pr),
            head,
            add,
          );
          if (!confirmed.ok) return confirmed;
        }
        const r = await forge([
          "pr",
          "edit",
          String(pr),
          "--repo",
          slug,
          ...remove.flatMap((l) => ["--remove-label", l]),
        ]);
        if (!r.ok) return failed("refused", r.why);
      }
      return ok(undefined);
    },
  };
  return operations;
}
