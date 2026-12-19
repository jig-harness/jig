/**
 * The repository allow list a launch on any account is checked against.
 *
 * A provider account's credential is not checked here: its identity is
 * derived from its reference, so the tick admits it with no secret, and its
 * launch's wrapper resolves the credential once (`provider-launch.ts`). A
 * refusal there is `unauthorized`: the launch starts nothing, its
 * reservation goes back, the account is held with the reason and one host
 * need stands for it (`provider-credential.ts`), so later ticks pass over
 * it. A command that does not answer is `unreachable`: that launch starts
 * nothing and the next tick may launch again.
 */
import type { AllowList } from "../../../shared/machine-file/provider-allow.ts";
import type { ApplyState } from "./launch.ts";

/**
 * The allow list a launch for `repo` is checked against: the one its
 * section named this tick. A tick that read the lists but none for `repo`
 * refuses every account for it; with no lists read at all, none applies
 * (the default).
 */
export function allowListOf(
  state: Pick<ApplyState, "allowedProviders">,
  repo: string,
): AllowList {
  const lists = state.allowedProviders;
  if (lists === undefined) return { repo, providers: null };
  if (!lists.has(repo)) return { repo, providers: null, unread: true };
  return { repo, providers: lists.get(repo) ?? null };
}
