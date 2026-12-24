// Scope: how an AI account is shown wherever its name stands: with a mark for
// its provider. The marks are letters, not logos: no provider's published
// rules allow a one-colour copy of its logo here without its permission.
import type { AccountBudget } from "@jig/protocol/contract";
import { h, words } from "./dom.ts";
import { letterMark } from "./icons.ts";

const names: Record<AccountBudget["provider"], string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  openscale: "OpenScale",
  melious: "Melious",
  opencode: "OpenCode",
  other: "Other provider",
};

/** A newer Hub may name a provider this page does not know yet. */
export function providerName(provider: string): string {
  return new Map(Object.entries(names)).get(provider) ?? words(provider);
}

/** The first letter, and the next capital of a name in two parts: OpenAI,
 * OpenCode and OpenScale would otherwise share one mark. */
export function providerMark(provider: string): SVGSVGElement {
  const [first = "", ...rest] = providerName(provider);
  const second = rest.find((letter) => /[A-Z]/.test(letter)) ?? "";
  return letterMark(`${first}${second}`);
}

export type AccountProviders = ReadonlyMap<string, string>;

/** The provider of each account name in Health. A name that two providers
 * share is left out, since a mark could then be the wrong one. */
export function accountProviders(
  accounts: readonly AccountBudget[] | undefined,
): AccountProviders {
  const byName = Map.groupBy(accounts ?? [], ({ name }) => name);
  return new Map(
    [...byName].flatMap(([name, sharing]) => {
      const [provider, ...others] = new Set(
        sharing.map((account) => account.provider),
      );
      return provider && others.length === 0 ? [[name, provider]] : [];
    }),
  );
}

/** The name always stays: it tells two accounts of one provider apart. */
export function accountName(
  name: string,
  provider: string | undefined,
): HTMLElement {
  return h(
    "span",
    "account-name",
    provider !== undefined && providerMark(provider),
    name,
  );
}
